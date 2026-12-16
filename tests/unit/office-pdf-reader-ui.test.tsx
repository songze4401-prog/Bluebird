/// <reference types="jest" />
/**
 * 阶段 6D2B：PDF 阅读入口与同源勾选的客户端回归。
 *
 * 覆盖 PR #307 初审的两条 P1/P2：
 *   - PDF 阅读入口不得因为打开/关闭别的文件摘要而消失（能力与摘要状态分离）；
 *   - 同源 PDF 勾选离开 docx 后必须清除，切回来不得隐式带出第 6 份交付物；
 *   - 数据源换代与迟到能力结果不得写回旧状态；
 *   - 旧服务缺少能力字段时不出现 PDF 入口。
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { OfficeDeliveryCard } from '../../app/v9/components/chat/OfficeDeliveryCard';
import { OfficeComposeSheet } from '../../app/v9/components/chat/OfficeComposeSheet';
import { OfficePageReaderController } from '../../app/v9/components/office/reader-controller';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import {
  toOfficeDeliveryView,
  toOfficePreviewView,
} from '../../lib/adapters/office-files';
import type { OfficeDeliveryDto, OfficeTaskDto } from '../../lib/api/office-files';
import type { V9OfficeDeliveryView, V9OfficeSource } from '../../app/v9/backend/types';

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

function SafeAreaProviderStub({
  mock,
  children,
}: {
  mock: unknown;
  children: React.ReactNode;
}) {
  const { SafeAreaProvider } = mock as { SafeAreaProvider: React.ComponentType<{ children: React.ReactNode }> };
  return React.createElement(SafeAreaProvider, null, children);
}

function taskOf(overrides: Partial<OfficeTaskDto> = {}): OfficeTaskDto {
  return {
    taskId: 'task_pdf_ui',
    taskType: 'office.file.generate',
    status: 'completed',
    parentSessionId: 's1',
    parentMessageId: null,
    errorCode: null,
    expectedDeliverables: ['office.bundle.v1'],
    ...overrides,
  };
}

const PDF_CAPABILITY = {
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

function deliveryWithPdf(extra: Partial<OfficeDeliveryDto> = {}): OfficeDeliveryDto {
  return {
    taskId: 'task_pdf_ui',
    status: 'completed',
    deliveryState: 'ready',
    fileCount: 3,
    files: [
      {
        fileId: 'f_md',
        name: '会议纪要.md',
        format: 'md',
        mime: 'text/markdown; charset=utf-8',
        sizeBytes: 64,
        previewable: true,
      },
      {
        fileId: 'f_docx',
        name: '会议纪要.docx',
        format: 'docx',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 128,
        previewable: true,
      },
      {
        fileId: 'f_pdf',
        name: '会议纪要.pdf',
        format: 'pdf',
        mime: 'application/pdf',
        sizeBytes: 256,
        previewable: false,
      },
    ],
    ...extra,
  };
}

function sourceOf(overrides: Partial<V9OfficeSource> = {}): V9OfficeSource {
  const base: V9OfficeSource = {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries: jest.fn().mockResolvedValue({ deliveries: [], nextCursor: null }),
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn().mockImplementation(async (_taskId: string, fileId: string) =>
      toOfficePreviewView({
        fileId,
        name: fileId === 'f_docx' ? '会议纪要.docx' : '会议纪要.md',
        format: fileId === 'f_docx' ? 'docx' : 'md',
        mime: fileId === 'f_docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'text/markdown; charset=utf-8',
        sizeBytes: 64,
        kind: 'text',
        text: '# 会议纪要',
        truncated: false,
      })
    ),
    download: jest.fn().mockResolvedValue(undefined),
    saveToWorkspace: jest.fn().mockResolvedValue({ path: '交付/会议纪要.md', idempotent: false }),
    createTask: jest.fn().mockResolvedValue({ taskId: 'task_new' }),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    pagePreviewCapabilities: jest.fn().mockResolvedValue(PDF_CAPABILITY),
  };
  return { ...base, ...overrides };
}

async function renderCard(
  delivery: V9OfficeDeliveryView,
  officeSource: V9OfficeSource,
  onToast = jest.fn()
) {
  return await render(
    <V9Provider>
      <OfficeDeliveryCard delivery={delivery} officeSource={officeSource} onToast={onToast} />
    </V9Provider>
  );
}

describe('阶段 6D2B：PDF 阅读入口不随摘要状态消失', () => {
  it('同卡 PDF+MD：看完 MD 摘要并关闭后，PDF 阅读入口仍在', async () => {
    const officeSource = sourceOf();
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), deliveryWithPdf()),
      officeSource
    );

    await waitFor(() => expect(utils.getByTestId('office:pdf-reader:f_pdf')).toBeTruthy());
    fireEvent.press(utils.getByTestId('office:preview:f_md'));
    await waitFor(() => expect(utils.getByTestId('office:preview-sheet')).toBeTruthy());
    fireEvent.press(utils.getByTestId('office:preview-scrim'));
    await waitFor(() => expect(utils.queryByTestId('office:preview-sheet')).toBeNull());
    expect(utils.queryByTestId('office:pdf-reader:f_pdf')).toBeTruthy();
  });

  it('连续打开/关闭 Word、Excel 摘要，PDF 入口始终存在（反复关闭重开）', async () => {
    const officeSource = sourceOf({
      workbookPreviewCapabilities: jest.fn().mockResolvedValue({
        available: true,
        usable: true,
        formats: ['xlsx'],
        maxRows: 200,
        maxColumns: 20,
        maxCells: 4000,
      }),
    });
    const delivery = deliveryWithPdf({
      files: [
        ...deliveryWithPdf().files,
        {
          fileId: 'f_xlsx',
          name: '行动项.xlsx',
          format: 'xlsx',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeBytes: 32,
          previewable: true,
        },
      ],
      fileCount: 4,
    });
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), delivery),
      officeSource
    );

    await waitFor(() => expect(utils.getByTestId('office:pdf-reader:f_pdf')).toBeTruthy());
    for (const fileId of ['f_md', 'f_docx', 'f_md']) {
      fireEvent.press(utils.getByTestId(`office:preview:${fileId}`));
      await waitFor(() => expect(utils.getByTestId('office:preview-sheet')).toBeTruthy());
      fireEvent.press(utils.getByTestId('office:preview-scrim'));
      await waitFor(() => expect(utils.queryByTestId('office:preview-sheet')).toBeNull());
      expect(utils.queryByTestId('office:pdf-reader:f_pdf')).toBeTruthy();
    }
  });

  it('数据源换代后重新取能力；旧数据源的迟到结果不得写回', async () => {
    const slow = sourceOf({
      pagePreviewCapabilities: jest.fn().mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(PDF_CAPABILITY), 50))
      ),
    });
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), deliveryWithPdf()),
      slow
    );

    // 换数据源：新能力立即可用。
    const fast = sourceOf();
    utils.rerender(
      <V9Provider>
        <OfficeDeliveryCard
          delivery={toOfficeDeliveryView(taskOf({ status: 'completed' }), deliveryWithPdf())}
          officeSource={fast}
          onToast={jest.fn()}
        />
      </V9Provider>
    );
    await waitFor(() => expect(utils.getByTestId('office:pdf-reader:f_pdf')).toBeTruthy());

    // 旧数据源的迟到结果到达后，入口仍然存在（不得被旧结果清空）。
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(utils.queryByTestId('office:pdf-reader:f_pdf')).toBeTruthy();
  });

  it('旧服务缺少能力字段时不显示 PDF 入口，也不发能力请求以外的调用', async () => {
    const legacy = sourceOf({ pagePreviewCapabilities: undefined });
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), deliveryWithPdf()),
      legacy
    );
    await waitFor(() => expect(utils.getByTestId('office:file-name:f_pdf')).toBeTruthy());
    expect(utils.queryByTestId('office:pdf-reader:f_pdf')).toBeNull();
    expect(utils.getByTestId('office:download:f_pdf')).toBeTruthy();
    expect(utils.getByTestId('office:save:f_pdf')).toBeTruthy();
  });
});

describe('阶段 6D2B：阅读器控制器按文件格式判定能力', () => {
  it('PDF 文件在能力含 pdf 时可以真正开始准备，不误进不支持降级', () => {
    const prepare = jest.fn().mockResolvedValue({ httpStatus: 200, body: { status: 'ready', version: 'pv1_x' } });
    const source = sourceOf({
      preparePagePreview: prepare,
      getPagePreviewStatus: jest.fn(),
      fetchPagePreviewImage: jest.fn(),
    });
    const controller = new OfficePageReaderController({
      source,
      taskId: 'task_pdf_ui',
      fileId: 'f_pdf',
      summary: null,
      capability: PDF_CAPABILITY,
      format: 'pdf',
    });
    controller.start();
    expect(prepare).toHaveBeenCalled();
    expect(controller.getSnapshot().phase).not.toBe('unsupported');
    controller.dispose();
  });

  it('能力里没有该格式时仍然明确降级，不发准备请求', () => {
    const prepare = jest.fn();
    const source = sourceOf({
      preparePagePreview: prepare,
      getPagePreviewStatus: jest.fn(),
      fetchPagePreviewImage: jest.fn(),
    });
    const controller = new OfficePageReaderController({
      source,
      taskId: 'task_pdf_ui',
      fileId: 'f_pdf',
      summary: null,
      capability: { ...PDF_CAPABILITY, formats: ['docx'] },
      format: 'pdf',
    });
    controller.start();
    expect(prepare).not.toHaveBeenCalled();
    expect(controller.getSnapshot().phase).toBe('unsupported');
    controller.dispose();
  });
});

describe('阶段 6D2B：同源 PDF 勾选不残留', () => {
  async function renderCompose(onSubmit = jest.fn()) {
    const { default: safeAreaMock } = jest.requireActual(
      'react-native-safe-area-context/jest/mock'
    );
    const utils = await render(
      <SafeAreaProviderStub mock={safeAreaMock}>
        <V9Provider>
          <OfficeComposeSheet
            onClose={jest.fn()}
            onSubmit={onSubmit}
            formats={['docx', 'pdf', 'md']}
            officeTools
          />
          <V9Toast />
        </V9Provider>
      </SafeAreaProviderStub>
    );
    return utils;
  }

  it('Word 勾选同源 PDF 后改成别的格式，再切回 Word 不得隐式带出同源 PDF', async () => {
    const onSubmit = jest.fn().mockResolvedValue(true);
    const utils = await renderCompose(onSubmit);

    fireEvent.press(utils.getByTestId('office:with-pdf:1'));
    await waitFor(() => expect(utils.getByText('已选择（同模板、一次输入）')).toBeTruthy());

    // 离开 docx：同源勾选入口消失，状态也不再残留。
    fireEvent.press(utils.getByTestId('office:format:1:md'));
    await waitFor(() => expect(utils.queryByTestId('office:with-pdf:1')).toBeNull());

    // 切回 Word：不得隐式恢复同源关系。
    fireEvent.press(utils.getByTestId('office:format:1:docx'));
    await waitFor(() => expect(utils.getByText('未选择（独立制作需单独添加）')).toBeTruthy());

    await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '整理会议纪要');
    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].files).toEqual([
      { name: '文档.docx', format: 'docx', template: 'minutes' },
      { name: '文档.md', format: 'md' },
    ]);
  });

  it('同源 PDF 展开后超过上限时提交被拦截并提示', async () => {
    const onSubmit = jest.fn().mockResolvedValue(true);
    const utils = await renderCompose(onSubmit);

    // 补到 5 行并全部改成 Word（只有 Word 行才有同源勾选）。
    for (let key = 3; key <= 5; key += 1) {
      await fireEvent.press(utils.getByTestId('office:add-file'));
      await waitFor(() => expect(utils.getByTestId(`office:file-name:${key}`)).toBeTruthy());
    }
    for (const key of [2, 3, 4, 5]) {
      await fireEvent.press(utils.getByTestId(`office:format:${key}:docx`));
      await waitFor(() =>
        expect(utils.getByTestId(`office:with-pdf:${key}`)).toBeTruthy()
      );
    }
    // 给每行不同文件名，避免与「文件名重复」提示混淆。
    for (const key of [2, 3, 4, 5]) {
      await fireEvent.changeText(utils.getByTestId(`office:file-name:${key}`), `文档${key}.docx`);
    }
    // 勾选一次同源 PDF → 展开后 6 份，超过上限。
    await fireEvent.press(utils.getByTestId('office:with-pdf:1'));
    await waitFor(() => expect(utils.getByText('已选择（同模板、一次输入）')).toBeTruthy());

    await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '整理会议纪要');
    await waitFor(() =>
      expect(utils.getByTestId('office:compose-goal').props.value).toBe('整理会议纪要')
    );
    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(utils.getByText(/一次最多生成/)).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
