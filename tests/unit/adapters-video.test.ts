/**
 * 视频数据源适配层测试：纯归一化函数 + uploadVideo 调用形态。
 *
 * createUploadTask 用 jest.mock 替身，不碰真实文件系统与网络；
 * getVideoJob / getVideoTimeline 通过 stub global fetch 验证归一化。
 * 注意：本文件不依赖 package.json 的 moduleNameMapper——mock 在文件内声明。
 */
import { createChatSource, toVideoJobView, toVideoTimelineEvents } from '../../lib/adapters/chat';
import { getApiBaseUrl } from '../../lib/api/runtime-config';

jest.mock('expo-file-system/legacy', () => ({
  createUploadTask: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));

import { createUploadTask } from 'expo-file-system/legacy';

const createUploadTaskMock = createUploadTask as unknown as jest.Mock;

describe('toVideoJobView', () => {
  it('POST 202 响应 {ok, job} → 收敛出任务视图', () => {
    const view = toVideoJobView({
      ok: true,
      job: { id: 'v-1', status: 'queued', stage: 'queued', progress: 0, error: null },
    });
    expect(view).toMatchObject({ id: 'v-1', status: 'queued', stage: 'queued', progress: 0, error: null });
  });

  it('GET 单任务响应 {job: publicView} 同样兼容，缺字段不猜测', () => {
    const view = toVideoJobView({
      job: { id: 'v-2', status: 'failed', error: { code: 'video_ffmpeg_missing', message: '缺少 ffmpeg' } },
    });
    expect(view.id).toBe('v-2');
    expect(view.status).toBe('failed');
    expect(view.error?.code).toBe('video_ffmpeg_missing');
    expect(view.stage).toBeUndefined();
    expect(view.progress).toBeUndefined();
  });

  it('缺 id 直接抛错，不返回半残视图', () => {
    expect(() => toVideoJobView({ job: { status: 'queued' } })).toThrow('missing id');
  });
});

describe('toVideoTimelineEvents', () => {
  it('timeline 字段 → 事件列表，partial 透传', () => {
    const { timeline, partial } = toVideoTimelineEvents({
      timeline: [
        { start: 2, end: 8, text: '门被推开', confidence: 0.9 },
        { start: 12, end: 20, text: '人物走进房间' },
      ],
      partial: true,
      failureCount: 1,
    });
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toEqual({ start: 2, end: 8, text: '门被推开', confidence: 0.9 });
    expect(partial).toBe(true);
  });

  it('非法条目（缺 text / 非数值时间）丢弃，空时间线返回空数组', () => {
    const { timeline, partial } = toVideoTimelineEvents({
      timeline: [
        { start: 'x', end: 8, text: '坏时间' },
        { start: 2, end: 8, text: '' },
        { start: 4, end: 9, text: '合法' },
      ],
    });
    expect(timeline).toEqual([{ start: 4, end: 9, text: '合法', confidence: undefined }]);
    expect(partial).toBe(false);
    expect(toVideoTimelineEvents(null).timeline).toEqual([]);
  });
});

describe('chatSource 视频方法', () => {
  beforeAll(() => {
    process.env.EXPO_PUBLIC_API_URL = 'http://api.test';
    process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN = 'test-token';
  });
  afterAll(() => {
    delete process.env.EXPO_PUBLIC_API_URL;
    delete process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
  });
  beforeEach(() => {
    createUploadTaskMock.mockReset();
  });

  function makeSource() {
    const source = createChatSource();
    expect(source).toBeDefined();
    return source!;
  }

  it('uploadVideo 以二进制裸流 + Authorization 头上传到 /video/jobs?name=…', async () => {
    createUploadTaskMock.mockReturnValue({
      uploadAsync: jest.fn().mockResolvedValue({
        status: 202,
        body: JSON.stringify({ ok: true, job: { id: 'v-9', status: 'queued' } }),
      }),
      cancelAsync: jest.fn(),
    });
    const source = makeSource();
    const jobId = await source.uploadVideo!('file:///tmp/clip.mp4', 'video/mp4', '我的视频.mp4');

    expect(jobId).toBe('v-9');
    expect(createUploadTaskMock).toHaveBeenCalledTimes(1);
    const [url, fileUri, options] = createUploadTaskMock.mock.calls[0];
    expect(url).toBe(`${getApiBaseUrl()}/video/jobs?name=` + encodeURIComponent('我的视频.mp4'));
    expect(fileUri).toBe('file:///tmp/clip.mp4');
    expect(options.uploadType).toBe('binary-content');
    expect(options.headers.Authorization).toMatch(/^Bearer /);
    expect(options.headers['Content-Type']).toBe('video/mp4');
  });

  it('uploadVideo 非成功状态码抛错', async () => {
    createUploadTaskMock.mockReturnValue({
      uploadAsync: jest.fn().mockResolvedValue({ status: 413, body: JSON.stringify({ error: 'too large' }) }),
      cancelAsync: jest.fn(),
    });
    const source = makeSource();
    await expect(source.uploadVideo!('file:///tmp/clip.mp4', 'video/mp4', 'c.mp4')).rejects.toThrow(
      'video upload failed (413)'
    );
  });

  it('getVideoJob / getVideoTimeline 走 apiFetch 并完成归一化', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ job: { id: 'v-9', status: 'analyzing', stage: 'analyzing', progress: 40 } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ timeline: [{ start: 1, end: 5, text: '开场' }], partial: false }),
      });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof global.fetch;
    try {
      const source = makeSource();
      const job = await source.getVideoJob!('v-9');
      expect(job).toMatchObject({ id: 'v-9', status: 'analyzing', progress: 40 });
      const timeline = await source.getVideoTimeline!('v-9');
      expect(timeline.timeline).toHaveLength(1);
      expect(fetchMock.mock.calls[0][0]).toBe(`${getApiBaseUrl()}/video/jobs/v-9`);
      expect(fetchMock.mock.calls[1][0]).toBe(`${getApiBaseUrl()}/video/jobs/v-9/timeline`);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
