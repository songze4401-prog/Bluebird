/// <reference types="jest" />
/**
 * 阶段 6B+3：V9 内置文档阅读器界面与两个入口集成测试。
 *
 * 覆盖：聊天入口 / 任务中心入口、摘要与显式分页、准备态、旧服务器与能力降级、
 * 摘要晚到 A→B→A、底部翻页/跳页/缩放、搜索与命中框、键盘与 Esc 分层、暗色白纸、
 * 焦点回到触发按钮、关闭释放页图资源。
 */
import React from 'react';
import { Animated, Dimensions, Platform, StyleSheet } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { OfficeDeliveryCard } from '../../app/v9/components/chat/OfficeDeliveryCard';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Provider } from '../../app/v9/V9Provider';
import type {
  V9ChatSource,
  V9OfficeDeliveryView,
  V9OfficeFileView,
  V9OfficePagePreviewCapabilities,
  V9OfficePagePreviewStatusView,
  V9OfficePreviewView,
  V9OfficeSource,
} from '../../app/v9/backend/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn().mockResolvedValue(false) }));
jest.mock('expo-file-system', () => ({ File: jest.fn(), Paths: { cache: '/tmp' } }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));
jest.mock('../../lib/api/client', () => ({
  API_BASE: 'http://127.0.0.1:3000',
  TIMEOUTS: { default: 15_000, chat: 200_000, stream: 200_000, presence: 10_000, upload: 60_000 },
  apiFetch: jest.fn(),
}));

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCapability(
  overrides: Partial<V9OfficePagePreviewCapabilities> = {}
): V9OfficePagePreviewCapabilities {
  return {
    enabled: true,
    available: true,
    formats: ['docx'],
    widths: [960, 1600],
    search: true,
    leaseTtlMs: 10000,
    retryAfterMs: 800,
    reason: null,
    usable: true,
    ...overrides,
  };
}

function pagesMeta(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    page: index + 1,
    widthPt: 600,
    heightPt: 800,
    aspectRatio: 0.75,
  }));
}

function readyStatus(
  count = 3,
  overrides: Partial<V9OfficePagePreviewStatusView> = {}
): V9OfficePagePreviewStatusView {
  const pages = pagesMeta(count);
  return {
    status: 'ready',
    version: 'pv1',
    pageCount: count,
    pages,
    pageRatios: pages.map((page) => page.aspectRatio),
    searchable: true,
    widths: [960, 1600],
    retryAfterMs: null,
    leaseTtlMs: null,
    reason: null,
    code: null,
    retryable: true,
    message: null,
    degraded: null,
    format: 'docx',
    ...overrides,
  };
}

function fileOf(fileId = 'f_docx', name = '周会纪要.docx'): V9OfficeFileView {
  return {
    fileId,
    name,
    format: 'docx',
    mime: DOCX_MIME,
    sizeBytes: 2048,
    sizeLabel: '2 KB',
    previewable: true,
  };
}

function deliveryOf(files: V9OfficeFileView[] = [fileOf()]): V9OfficeDeliveryView {
  return {
    taskId: 'task_1',
    taskType: 'office.file.generate',
    state: 'ready',
    stateLabel: '制作完成',
    message: '文件已生成，可预览或下载。',
    fileCount: files.length,
    files,
    parentMessageId: null,
    refreshFailed: false,
  };
}

function summaryOf(
  file: V9OfficeFileView = fileOf(),
  overrides: Partial<V9OfficePreviewView> = {}
): V9OfficePreviewView {
  return {
    fileId: file.fileId,
    name: file.name,
    format: 'docx',
    mime: file.mime,
    sizeBytes: file.sizeBytes,
    sizeLabel: file.sizeLabel,
    kind: 'text',
    text: '项目周会纪要\n会议决定行动项',
    columns: [],
    rows: [],
    truncated: false,
    rowCount: 0,
    columnCount: 0,
    note: '内容摘要，排版以下载文件为准',
    ...overrides,
  };
}

function makeSource(overrides: Partial<V9OfficeSource> = {}) {
  const resources: Array<{ uri: string; release: jest.Mock; page: number; width: number }> = [];
  const fetchPagePreviewImage = jest.fn(
    async (_taskId: string, fileId: string, params: { page: number; width: number; version: string }) => {
      const uri = `blob:${fileId}-p${params.page}-w${params.width}`;
      const release = jest.fn();
      resources.push({ uri, release, page: params.page, width: params.width });
      return {
        kind: 'image' as const,
        resource: {
          uri,
          etag: `"etag-${params.page}-${params.width}"`,
          width: params.width,
          height: Math.round(params.width * 1.333),
          release,
        },
      };
    }
  );
  const source = {
    isEnabled: jest.fn().mockResolvedValue(true),
    formats: jest.fn().mockResolvedValue(['docx', 'md', 'csv', 'txt']),
    listSessionDeliveries: jest.fn().mockResolvedValue({ deliveries: [], nextCursor: null }),
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn(async (_taskId: string, fileId: string) =>
      summaryOf(fileId === 'f_docx' ? fileOf() : fileOf(fileId, `${fileId}.docx`))
    ),
    download: jest.fn().mockResolvedValue(undefined),
    saveToWorkspace: jest.fn().mockResolvedValue({ path: '交付/周会纪要.docx', idempotent: false }),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    createTask: jest.fn().mockResolvedValue({ taskId: 'task_new', parentMessageId: null, parentMessage: null }),
    pagePreviewCapabilities: jest.fn().mockResolvedValue(makeCapability()),
    preparePagePreview: jest.fn().mockResolvedValue(readyStatus(3)),
    getPagePreviewStatus: jest.fn().mockResolvedValue(readyStatus(3)),
    fetchPagePreviewImage,
    searchPagePreview: jest.fn().mockResolvedValue({
      version: 'pv1',
      results: [],
      nextCursor: null,
      truncated: false,
      searchable: true,
    }),
    ...overrides,
  } as unknown as V9OfficeSource;
  return { source, resources, fetchPagePreviewImage };
}

function wrap(element: React.ReactElement, initialState?: Record<string, unknown>) {
  return <V9Provider initialState={initialState as never}>{element}</V9Provider>;
}

async function renderCard(
  source: V9OfficeSource,
  delivery: V9OfficeDeliveryView = deliveryOf(),
  initialState?: Record<string, unknown>
) {
  const onToast = jest.fn();
  const utils = await render(
    wrap(
      <OfficeDeliveryCard delivery={delivery} officeSource={source} onToast={onToast} />,
      initialState
    )
  );
  return { utils, onToast };
}

async function openSummary(utils: Awaited<ReturnType<typeof render>>, fileId = 'f_docx') {
  await fireEvent.press(utils.getByTestId(`office:preview:${fileId}`));
  await waitFor(() => expect(utils.getByTestId('office:preview-sheet')).toBeTruthy());
}

async function openReaderFromSummary(
  utils: Awaited<ReturnType<typeof render>>,
  fileId = 'f_docx'
) {
  await waitFor(() => expect(utils.getByTestId('office:page-reader-open')).toBeTruthy());
  await fireEvent.press(utils.getByTestId('office:page-reader-open'));
  await waitFor(() => expect(utils.getByTestId('office:reader')).toBeTruthy());
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(
    (() => ({
      start: (callback?: (result: { finished: boolean }) => void) =>
        callback?.({ finished: true }),
      stop: () => undefined,
      reset: () => undefined,
    })) as typeof Animated.timing
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('聊天入口与统一阅读器', () => {
  it('DOCX 预览先摘要不预热；显式点击分页阅读才 POST；准备态先画；关闭回摘要并归还焦点', async () => {
    const { source, resources } = makeSource();
    const prepare = deferred<V9OfficePagePreviewStatusView>();
    (source.preparePagePreview as jest.Mock).mockReturnValue(prepare.promise);
    const { utils } = await renderCard(source);
    // 挂载卡片不预热：不读能力、不发 POST、不取页图
    expect(source.pagePreviewCapabilities).not.toHaveBeenCalled();
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    expect(source.fetchPagePreviewImage).not.toHaveBeenCalled();
    expect(utils.queryByTestId('office:reader')).toBeNull();

    await openSummary(utils);
    expect(utils.getByTestId('office:preview-text').props.children).toContain('项目周会纪要');
    await waitFor(() => expect(utils.getByTestId('office:page-reader-open')).toBeTruthy());
    // 摘要阶段仍不发送 POST
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    expect(utils.queryByTestId('office:reader')).toBeNull();

    const trigger = { focus: jest.fn(), isConnected: true, tagName: 'BUTTON' };
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { activeElement: trigger },
    });
    try {
      await fireEvent.press(utils.getByTestId('office:page-reader-open'));
      // 立即画准备界面，再等 POST
      expect(utils.getByTestId('office:reader')).toBeTruthy();
      expect(utils.getByTestId('office:reader:preparing')).toBeTruthy();
      expect(utils.getByText(/正在准备分页预览/)).toBeTruthy();
      expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
      expect(utils.getAllByTestId('office:reader')).toHaveLength(1);

      await act(async () => {
        prepare.resolve(readyStatus(3));
        await Promise.resolve();
      });
      await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('1 / 3');
      expect(source.getPagePreviewStatus).not.toHaveBeenCalled();
      expect(source.fetchPagePreviewImage).toHaveBeenCalledWith(
        'task_1',
        'f_docx',
        expect.objectContaining({ page: 1, width: 960, version: 'pv1' })
      );

      // 阅读器内可随时回摘要，再从摘要回分页
      await fireEvent.press(utils.getByTestId('office:reader:more'));
      await fireEvent.press(utils.getByTestId('office:reader:menu-summary'));
      expect(utils.getByTestId('office:reader:summary-text')).toBeTruthy();
      await fireEvent.press(utils.getByTestId('office:reader:summary-pages'));
      await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());

      await fireEvent.press(utils.getByTestId('office:reader:back'));
      expect(utils.queryByTestId('office:reader')).toBeNull();
      // 返回后摘要仍在，焦点回到触发按钮
      expect(utils.getByTestId('office:preview-sheet')).toBeTruthy();
      expect(trigger.focus).toHaveBeenCalledTimes(1);
      // 退出释放页图资源
      expect(resources.length).toBeGreaterThan(0);
      expect(resources.every((item) => item.release.mock.calls.length === 1)).toBe(true);
    } finally {
      if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
      else delete (globalThis as { document?: unknown }).document;
    }
  });

  it('202 preparing：按 retryAfterMs 轮询 GET，ready 后显示首页', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue({
      ...readyStatus(2),
      status: 'preparing',
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      // 保留足够观察窗口：15ms 时轮询可能在断言前就进入 ready，导致用例偶发失败。
      retryAfterMs: 500,
      leaseTtlMs: 10000,
      version: 'pv1',
    });
    (source.getPagePreviewStatus as jest.Mock).mockResolvedValue(readyStatus(2));
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:preparing')).toBeTruthy());
    await waitFor(() => expect(source.getPagePreviewStatus).toHaveBeenCalledTimes(1), {
      timeout: 2000,
    });
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy(), {
      timeout: 2000,
    });
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
  });

  it('聊天页交付卡片接入同一阅读器', async () => {
    const { source } = makeSource();
    (source.listSessionDeliveries as jest.Mock).mockResolvedValue({
      deliveries: [deliveryOf()],
      nextCursor: null,
    });
    const chatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      loadHistoryPage: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
      uploadImage: jest.fn(),
      send: jest.fn(),
      newSession: jest.fn().mockResolvedValue('s1'),
      latestSessionId: jest.fn().mockResolvedValue('s1'),
    } as unknown as V9ChatSource;
    const utils = await render(
      wrap(<ChatScreen chatSource={chatSource} officeSource={source} />)
    );
    await waitFor(() => expect(utils.getByTestId('office:preview:f_docx')).toBeTruthy());
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    expect(utils.getByTestId('office:reader:title').props.children).toBe('周会纪要.docx');
    expect(utils.getAllByTestId('office:reader')).toHaveLength(1);
  });
});

describe('任务中心入口与原件动作', () => {
  it('任务中心打开同一阅读器；下载原件与另存复用原动作', async () => {
    const { source } = makeSource();
    const ready = deliveryOf();
    (source.listForTask as jest.Mock).mockResolvedValue(ready);
    const taskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn().mockResolvedValue([
        {
          id: 'task_1',
          title: '整理周会纪要',
          agent: 'executor',
          badge: 'EX',
          status: '结果已回传',
          taskType: 'office.file.generate',
        },
      ]),
      cancel: jest.fn(),
      subscribeResults: jest.fn(async () => undefined),
    };
    const utils = await render(
      wrap(
        <TasksScreen taskSource={taskSource} approvalSource={undefined} officeSource={source} />
      )
    );
    await waitFor(() => expect(utils.getByTestId('tasks:completed-task')).toBeTruthy());
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    await fireEvent.press(utils.getByTestId('tasks:completed-task'));
    await waitFor(() => expect(utils.getByTestId('office:preview:f_docx')).toBeTruthy());
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());

    // 下载原件：调用原下载动作，传原文件名与 MIME，绝不把页图当原件
    await fireEvent.press(utils.getByTestId('office:reader:more'));
    await fireEvent.press(utils.getByTestId('office:reader:menu-download'));
    await waitFor(() =>
      expect(source.download).toHaveBeenCalledWith('task_1', 'f_docx', '周会纪要.docx', DOCX_MIME)
    );

    // 另存：关闭阅读器后回到卡片的另存面板，再由原接口保存
    await fireEvent.press(utils.getByTestId('office:reader:more'));
    await fireEvent.press(utils.getByTestId('office:reader:menu-save'));
    expect(utils.queryByTestId('office:reader')).toBeNull();
    await waitFor(() => expect(utils.getByTestId('office:save-directory')).toBeTruthy());
    expect(source.saveToWorkspace).not.toHaveBeenCalled();
    await fireEvent.press(utils.getByTestId('office:conflict-save'));
    await waitFor(() =>
      expect(source.saveToWorkspace).toHaveBeenCalledWith('task_1', 'f_docx', {
        directory: '.',
        name: '周会纪要.docx',
      })
    );
  });
});

describe('旧服务器 / 能力关闭 / 缺引擎降级', () => {
  it('旧服务器没有分页能力：摘要、下载、另存照常工作，不出现分页阅读入口', async () => {
    const { source } = makeSource();
    delete (source as unknown as Record<string, unknown>).pagePreviewCapabilities;
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await act(async () => {
      await Promise.resolve();
    });
    expect(utils.queryByTestId('office:page-reader-open')).toBeNull();
    expect(utils.getByTestId('office:preview-text').props.children).toContain('项目周会纪要');
    await fireEvent.press(utils.getByLabelText('下载完整原件'));
    await waitFor(() =>
      expect(source.download).toHaveBeenCalledWith('task_1', 'f_docx', '周会纪要.docx', DOCX_MIME)
    );
    expect(source.preparePagePreview).not.toHaveBeenCalled();
  });

  it.each([
    ['开关关闭', makeCapability({ enabled: false, usable: false })],
    ['引擎不可用', makeCapability({ available: false, usable: false })],
    ['格式不支持', makeCapability({ formats: ['pdf'], usable: false })],
    ['宽度交集为空', makeCapability({ widths: [], usable: false })],
  ])('能力不可用（%s）：保守退回摘要，不显示分页阅读', async (_label, capability) => {
    const { source } = makeSource();
    (source.pagePreviewCapabilities as jest.Mock).mockResolvedValue(capability);
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await act(async () => {
      await Promise.resolve();
    });
    expect(utils.queryByTestId('office:page-reader-open')).toBeNull();
    expect(source.preparePagePreview).not.toHaveBeenCalled();
  });

  it('服务端返回 unsupported（缺引擎）：阅读器明确降级，可回摘要与下载，无重试', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue({
      status: 'unsupported',
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      widths: [960, 1600],
      retryAfterMs: null,
      leaseTtlMs: null,
      reason: 'office_preview_engine_missing',
      code: null,
      retryable: false,
      message: null,
      degraded: 'true',
      format: 'docx',
    });
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:degraded')).toBeTruthy());
    expect(utils.getByText(/排版引擎不可用/)).toBeTruthy();
    expect(utils.queryByTestId('office:reader:retry')).toBeNull();
    await fireEvent.press(utils.getByTestId('office:reader:degraded-download'));
    await waitFor(() =>
      expect(source.download).toHaveBeenCalledWith('task_1', 'f_docx', '周会纪要.docx', DOCX_MIME)
    );
  });

  it('POST 失败（开关关闭/失败可重试）：显式降级与显式重试，不自动循环 POST', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('分页预览未开启'), { status: 409, code: 'office_preview_disabled' })
    );
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:degraded')).toBeTruthy());
    expect(utils.getByText(/未开启/)).toBeTruthy();
    expect(utils.queryByTestId('office:reader:retry')).toBeNull();
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);

    // 重新打开另一个场景：failed retryable → 显示重试，点击后才再次 POST
    const second = makeSource();
    (second.source.preparePagePreview as jest.Mock)
      .mockResolvedValueOnce({
        status: 'failed',
        version: null,
        pageCount: 0,
        pages: [],
        pageRatios: [],
        searchable: false,
        widths: [960, 1600],
        retryAfterMs: null,
        leaseTtlMs: null,
        reason: 'office_preview_cancelled',
        code: 'office_preview_cancelled',
        retryable: true,
        message: null,
        degraded: null,
        format: 'docx',
      })
      .mockResolvedValueOnce(readyStatus(2));
    const rendered = await renderCard(second.source);
    await openSummary(rendered.utils);
    await openReaderFromSummary(rendered.utils);
    await waitFor(() => expect(rendered.utils.getByTestId('office:reader:degraded')).toBeTruthy());
    expect(rendered.utils.getByTestId('office:reader:retry')).toBeTruthy();
    expect(second.source.preparePagePreview).toHaveBeenCalledTimes(1);
    await fireEvent.press(rendered.utils.getByTestId('office:reader:retry'));
    await waitFor(() =>
      expect(rendered.utils.getByTestId('office:reader:page-image:1')).toBeTruthy()
    );
    expect(second.source.preparePagePreview).toHaveBeenCalledTimes(2);
  });

  it('摘要截断时明示且不宣称全文；阅读器摘要视图带说明', async () => {
    const { source } = makeSource({
      preview: jest.fn(async () => summaryOf(fileOf(), { truncated: true })),
    });
    const { utils } = await renderCard(source);
    await openSummary(utils);
    expect(utils.getByTestId('office:preview-truncated').props.children).toContain('64 KB');
    await openReaderFromSummary(utils);
    await fireEvent.press(utils.getByTestId('office:reader:more'));
    await fireEvent.press(utils.getByTestId('office:reader:menu-summary'));
    expect(utils.getByTestId('office:reader:summary-truncated').props.children).toContain('截断');
    expect(utils.getByTestId('office:reader:summary-disclaimer').props.children).toContain(
      '并非逐页全文'
    );
  });
});

describe('摘要请求乱序与关闭', () => {
  it('A→B→A 晚到的旧摘要不会覆盖当前文件', async () => {
    const fileA = fileOf('f_a', 'A.docx');
    const fileB = fileOf('f_b', 'B.docx');
    const pending: Array<ReturnType<typeof deferred<V9OfficePreviewView>>> = [];
    const preview = jest.fn(() => {
      const next = deferred<V9OfficePreviewView>();
      pending.push(next);
      return next.promise;
    });
    const { source } = makeSource({ preview: preview as unknown as V9OfficeSource['preview'] });
    const { utils } = await renderCard(source, deliveryOf([fileA, fileB]));

    await fireEvent.press(utils.getByTestId('office:preview:f_a'));
    await fireEvent.press(utils.getByTestId('office:preview:f_b'));
    expect(pending).toHaveLength(2);
    await act(async () => {
      pending[1].resolve(summaryOf(fileB, { text: 'B 正文' }));
      await Promise.resolve();
    });
    await waitFor(() => expect(utils.getByText('B 正文')).toBeTruthy());

    // 再打开 A（第三次请求），第一次 A 的迟到响应不得覆盖当前 B，也不得覆盖第二次 A
    await fireEvent.press(utils.getByTestId('office:preview:f_a'));
    expect(pending).toHaveLength(3);
    await act(async () => {
      pending[0].resolve(summaryOf(fileA, { text: '旧 A 正文' }));
      await Promise.resolve();
    });
    expect(utils.queryByText('旧 A 正文')).toBeNull();
    expect(utils.getByText('B 正文')).toBeTruthy();

    await act(async () => {
      pending[2].resolve(summaryOf(fileA, { text: '新 A 正文' }));
      await Promise.resolve();
    });
    await waitFor(() => expect(utils.getByText('新 A 正文')).toBeTruthy());
    expect(utils.queryByText('B 正文')).toBeNull();
  });
});

describe('阅读器交互：翻页、跳页、缩放、搜索与命中框', () => {
  it('底部操作、缩放防抖高清、搜索定位与游标分页', async () => {
    const searchResults = {
      version: 'pv1',
      results: [
        {
          page: 3,
          snippets: [
            {
              text: '…会议决定行动项…',
              boxes: [
                { x: 10, y: 20, width: 120, height: 14 },
                { x: 590, y: 20, width: 60, height: 14 },
              ],
            },
          ],
        },
      ],
      nextCursor: 'cursor-2',
      truncated: true,
      searchable: true,
    };
    const moreResults = {
      version: 'pv1',
      results: [{ page: 4, snippets: [{ text: '…另一处命中…', boxes: [] }] }],
      nextCursor: null,
      truncated: false,
      searchable: true,
    };
    const { source, fetchPagePreviewImage } = makeSource();
    (source.searchPagePreview as jest.Mock)
      .mockResolvedValueOnce(searchResults)
      .mockResolvedValueOnce(moreResults);
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(5));
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('1 / 5');

    await fireEvent.press(utils.getByTestId('office:reader:next'));
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 5')
    );
    await fireEvent.press(utils.getByTestId('office:reader:prev'));
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('1 / 5')
    );

    // 跳页
    await fireEvent.changeText(utils.getByTestId('office:reader:jump-input'), '5');
    await fireEvent(utils.getByTestId('office:reader:jump-input'), 'submitEditing');
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('5 / 5')
    );
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:5')).toBeTruthy());

    // 缩放：立即本地变换；防抖后只请求当前页 1600
    expect(utils.getByTestId('office:reader:zoom-label').props.children).toBe('100%');
    const callsBeforeZoom = fetchPagePreviewImage.mock.calls.length;
    await fireEvent.press(utils.getByTestId('office:reader:zoom-in'));
    expect(utils.getByTestId('office:reader:zoom-label').props.children).toBe('125%');
    expect(fetchPagePreviewImage.mock.calls.length).toBe(callsBeforeZoom);
    await waitFor(
      () =>
        expect(
          fetchPagePreviewImage.mock.calls.some(
            (call) => call[2].page === 5 && call[2].width === 1600
          )
        ).toBe(true),
      { timeout: 2000 }
    );
    await fireEvent.press(utils.getByTestId('office:reader:fit'));
    expect(utils.getByTestId('office:reader:zoom-label').props.children).toBe('100%');

    // 搜索：输入防抖 → 结果 → 点击跳页并显示可靠命中框
    await fireEvent.press(utils.getByTestId('office:reader:search-toggle'));
    await waitFor(() => expect(utils.getByTestId('office:reader:search-panel')).toBeTruthy());
    await fireEvent.changeText(utils.getByTestId('office:reader:search-input'), '行动项');
    await waitFor(() => expect(source.searchPagePreview).toHaveBeenCalledTimes(1), {
      timeout: 2000,
    });
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:search-result:3:0')).toBeTruthy()
    );
    await fireEvent.press(utils.getByTestId('office:reader:search-result:3:0'));
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('3 / 5')
    );
    // 只有落在页面范围内的可靠坐标显示命中框
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:3')).toBeTruthy());
    expect(utils.getByTestId('office:reader:hit-box:3:0')).toBeTruthy();
    expect(utils.queryByTestId('office:reader:hit-box:3:1')).toBeNull();

    // 加载更多：带游标追加
    await fireEvent.press(utils.getByTestId('office:reader:search-more'));
    await waitFor(() => expect(source.searchPagePreview).toHaveBeenCalledTimes(2));
    expect((source.searchPagePreview as jest.Mock).mock.calls[1][2]).toMatchObject({
      query: '行动项',
      version: 'pv1',
      cursor: 'cursor-2',
    });
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:search-result:4:0')).toBeTruthy()
    );
  });

  it('文本层不可用：搜索按钮禁用并明示，不影响翻页', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(
      readyStatus(3, { searchable: false })
    );
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    const toggle = utils.getByTestId('office:reader:search-toggle');
    expect(toggle.props.accessibilityLabel).toContain('搜索不可用');
    expect(toggle.props.accessibilityState?.disabled).toBe(true);
    await fireEvent.press(toggle);
    expect(utils.queryByTestId('office:reader:search-panel')).toBeNull();
    await fireEvent.press(utils.getByTestId('office:reader:next'));
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 3')
    );
    expect(source.searchPagePreview).not.toHaveBeenCalled();
  });

  it('搜索失败不阻断翻页', async () => {
    const { source } = makeSource();
    (source.searchPagePreview as jest.Mock).mockRejectedValue(new Error('search down'));
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('office:reader:search-toggle'));
    await fireEvent.changeText(utils.getByTestId('office:reader:search-input'), '项目');
    await waitFor(() => expect(utils.getByTestId('office:reader:search-error')).toBeTruthy(), {
      timeout: 2000,
    });
    await fireEvent.press(utils.getByTestId('office:reader:next'));
    await waitFor(() =>
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 3')
    );
  });
});

describe('Web 键盘、Esc 分层与暗色/窄屏', () => {
  it('Web 键盘翻页、输入框不抢键、Esc 分层关闭', async () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const fakeWindow = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    const dispatch = (key: string, target: Record<string, unknown> = { tagName: 'DIV' }) => {
      const event = { key, target, preventDefault: jest.fn() };
      for (const fn of listeners.get('keydown') ?? []) fn(event);
      return event;
    };
    try {
      const { source } = makeSource();
      (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(4));
      const { utils } = await renderCard(source);
      await openSummary(utils);
      await openReaderFromSummary(utils);
      await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());

      dispatch('ArrowRight');
      await waitFor(() =>
        expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 4')
      );
      dispatch('PageDown');
      await waitFor(() =>
        expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('3 / 4')
      );
      dispatch('ArrowLeft');
      await waitFor(() =>
        expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 4')
      );

      // 输入框编辑时不抢键
      dispatch('ArrowRight', { tagName: 'INPUT' });
      expect(utils.getByTestId('office:reader:page-indicator').props.children).toBe('2 / 4');

      // Esc 分层：搜索 → 菜单 → 摘要 → 关闭阅读器
      await fireEvent.press(utils.getByTestId('office:reader:search-toggle'));
      await waitFor(() => expect(utils.getByTestId('office:reader:search-panel')).toBeTruthy());
      dispatch('Escape', { tagName: 'INPUT' });
      await waitFor(() => expect(utils.queryByTestId('office:reader:search-panel')).toBeNull());
      expect(utils.getByTestId('office:reader')).toBeTruthy();

      await fireEvent.press(utils.getByTestId('office:reader:more'));
      await waitFor(() => expect(utils.getByTestId('office:reader:menu')).toBeTruthy());
      dispatch('Escape');
      await waitFor(() => expect(utils.queryByTestId('office:reader:menu')).toBeNull());
      expect(utils.getByTestId('office:reader')).toBeTruthy();

      await fireEvent.press(utils.getByTestId('office:reader:more'));
      await fireEvent.press(utils.getByTestId('office:reader:menu-summary'));
      expect(utils.getByTestId('office:reader:summary-text')).toBeTruthy();
      dispatch('Escape');
      await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());

      dispatch('Escape');
      await waitFor(() => expect(utils.queryByTestId('office:reader')).toBeNull());
      expect(utils.getByTestId('office:preview-sheet')).toBeTruthy();
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else delete (globalThis as { window?: unknown }).window;
      if (originalOS) Object.defineProperty(Platform, 'OS', originalOS);
    }
  });

  it('深色主题保留白纸原色；窄屏收起缩放/适宽次要操作', async () => {
    const originalWidth = Dimensions.get('window').width;
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(2));
    const { utils } = await renderCard(source, deliveryOf(), { themePreference: 'dark' });
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    const rootStyle = StyleSheet.flatten(utils.getByTestId('office:reader').props.style);
    expect(rootStyle.backgroundColor).toBe('#121416');
    const paperStyle = StyleSheet.flatten(utils.getByTestId('office:reader:page:1').props.style);
    expect(paperStyle.backgroundColor).toBe('#ffffff');

    // 窄屏（360）收起缩放与适宽，保留翻页/页码/跳页
    await act(async () => {
      Dimensions.set({
        window: { width: 360, height: 720, scale: 2, fontScale: 1 },
        screen: { width: 360, height: 720, scale: 2, fontScale: 1 },
      });
    });
    await waitFor(() => expect(utils.queryByTestId('office:reader:zoom-controls')).toBeNull());
    expect(utils.queryByTestId('office:reader:fit')).toBeNull();
    expect(utils.getByTestId('office:reader:prev')).toBeTruthy();
    expect(utils.getByTestId('office:reader:next')).toBeTruthy();
    expect(utils.getByTestId('office:reader:jump-input')).toBeTruthy();
    await act(async () => {
      Dimensions.set({
        window: { width: originalWidth, height: 800, scale: 2, fontScale: 1 },
        screen: { width: originalWidth, height: 800, scale: 2, fontScale: 1 },
      });
    });
  });

  it('关闭阅读器或卸载卡片会释放全部页图资源', async () => {
    const { source, resources } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(4));
    const { utils } = await renderCard(source);
    await openSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:reader:page-image:1')).toBeTruthy());
    expect(resources.length).toBeGreaterThan(0);
    await utils.unmount();
    expect(resources.every((item) => item.release.mock.calls.length === 1)).toBe(true);
  });
});
