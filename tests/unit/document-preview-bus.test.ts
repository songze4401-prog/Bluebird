/// <reference types="jest" />
/**
 * 桌面右栏预览总线：折叠与上下文失效的隔离测试。
 *
 * 覆盖：
 *   - 同一上下文「折叠 → 重开」保留最近文件；
 *   - 会话/任务/视图等上下文失效后，折叠状态也不允许重开；
 *   - 重开前重新核验交付文件，撤销/404 不再闪现旧内容；
 *   - 迟到核验结果被代次拒绝，不覆盖当前文件。
 */
import type {
  V9OfficeDeliveryView,
  V9OfficeFileView,
  V9OfficePreviewView,
  V9OfficeReaderRequest,
  V9OfficeSource,
} from '../../app/v9/backend/types';
import {
  collapseDocumentPreview,
  getDocumentPreviewContextEpoch,
  hasReopenableDocumentPreview,
  invalidateDocumentPreview,
  reopenDocumentPreview,
  requestDocumentPreview,
  subscribeDocumentPreview,
} from '../../app/v9/desktop/document-preview-bus';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fileView(fileId: string, name: string): V9OfficeFileView {
  return {
    fileId,
    name,
    format: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 1024,
    sizeLabel: '1 KB',
    previewable: true,
  };
}

function summary(text: string): V9OfficePreviewView {
  return {
    fileId: 'f1',
    name: 'A.docx',
    format: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 1024,
    sizeLabel: '1 KB',
    kind: 'text',
    columns: [],
    rows: [],
    truncated: false,
    rowCount: 0,
    columnCount: 0,
    text,
  };
}

function delivery(files: V9OfficeFileView[], state: V9OfficeDeliveryView['state'] = 'ready'): V9OfficeDeliveryView {
  return {
    taskId: 'task-A',
    taskType: 'office.file.generate',
    state,
    stateLabel: state === 'ready' ? '制作完成' : '制作中',
    message: '',
    fileCount: files.length,
    files,
    parentMessageId: null,
    refreshFailed: false,
  };
}

function makeRequest(
  source: V9OfficeSource,
  overrides: Partial<V9OfficeReaderRequest> = {}
): V9OfficeReaderRequest {
  return {
    source,
    taskId: 'task-A',
    fileId: 'f1',
    file: fileView('f1', 'A.docx'),
    summary: summary('A-only'),
    capability: null,
    workbookCapability: null,
    openId: 1,
    ...overrides,
  };
}

function mockSource(listForTask: jest.Mock): V9OfficeSource {
  return { listForTask } as unknown as V9OfficeSource;
}

describe('document-preview-bus', () => {
  beforeEach(() => {
    invalidateDocumentPreview();
  });

  test('同一上下文折叠后重开：保留最近文件，核验通过后重新挂载', async () => {
    const listForTask = jest.fn().mockResolvedValue(delivery([fileView('f1', 'A.docx')]));
    const seen: string[] = [];
    const unsubscribe = subscribeDocumentPreview((request) =>
      seen.push(request ? `${request.taskId}:${request.fileId}` : 'null')
    );
    const request = makeRequest(mockSource(listForTask));

    requestDocumentPreview(request);
    collapseDocumentPreview();
    expect(seen).toEqual(['null', 'task-A:f1', 'null']);
    expect(hasReopenableDocumentPreview()).toBe(true);

    await expect(reopenDocumentPreview()).resolves.toBe('opened');
    expect(seen).toEqual(['null', 'task-A:f1', 'null', 'task-A:f1']);
    expect(listForTask).toHaveBeenCalledWith('task-A');
    unsubscribe();
  });

  test('上下文失效（会话/视图切换）：折叠状态也清掉最近文件，不跨会话重开', async () => {
    const listForTask = jest.fn().mockResolvedValue(delivery([fileView('f1', 'A.docx')]));
    const seen: string[] = [];
    subscribeDocumentPreview((request) =>
      seen.push(request ? `${request.taskId}:${request.fileId}` : 'null')
    );
    const epochBefore = getDocumentPreviewContextEpoch();

    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();
    invalidateDocumentPreview();

    expect(getDocumentPreviewContextEpoch()).toBe(epochBefore + 1);
    expect(hasReopenableDocumentPreview()).toBe(false);
    await expect(reopenDocumentPreview()).resolves.toBe('none');
    expect(listForTask).not.toHaveBeenCalled();
    // 失效后监听器只收到 null，不会再把 A 推回面板。
    expect(seen[seen.length - 1]).toBe('null');
  });

  test('重开前重新核验：文件已从交付中撤销 → invalid，且不再保留重开历史', async () => {
    const listForTask = jest.fn().mockResolvedValue(delivery([]));
    const seen: string[] = [];
    subscribeDocumentPreview((request) => seen.push(request ? request.fileId : 'null'));

    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();
    await expect(reopenDocumentPreview()).resolves.toBe('invalid');
    expect(hasReopenableDocumentPreview()).toBe(false);
    // 面板从未收到已撤销的 A 摘要。
    expect(seen).toEqual(['null', 'f1', 'null']);
    await expect(reopenDocumentPreview()).resolves.toBe('none');
  });

  test('任务状态不是 ready（制作中/不可用）视为失效', async () => {
    const listForTask = jest.fn().mockResolvedValue(delivery([fileView('f1', 'A.docx')], 'making'));
    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();
    await expect(reopenDocumentPreview()).resolves.toBe('invalid');
    expect(hasReopenableDocumentPreview()).toBe(false);
  });

  test('授权失效（401/404）：清空重开历史，不闪现旧内容', async () => {
    for (const status of [401, 404]) {
      const listForTask = jest.fn().mockRejectedValue(Object.assign(new Error('gone'), { status }));
      requestDocumentPreview(makeRequest(mockSource(listForTask), { openId: status }));
      collapseDocumentPreview();
      await expect(reopenDocumentPreview()).resolves.toBe('invalid');
      expect(hasReopenableDocumentPreview()).toBe(false);
    }
  });

  test('暂时性失败保留最近请求，可重试成功', async () => {
    const listForTask = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('network'), { status: 503 }))
      .mockResolvedValueOnce(delivery([fileView('f1', 'A.docx')]));
    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();

    await expect(reopenDocumentPreview()).resolves.toBe('error');
    expect(hasReopenableDocumentPreview()).toBe(true);
    await expect(reopenDocumentPreview()).resolves.toBe('opened');
    expect(hasReopenableDocumentPreview()).toBe(true);
  });

  test('迟到核验：核验期间上下文失效 → 放弃结果，保持关闭', async () => {
    const pending = deferred<V9OfficeDeliveryView>();
    const listForTask = jest.fn().mockReturnValue(pending.promise);
    const seen: string[] = [];
    subscribeDocumentPreview((request) => seen.push(request ? request.fileId : 'null'));

    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();
    const reopening = reopenDocumentPreview();
    invalidateDocumentPreview();
    pending.resolve(delivery([fileView('f1', 'A.docx')]));

    await expect(reopening).resolves.toBe('none');
    expect(seen[seen.length - 1]).toBe('null');
    expect(hasReopenableDocumentPreview()).toBe(false);
  });

  test('迟到核验：核验期间打开了 B → 放弃 A，B 不被覆盖', async () => {
    const pending = deferred<V9OfficeDeliveryView>();
    const listForTask = jest.fn().mockReturnValue(pending.promise);
    const seen: string[] = [];
    subscribeDocumentPreview((request) => seen.push(request ? request.fileId : 'null'));

    requestDocumentPreview(makeRequest(mockSource(listForTask), { fileId: 'f1', openId: 1 }));
    collapseDocumentPreview();
    const reopening = reopenDocumentPreview();
    requestDocumentPreview(
      makeRequest(mockSource(listForTask), {
        fileId: 'f2',
        file: fileView('f2', 'B.docx'),
        openId: 2,
      })
    );
    pending.resolve(delivery([fileView('f1', 'A.docx')]));

    await expect(reopening).resolves.toBe('none');
    expect(seen).toEqual(['null', 'f1', 'null', 'f2']);
    expect(hasReopenableDocumentPreview()).toBe(true);
  });

  test('重开用交付中的最新文件元数据刷新标题与大小', async () => {
    const refreshed = { ...fileView('f1', 'A-renamed.docx'), sizeBytes: 2048, sizeLabel: '2 KB' };
    const listForTask = jest.fn().mockResolvedValue(delivery([refreshed]));
    let latest: V9OfficeReaderRequest | null = null;
    subscribeDocumentPreview((request) => {
      latest = request;
    });

    requestDocumentPreview(makeRequest(mockSource(listForTask)));
    collapseDocumentPreview();
    await expect(reopenDocumentPreview()).resolves.toBe('opened');
    const last = latest as V9OfficeReaderRequest | null;
    expect(last?.file.name).toBe('A-renamed.docx');
    expect(last?.file.sizeLabel).toBe('2 KB');
    // 摘要仍来自同一文件，不在核验期间闪现已撤销内容。
    expect(last?.summary?.text).toBe('A-only');
  });

  test('重复打开同一文件以最新请求为准；重开返回最后一次', async () => {
    const listForTask = jest.fn().mockResolvedValue(delivery([fileView('f2', 'B.docx')]));
    let latest: V9OfficeReaderRequest | null = null;
    subscribeDocumentPreview((request) => {
      latest = request;
    });
    const source = mockSource(listForTask);

    requestDocumentPreview(makeRequest(source, { openId: 1 }));
    requestDocumentPreview(
      makeRequest(source, { fileId: 'f2', file: fileView('f2', 'B.docx'), openId: 2 })
    );
    collapseDocumentPreview();
    await expect(reopenDocumentPreview()).resolves.toBe('opened');
    expect((latest as V9OfficeReaderRequest | null)?.fileId).toBe('f2');
  });

  test('PDF（summary=null）折叠后重开：保留 PDF 能力与无摘要语义', async () => {
    const pdfFile = {
      ...fileView('f_pdf', '会议纪要.pdf'),
      format: 'pdf',
      mime: 'application/pdf',
      previewable: false,
    };
    const refreshedPdf = { ...pdfFile, sizeBytes: 4096, sizeLabel: '4 KB' };
    const listForTask = jest
      .fn()
      .mockResolvedValue(delivery([pdfFile, refreshedPdf].slice(1)));
    let latest: V9OfficeReaderRequest | null = null;
    subscribeDocumentPreview((request) => {
      latest = request;
    });
    const source = mockSource(listForTask);
    const capability = {
      enabled: true,
      available: true,
      formats: ['pdf'],
      widths: [960],
      search: true,
      leaseTtlMs: 10000,
      retryAfterMs: 800,
      reason: null,
      usable: true,
      formatsAvailability: { pdf: { available: true, reason: null } },
      pdfReader: { available: true, reason: null },
    };

    requestDocumentPreview(
      makeRequest(source, {
        fileId: 'f_pdf',
        file: pdfFile,
        summary: null,
        capability,
        readerKind: 'page',
      })
    );
    collapseDocumentPreview();
    await expect(reopenDocumentPreview()).resolves.toBe('opened');
    const last = latest as V9OfficeReaderRequest | null;
    expect(last?.summary).toBeNull();
    expect(last?.readerKind).toBe('page');
    expect(last?.capability?.pdfReader?.available).toBe(true);
    // 核验刷新文件元数据时不得把 PDF 摘要补成伪造文本。
    expect(last?.file.name).toBe('会议纪要.pdf');
    expect(last?.file.sizeLabel).toBe('4 KB');
  });
});
