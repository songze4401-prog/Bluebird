/// <reference types="jest" />
/**
 * 6D2B 桌面右栏：PDF 入口与嵌入行为。
 *
 * 任务书要求「即使没有 Git 冲突也要改 DocumentPreviewPanel」：Word/PDF 共用
 * 同一内嵌阅读器宿主，但能力判定必须按文件格式分开——PDF 走 PDF 只读能力
 * （无 LibreOffice 仍可读），分页关闭时退回下载/另存，不得显示伪造摘要。
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { DocumentPreviewPanel } from '../../app/v9/components/office/DocumentPreviewPanel';
import { V9Provider } from '../../app/v9/V9Provider';
import type {
  V9OfficeFileView,
  V9OfficePagePreviewCapabilities,
  V9OfficeReaderRequest,
  V9OfficeSource,
} from '../../app/v9/backend/types';

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(false),
}));
jest.mock('expo-file-system', () => ({
  File: jest.fn(),
  Paths: { cache: '/tmp' },
}));
jest.mock('../../lib/api/client', () => ({
  API_BASE: 'http://127.0.0.1:3000',
  TIMEOUTS: {
    default: 15_000,
    chat: 200_000,
    stream: 200_000,
    presence: 10_000,
    upload: 60_000,
  },
  apiFetch: jest.fn(),
}));
// 宿主只负责选阅读器：把两条主线阅读器替换成可断言的轻量桩。
jest.mock('../../app/v9/components/office/OfficePageReader', () => {
  const ReactMock = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  return {
    OfficePageReader: (props: { embedded?: boolean }) =>
      ReactMock.createElement(View, { testID: 'mock:office-page-reader', embedded: props.embedded }),
  };
});
jest.mock('../../app/v9/components/office/OfficeWorkbookReader', () => {
  const ReactMock = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  return {
    OfficeWorkbookReader: (props: { embedded?: boolean }) =>
      ReactMock.createElement(View, {
        testID: 'mock:office-workbook-reader',
        embedded: props.embedded,
      }),
  };
});

const PDF_CAPABILITY: V9OfficePagePreviewCapabilities = {
  enabled: true,
  available: true,
  formats: ['pdf'],
  widths: [960, 1600],
  search: true,
  leaseTtlMs: 10000,
  retryAfterMs: 800,
  reason: null,
  usable: true,
  formatsAvailability: { pdf: { available: true, reason: null } },
  pdfReader: { available: true, reason: null },
};

const DOCX_CAPABILITY: V9OfficePagePreviewCapabilities = {
  ...PDF_CAPABILITY,
  formats: ['docx'],
  formatsAvailability: { docx: { available: true, reason: null } },
  pdfReader: { available: false, reason: 'office_preview_unsupported' },
};

const WORLD_CAPABILITY: V9OfficePagePreviewCapabilities = {
  ...PDF_CAPABILITY,
  formats: ['docx', 'pdf'],
  formatsAvailability: {
    docx: { available: true, reason: null },
    pdf: { available: true, reason: null },
  },
};

const PDF_FILE: V9OfficeFileView = {
  fileId: 'f_pdf',
  name: '项目周会纪要.pdf',
  format: 'pdf',
  mime: 'application/pdf',
  sizeBytes: 11_636,
  sizeLabel: '11.4 KB',
  previewable: false,
};

const DOCX_FILE: V9OfficeFileView = {
  fileId: 'f_docx',
  name: '项目周会纪要.docx',
  format: 'docx',
  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  sizeBytes: 11_000,
  sizeLabel: '10.7 KB',
  previewable: true,
};

function sourceOf(): V9OfficeSource {
  return {
    download: jest.fn().mockResolvedValue(undefined),
    saveToWorkspace: jest.fn().mockResolvedValue({ path: '交付/项目周会纪要.pdf', idempotent: false }),
  } as unknown as V9OfficeSource;
}

function requestOf(overrides: Partial<V9OfficeReaderRequest> = {}): V9OfficeReaderRequest {
  return {
    source: sourceOf(),
    taskId: 'task_r3',
    fileId: PDF_FILE.fileId,
    file: PDF_FILE,
    summary: null,
    capability: PDF_CAPABILITY,
    workbookCapability: null,
    openId: 1,
    readerKind: 'page',
    onDownload: jest.fn(),
    onRequestSave: jest.fn(),
    ...overrides,
  };
}

async function renderPanel(request: V9OfficeReaderRequest, onClose = jest.fn()) {
  const utils = await render(
    <V9Provider>
      <DocumentPreviewPanel request={request} onClose={onClose} width={420} />
    </V9Provider>
  );
  return { utils, onClose };
}

describe('6D2B 桌面右栏：PDF 嵌入行为', () => {
  it('PDF 能力可用时嵌入分页阅读器（embedded），带下载与另存入口', async () => {
    const { utils } = await renderPanel(requestOf());

    expect(utils.getByTestId('mock:office-page-reader')).toBeTruthy();
    expect(utils.getByTestId('mock:office-page-reader').props.embedded).toBe(true);
    expect(utils.getByTestId('desktop:doc-panel:title').props.children).toBe('项目周会纪要.pdf');
    expect(utils.getByTestId('desktop:doc-panel:download')).toBeTruthy();
    expect(utils.getByTestId('desktop:doc-panel:save')).toBeTruthy();
    // 无摘要直达：不得渲染「没有可显示的摘要」之类占位。
    expect(utils.queryByText('暂时没有可显示的内容，请下载原件查看。')).toBeNull();
  });

  it('服务端只声明 docx 时，PDF 不得误进分页宿主，退回下载/另存', async () => {
    const { utils } = await renderPanel(requestOf({ capability: DOCX_CAPABILITY }));

    expect(utils.queryByTestId('mock:office-page-reader')).toBeNull();
    expect(utils.getByTestId('desktop:doc-panel:download')).toBeTruthy();
    expect(utils.getByTestId('desktop:doc-panel:save')).toBeTruthy();
    // 能力原因码原样透出（office_preview_unsupported），并明确 PDF 无文本摘要。
    expect(utils.getByText(/该格式暂不支持分页预览/)).toBeTruthy();
    expect(utils.getByText(/PDF 不提供文本摘要/)).toBeTruthy();
  });

  it('分页能力关闭（capability=null）时历史 PDF 仍可下载与另存', async () => {
    const request = requestOf({ capability: null });
    const { utils } = await renderPanel(request);

    expect(utils.queryByTestId('mock:office-page-reader')).toBeNull();
    fireEvent.press(utils.getByTestId('desktop:doc-panel:download'));
    await waitFor(() => expect(request.source.download).toHaveBeenCalledWith(
      'task_r3',
      'f_pdf',
      '项目周会纪要.pdf',
      'application/pdf'
    ));

    fireEvent.press(utils.getByTestId('desktop:doc-panel:save'));
    await waitFor(() => expect(utils.getByTestId('desktop:doc-panel:save-bar')).toBeTruthy());
    fireEvent.press(utils.getByTestId('desktop:doc-panel:save-confirm'));
    await waitFor(() => expect(request.source.saveToWorkspace).toHaveBeenCalled());
  });

  it('Word 请求仍按 docx 能力进入同一分页宿主（回归）', async () => {
    const { utils } = await renderPanel(
      requestOf({
        fileId: DOCX_FILE.fileId,
        file: DOCX_FILE,
        summary: null,
        capability: WORLD_CAPABILITY,
      })
    );

    expect(utils.getByTestId('mock:office-page-reader')).toBeTruthy();
    expect(utils.queryByTestId('mock:office-workbook-reader')).toBeNull();
  });

  it('Excel 请求按工作簿能力进入只读表格宿主（三格式共存回归）', async () => {
    const xlsx: V9OfficeFileView = {
      fileId: 'f_xlsx',
      name: '行动项.xlsx',
      format: 'xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 4096,
      sizeLabel: '4 KB',
      previewable: true,
    };
    const { utils } = await renderPanel(
      requestOf({
        fileId: xlsx.fileId,
        file: xlsx,
        summary: null,
        capability: WORLD_CAPABILITY,
        workbookCapability: {
          available: true,
          usable: true,
          formats: ['xlsx'],
          maxRows: 100,
          maxColumns: 32,
          maxCells: 2000,
        },
        readerKind: 'workbook',
      })
    );

    expect(utils.getByTestId('mock:office-workbook-reader')).toBeTruthy();
    expect(utils.queryByTestId('mock:office-page-reader')).toBeNull();
  });
});
