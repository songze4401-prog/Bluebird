/**
 * 数据源适配层（lib/adapters）纯映射测试。
 *
 * 只测「后端字段 → 界面文案」的规则，不碰网络与 React。
 * 这些规则此前埋在 index.ts 里，无法单独验证；抽出的目的就是让它们可被固定。
 */
import { ApiError } from '../../lib/api/errors';
import { apiFetch } from '../../lib/api/client';
import { createChatSource } from '../../lib/adapters/chat';
import {
  agentBadge,
  formatChatTime,
  formatFileDate,
  formatFileSize,
  groupSessionsByDate,
  parseResultFrame,
  prettyModelName,
  toApprovalView,
  toFileEntry,
  toHistoryPage,
  toProfileView,
  toTaskView,
  toV9Memory,
  toV9MemoryWrite,
  toV9Model,
} from '../../lib/adapters';

describe('formatFileSize', () => {
  it('按 B / KB / MB 分段并保留一位小数', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(1023)).toBe('1023 B');
    expect(formatFileSize(1024)).toBe('1.0 KB');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(1024 * 1024)).toBe('1.0 MB');
  });
});

describe('时间格式化', () => {
  it('解析失败返回空串，界面据此不渲染时间', () => {
    expect(formatChatTime('not-a-date')).toBe('');
    expect(formatFileDate('not-a-date')).toBe('');
  });

  it('合法 ISO 输出可读文本', () => {
    expect(formatChatTime('2026-12-05T14:05:00.000Z')).toMatch(/^\d{2}:\d{2}$/);
    expect(formatFileDate('2026-12-05T14:05:00.000Z')).toContain('月');
  });
});

describe('agentBadge', () => {
  it('英文取前两位大写，中文取前两字，空值回退 AG', () => {
    expect(agentBadge('')).toBe('AG');
    expect(agentBadge('researcher')).toBe('RE');
    expect(agentBadge('研究员')).toBe('研究');
    expect(agentBadge('AI')).toBe('AI');
  });
});

describe('toHistoryPage', () => {
  it('透传分页元数据并过滤空正文', () => {
    const page = toHistoryPage({
      history: [
        { id: 'm2', role: 'assistant', content: '回复', createdAt: '2026-12-05T14:05:00Z' },
        { id: 'm1', role: 'user', content: '' },
      ],
      hasMore: true,
      nextCursor: 'm2',
    });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({ id: 'm2', role: 'assistant', text: '回复' });
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('m2');
  });

  it('空页时把 hasMore 收敛为 false，避免界面反复触发加载', () => {
    const page = toHistoryPage({ history: [], hasMore: true, nextCursor: 'ghost' });
    expect(page.hasMore).toBe(false);
    expect(page.messages).toEqual([]);
  });

  it('老服务端不返回分页字段时按「没有更多」处理', () => {
    const page = toHistoryPage({ history: [{ id: 'm1', content: 'x' }] });
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it('过滤 bot-result-* 消息：结果只在任务页显示，不进聊天页', () => {
    const page = toHistoryPage({
      history: [
        { id: 'm1', role: 'user', content: '帮我查一下' },
        { id: 'bot-result-task-1', role: 'assistant', content: '【研究员任务完成】摘要' },
        { id: 'm2', role: 'assistant', content: '正常回复' },
      ],
    });
    expect(page.messages.map((item) => item.id)).toEqual(['m1', 'm2']);
  });

  it('把历史行里的 toolSteps 映射成可展开的步骤', () => {
    const page = toHistoryPage({
      history: [
        {
          id: 'm3',
          role: 'assistant',
          content: '已经处理完。',
          toolSteps: [
            { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
            { name: 'workspace_write', ok: false, summary: '写入被拒绝', durationMs: 40 },
          ],
        },
      ],
    });

    expect(page.messages[0].steps).toEqual([
      { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
      { name: 'workspace_write', ok: false, summary: '写入被拒绝', durationMs: 40 },
    ]);
  });

  it('历史行没有合法 toolSteps 时不产生空步骤数组', () => {
    const page = toHistoryPage({
      history: [{ id: 'm4', role: 'assistant', content: '普通回复', toolSteps: [{ name: '' }] }],
    });
    expect(page.messages[0].steps).toBeUndefined();
  });

  it('把历史行里的 voice / muted 映射成语音条', () => {
    const url = `/voice/audio/${'a'.repeat(64)}.wav`;
    const page = toHistoryPage({
      history: [
        {
          id: 'm5',
          role: 'assistant',
          content: '这是一条语音回复',
          voice: { url, muted: true },
        },
      ],
    });

    expect(page.messages[0].voice).toEqual({ path: url, muted: true });
  });

  it('非法 voice URL 不进历史消息', () => {
    const page = toHistoryPage({
      history: [
        {
          id: 'm6',
          role: 'assistant',
          content: '非法语音地址',
          voice: { url: 'https://evil.example/a.wav', muted: false },
        },
      ],
    });

    expect(page.messages[0].voice).toBeUndefined();
  });
});

describe('parseResultFrame', () => {
  it('解析 result 事件，取 result.summary 作为摘要', () => {
    const events = parseResultFrame({
      type: 'result',
      taskId: 'task-1',
      status: 'completed',
      result: { summary: '调研完成' },
    });
    expect(events).toEqual([
      { type: 'result', taskId: 'task-1', status: 'completed', summary: '调研完成' },
    ]);
  });

  it('snapshot 展开为多条，忽略无 taskId 的项', () => {
    const events = parseResultFrame({
      type: 'snapshot',
      sessionId: 's1',
      results: [
        { type: 'result', taskId: 't1', status: 'completed', result: { summary: '完成' } },
        { type: 'delivery_failed', taskId: 't2', errorCode: 'parent_session_missing' },
        { type: 'result', status: 'completed' },
      ],
    });
    expect(events).toHaveLength(2);
    expect(events[0].summary).toBe('完成');
    expect(events[1]).toMatchObject({ type: 'delivery_failed', taskId: 't2', errorCode: 'parent_session_missing' });
  });

  it('心跳帧与坏帧返回空数组', () => {
    expect(parseResultFrame(null)).toEqual([]);
    expect(parseResultFrame({ type: 'ping' })).toEqual([]);
    expect(parseResultFrame({ type: 'result', taskId: '' })).toEqual([]);
  });
});

describe('toV9Memory', () => {
  it('英文枚举映射为中文标签', () => {
    const view = toV9Memory({ id: 'm1', content: '喜欢安静', type: 'preference', status: 'pending' });
    expect(view.type).toBe('偏好');
    expect(view.status).toBe('待确认');
  });

  it('未知枚举与缺失字段给安全默认值', () => {
    const view = toV9Memory({ content: 'x' });
    expect(view.type).toBe('事实');
    expect(view.status).toBe('活跃');
    expect(view.confidence).toBe(0);
    expect(view.keywords).toEqual([]);
    expect(view.sourceCount).toBe(0);
  });

  it('来源取第一条 contribution，validTo 为空时不出现该键', () => {
    const view = toV9Memory({
      content: 'x',
      contributions: [
        { sessionId: 's1', sourceQuote: '原话一' },
        { sessionId: 's2', sourceQuote: '原话二' },
      ],
    });
    expect(view.sourceQuote).toBe('原话一');
    expect(view.sourceSessionId).toBe('s1');
    expect(view.sourceCount).toBe(2);
    expect('validTo' in view).toBe(false);
  });
});

describe('toV9MemoryWrite', () => {
  it('动作翻中文并区分已写入/未写入', () => {
    const view = toV9MemoryWrite({
      at: '2026-12-13T02:00:00.000Z',
      sessionId: 'sess-1234567890',
      written: true,
      action: 'create',
      reason: 'new_fact',
      id: 'mem-1',
    });
    expect(view.head).toBe('新增 · 已写入');
    expect(view.reason).toBe('new_fact');
    expect(view.small).toBe('会话 sess-123 · 条目 mem-1');
    expect(view.time).toContain('12月13日');
  });

  it('错误码优先于原因，缺失字段不留正文', () => {
    const view = toV9MemoryWrite({ written: false, action: 'update', errorCode: 'write_failed' });
    expect(view.head).toBe('更新 · 未写入');
    expect(view.reason).toBe('write_failed');
    expect(view.small).toBe('—');
    expect(view.time).toBe('');
  });
});

describe('toV9Model', () => {
  it('描述由「工具/对话 · 视觉/文本 · 窗口」组成', () => {
    const view = toV9Model(
      { id: 'm', name: 'M', contextWindow: 128000, capabilities: { tools: true, vision: true } },
      { id: 'p1', name: 'P1' }
    );
    expect(view.description).toBe('工具 · 视觉 · 128K 窗口声明');
    expect(view.providerId).toBe('p1');
    expect(view.providerName).toBe('P1');
  });

  it('未声明窗口与能力时给保守文案', () => {
    const view = toV9Model({ id: 'm', name: 'M' }, { id: 'p1' });
    expect(view.description).toBe('对话 · 文本 · 窗口未声明');
    expect(view.isDefault).toBe(false);
  });

  it('与默认模型匹配时标记 isDefault', () => {
    const view = toV9Model({ id: 'm', name: 'M' }, { id: 'p1' }, { providerId: 'p1', modelId: 'm' });
    expect(view.isDefault).toBe(true);
  });

  it('没有名称或名称等于 id 时展示美化后的名字', () => {
    // 上游 /models 不返回 name，同步进来 name === id
    expect(toV9Model({ id: 'qwen4-max', name: 'qwen4-max' }).name).toBe('Qwen4 Max');
    expect(toV9Model({ id: 'qwen4-max' }).name).toBe('Qwen4 Max');
  });

  it('有真实名称时保留原样，不被美化改写', () => {
    const view = toV9Model({ id: 'qwen4-max', name: '通义千问 Max' });
    expect(view.name).toBe('通义千问 Max');
  });
});

describe('prettyModelName', () => {
  it('去 vendor 前缀与日期快照后缀，并做品牌大小写', () => {
    expect(prettyModelName('qwen3-coder-flash-2025-07-28')).toBe('Qwen3 Coder Flash');
    expect(prettyModelName('gui-plus-2026-02-26')).toBe('GUI Plus');
    expect(prettyModelName('Xing/Xing4.1-Preview')).toBe('Xing4.1 Preview');
    expect(prettyModelName('vanchin/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash');
    expect(prettyModelName('ZHIPU/GLM-5.4')).toBe('GLM 5.4');
    expect(prettyModelName('qwen-deep-research')).toBe('Qwen Deep Research');
  });

  it('空值与无字母数字的输入安全返回', () => {
    expect(prettyModelName('')).toBe('');
    expect(prettyModelName('Xing/')).toBe('Xing/');
  });
});

describe('groupSessionsByDate', () => {
  it('按日期分组、最近日期在前、组内保持原顺序', () => {
    const groups = groupSessionsByDate([
      { id: 'a', title: '旧', updatedAt: '2026-12-01T10:00:00Z' },
      { id: 'b', title: '新一', updatedAt: '2026-12-03T10:00:00Z' },
      { id: 'c', title: '新二', updatedAt: '2026-12-03T09:00:00Z' },
    ]);
    expect(groups.map((g) => g.id)).toEqual(['2026-12-03', '2026-12-01']);
    expect(groups[0].label).toBe('12月3日');
    expect(groups[0].items.map((i) => i.id)).toEqual(['b', 'c']);
  });

  it('缺少 updatedAt 的行被跳过，空标题回退「新会话」', () => {
    const groups = groupSessionsByDate([
      { id: 'x' },
      { id: 'y', updatedAt: '2026-12-02T00:00:00Z' },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].items[0]).toEqual({ id: 'y', title: '新会话' });
  });
});

describe('toTaskView', () => {
  it('标题取目标首行，超过 42 字截断加省略号', () => {
    const longGoal = '甲'.repeat(60);
    const view = toTaskView({ taskId: 't1', goal: longGoal, botId: 'bot' }, {});
    expect(view.title).toHaveLength(43);
    expect(view.title.endsWith('…')).toBe(true);
  });

  it('状态映射为中文，未知状态原样保留', () => {
    expect(toTaskView({ status: 'running' }, {}).status).toBe('执行中');
    expect(toTaskView({ status: 'weird' }, {}).status).toBe('weird');
  });

  it('Agent 名称优先取名称表，缺失回退 botId', () => {
    expect(toTaskView({ botId: 'b1' }, { b1: '研究员' }).agent).toBe('研究员');
    expect(toTaskView({ botId: 'b2' }, {}).agent).toBe('b2');
  });
});

describe('toApprovalView', () => {
  it('有路径时拼在操作名后面', () => {
    const view = toApprovalView(
      { approvalId: 'a1', operation: 'workspace.write', payload: { path: 'notes.md' } },
      {}
    );
    expect(view.title).toBe('工作区写入：notes.md');
  });

  it('无路径时只显示操作名，meta 含 Agent 名', () => {
    const view = toApprovalView({ operation: 'unknown.op' }, { b: '研究员' });
    expect(view.title).toBe('unknown.op');
    expect(view.meta).toContain('Agent');
  });
});

describe('toProfileView', () => {
  it('过滤空分组，标签缺失时回退分组键', () => {
    const view = toProfileView({
      sections: { identity: [{ memoryId: 'm1', content: 'x' }], empty: [] },
      sectionLabels: {},
      counts: { active: 1 },
      digest: 'd1',
    });
    expect(view.groups).toHaveLength(1);
    expect(view.groups[0].type).toBe('identity');
    expect(view.activeCount).toBe(1);
    expect(view.digest).toBe('d1');
  });

  it('反馈列表补稳定 id', () => {
    const view = toProfileView({
      sections: {},
      feedback: { recent: [{ action: 'confirm', reason: 'ok', at: '2026-12-05' }] },
    });
    expect(view.feedback[0].id).toBe('fb-live-0');
    expect(view.feedback[0].action).toBe('confirm');
  });
});

describe('toFileEntry', () => {
  it('扩展名只认 MD / PNG / JSON，其余归 FILE', () => {
    expect(toFileEntry({ name: 'a.md' }).type).toBe('MD');
    expect(toFileEntry({ name: 'b.png' }).type).toBe('PNG');
    expect(toFileEntry({ name: 'c.json' }).type).toBe('JSON');
    expect(toFileEntry({ name: 'd.zip' }).type).toBe('FILE');
    expect(toFileEntry({ name: 'noext' }).type).toBe('FILE');
  });

  it('id 优先取 path，缺失回退 name', () => {
    expect(toFileEntry({ path: 'dir/a.md', name: 'a.md' }).id).toBe('dir/a.md');
    expect(toFileEntry({ name: 'a.md' }).id).toBe('a.md');
  });
});

// P3：待确认步骤的确认 / 取消。只测「端点 + 请求体 + 错误语义」，不碰真实网络。
jest.mock('../../lib/api/client', () => ({
  ...jest.requireActual('../../lib/api/client'),
  apiFetch: jest.fn(),
}));

describe('resolvePendingWrite', () => {
  const originalBase = process.env.EXPO_PUBLIC_API_URL;

  beforeAll(() => {
    process.env.EXPO_PUBLIC_API_URL = 'http://test.local';
  });

  afterAll(() => {
    if (originalBase === undefined) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = originalBase;
  });

  beforeEach(() => {
    (apiFetch as jest.Mock).mockReset();
  });

  it('确认走 confirm 端点，并把会话回执映射成聊天消息', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        receipt: {
          id: 'workspace-result-wsw_abc',
          role: 'assistant',
          content: '【工作区回执】命令执行已执行',
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      }),
    });
    const source = createChatSource()!;
    const receipt = await source.resolvePendingWrite!('s1', 'wsw_abc', 'confirm');

    expect(apiFetch).toHaveBeenCalledWith('/workspace/pending/wsw_abc/confirm', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 's1' }),
    });
    expect(receipt?.id).toBe('workspace-result-wsw_abc');
    expect(receipt?.text).toContain('【工作区回执】');
  });

  it('取消走 reject 端点', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ ok: true, receipt: null }) });
    const source = createChatSource()!;
    await source.resolvePendingWrite!('s1', 'wsw_abc', 'reject');

    expect(apiFetch).toHaveBeenCalledWith('/workspace/pending/wsw_abc/reject', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 's1' }),
    });
  });

  it('404 与 409 按「已消费」处理，不抛错', async () => {
    const source = createChatSource()!;

    (apiFetch as jest.Mock).mockRejectedValueOnce(new ApiError('已处理', { status: 404 }));
    await expect(source.resolvePendingWrite!('s1', 'wsw_a', 'confirm')).resolves.toBeNull();

    (apiFetch as jest.Mock).mockRejectedValueOnce(new ApiError('已过期', { status: 409 }));
    await expect(source.resolvePendingWrite!('s1', 'wsw_b', 'reject')).resolves.toBeNull();
  });

  it('其他错误（如 500）照常抛出，界面据此提示失败', async () => {
    const source = createChatSource()!;
    (apiFetch as jest.Mock).mockRejectedValueOnce(new ApiError('服务端失败', { status: 500 }));

    await expect(source.resolvePendingWrite!('s1', 'wsw_c', 'confirm')).rejects.toBeInstanceOf(ApiError);
  });
});

// 请求级模型：对话框选中的模型随本次 /chat 请求下发；未选时不带字段、走服务端默认。
describe('请求级模型', () => {
  const originalBase = process.env.EXPO_PUBLIC_API_URL;

  beforeAll(() => {
    process.env.EXPO_PUBLIC_API_URL = 'http://test.local';
  });
  afterAll(() => {
    if (originalBase === undefined) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = originalBase;
  });
  beforeEach(() => {
    (apiFetch as jest.Mock).mockReset();
  });

  it('选中模型时把 providerId / modelId 放进请求体', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ reply: '好的', assistantMessageId: 'm1' }),
    });
    const source = createChatSource()!;
    await source.send('s1', '你好', undefined, 'c1', undefined, undefined, {
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });

    const body = JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body as string);
    expect(body.providerId).toBe('deepseek');
    expect(body.modelId).toBe('deepseek-flash');
  });

  it('未选模型时不带这两个字段', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ reply: '好的', assistantMessageId: 'm1' }),
    });
    const source = createChatSource()!;
    await source.send('s1', '你好', undefined, 'c1');

    const body = JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('providerId');
    expect(body).not.toHaveProperty('modelId');
  });
});

// 长文档上传与解析状态：只测「端点 + 字段映射」，不碰真实网络。
describe('文档上传与解析状态', () => {
  const originalBase = process.env.EXPO_PUBLIC_API_URL;

  beforeAll(() => {
    process.env.EXPO_PUBLIC_API_URL = 'http://test.local';
  });
  afterAll(() => {
    if (originalBase === undefined) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = originalBase;
  });
  beforeEach(() => {
    (apiFetch as jest.Mock).mockReset();
  });

  it('uploadFile 返回 { id, document }', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id: 'f1', document: { fileId: 'f1', status: 'queued' } }),
    });
    const source = createChatSource()!;
    const result = await source.uploadFile!('data:application/pdf;base64,AAAA', 'a.pdf');
    expect(result.id).toBe('f1');
    expect(result.document?.status).toBe('queued');
    expect(apiFetch).toHaveBeenCalledWith(
      '/uploads/file',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('getDocumentStatus 读取文档视图', async () => {
    (apiFetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, document: { fileId: 'f1', status: 'ready', pages: 3 } }),
    });
    const source = createChatSource()!;
    const doc = await source.getDocumentStatus!('f1');
    expect(doc?.status).toBe('ready');
    expect(doc?.pages).toBe(3);
    expect(apiFetch).toHaveBeenCalledWith(
      '/uploads/file/f1/document',
      expect.objectContaining({ timeoutMs: 10000 })
    );
  });
});
