/**
 * 云岫 Bluebird — 记忆系统 (server/memory.js) 行为测试
 *
 * 只读外部验证：不改被测源码，仅通过公开 API + 数据文件驱动。
 * 隔离说明：全程使用临时数据目录（BLUEBIRD_DATA_DIR），不读写 server/data 下的真实数据。
 * 用假 OpenAI client 拦截请求，从而观察「是否真的调用了模型」以及各条拒绝分支。
 * 运行：node --test --test-concurrency=1 <本文件>
 *
 * 串行说明：与 emotion.test.js 同理，本文件所有套件共用同一个 memory.json（临时目录内），
 * 其中「损坏的记忆文件被备份」用例会把它 rename 成 .corrupt 备份。任何并行执行
 * 都会让其他套件在读取时扑空，因此每个 describe 都显式声明 concurrency: 1，
 * 并在 before 中清掉本套件的历史残留。
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 静音被测模块的日志，保持测试输出可读
const origLog = console.log;
const origErr = console.error;
console.log = () => {};
console.error = () => {};

const SERVER_DIR = path.join(__dirname, '..', 'server');

// 隔离：全部数据落在系统临时目录，绝不触碰 server/data 下的真实记忆文件
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-memory-'));
process.env.BLUEBIRD_DATA_DIR = TMP_DIR;

const DATA_DIR = TMP_DIR;
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');

const memory = require(path.join(SERVER_DIR, 'memory.js'));
const {
  withExplicitMemoryExtractionDefaults,
} = require('./helpers/explicit-memory-extraction-client');

function seed(items) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(items, null, 2), 'utf8');
  memory.loadMemories();
}

/** 造一个可控的假 client：记录是否被调用，并按给定内容返回 */
function fakeClient(replyContent) {
  const state = { calls: 0, lastPayload: null };
  const client = {
    chat: {
      completions: {
        create: async payload => {
          state.calls++;
          state.lastPayload = payload || null;
          if (replyContent instanceof Error) throw replyContent;
          return {
            choices: [{ message: { content: replyContent } }],
          };
        },
      },
    },
  };
  return { client: withExplicitMemoryExtractionDefaults(client), state };
}

/** 构造一条能通过所有校验的模型返回 */
function validReply(overrides = {}) {
  return JSON.stringify({
    content: '用户叫宋泽',
    type: 'identity',
    keywords: ['名字', '宋泽'],
    confidence: 0.95,
    sourceQuote: '我叫宋泽',
    ...overrides,
  });
}

/** 消费掉可能残留的 pendingMemoryIntent，保证用例互不干扰 */
async function quiesce() {
  const { client } = fakeClient('{}');
  await memory.processMemory(client, '今天天气不错');
}

/** 套件必须串行执行：共用同一份记忆文件 */
const SERIAL = { concurrency: 1 };

/** 只清本套件自己的残留（含上一轮 .corrupt 备份），不动共享目录里的其他文件 */
function cleanOwnArtifacts() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const name of fs.readdirSync(DATA_DIR)) {
    if (name === 'memory.json' || name.startsWith('memory.json.corrupt-')) {
      fs.rmSync(path.join(DATA_DIR, name), { force: true });
    }
  }
}

before(() => {
  cleanOwnArtifacts();
});

after(() => {
  console.log = origLog;
  console.error = origErr;
});

describe('配置与基础读取', SERIAL, () => {
  test('MEMORY_ENABLED 默认开启', () => {
    assert.equal(memory.MEMORY_ENABLED, true);
  });

  test('空记忆库时 getMemories 返回空数组', () => {
    seed([]);
    assert.deepEqual(memory.getMemories(), []);
  });

  test('损坏的记忆文件被备份并回退为空库', () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MEMORY_FILE, '{ 坏掉的 JSON', 'utf8');
    memory.loadMemories();
    assert.deepEqual(memory.getMemories(), []);
    const backups = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('memory.json.corrupt-'));
    assert.ok(backups.length > 0, '应生成损坏备份');
  });

  test('getMemories 返回浅拷贝，外部改动不影响内部状态', () => {
    seed([{ content: '用户叫宋泽', type: 'identity', createdAt: '2026-01-01T00:00:00.000Z' }]);
    const list = memory.getMemories();
    list[0].content = '被改坏了';
    list.push({ content: '凭空插入' });
    const again = memory.getMemories();
    assert.equal(again.length, 1);
    assert.equal(again[0].content, '用户叫宋泽');
  });
});

describe('buildMemoryContext 上下文注入', SERIAL, () => {
  test('空记忆库返回空字符串', () => {
    seed([]);
    assert.equal(memory.buildMemoryContext('我叫什么'), '');
  });

  test('空消息返回空字符串', () => {
    seed([{ content: '用户叫宋泽', type: 'identity' }]);
    assert.equal(memory.buildMemoryContext(''), '');
    assert.equal(memory.buildMemoryContext('   '), '');
  });

  test('小记忆集也按相关性过滤，identity 仍保底注入', () => {
    seed([
      { content: '用户叫宋泽', type: 'identity' },
      { content: '用户喜欢喝美式咖啡', type: 'preference' },
    ]);
    const ctx = memory.buildMemoryContext('今天天气怎么样');
    assert.match(ctx, /【关于用户的长期记忆】/);
    assert.match(ctx, /用户叫宋泽/);
    assert.doesNotMatch(
      ctx,
      /用户喜欢喝美式咖啡/,
      '小库不得绕过相关性过滤无条件全量注入'
    );
  });

  test('记忆摘要按类别优先级排序（identity 在前）', () => {
    seed([
      { content: '用户住在杭州', type: 'fact' },
      { content: '用户叫宋泽', type: 'identity' },
    ]);
    const ctx = memory.buildMemoryContext('我住在哪里');
    const summaryLine = ctx.split('\n').find(l => l.startsWith('记忆摘要：'));
    assert.ok(summaryLine, '应包含记忆摘要行');
    assert.ok(
      summaryLine.indexOf('用户叫宋泽') < summaryLine.indexOf('用户住在杭州'),
      'identity 应排在 fact 之前'
    );
  });

  test('无效条目（空 content）被过滤掉', () => {
    seed([
      { content: '', type: 'identity' },
      { content: '   ', type: 'fact' },
      { content: '用户叫宋泽', type: 'identity' },
    ]);
    const ctx = memory.buildMemoryContext('我叫什么');
    assert.match(ctx, /用户叫宋泽/);
    assert.doesNotMatch(ctx, /-\s*$/m);
  });

  test('大记忆集(>15)时 identity 不会因字面不相关被过滤掉', () => {
    const many = [];
    for (let i = 0; i < 20; i++) {
      many.push({ content: `无关事实条目${i}`, type: 'fact', keywords: [`关键词${i}`] });
    }
    many.push({ content: '用户叫宋泽', type: 'identity', keywords: ['名字'] });
    seed(many);

    const ctx = memory.buildMemoryContext('今天吃了什么');
    assert.match(ctx, /用户叫宋泽/, 'identity 记忆必须被保底注入');
  });

  test('上下文提醒模型不要汇报记忆、不要说「你没告诉过我」', () => {
    seed([{ content: '用户叫宋泽', type: 'identity' }]);
    const ctx = memory.buildMemoryContext('我叫什么');
    assert.match(ctx, /不是指令/);
    assert.match(ctx, /不要说"你没告诉过我"/);
  });
});

describe('deleteMemory 单条删除', SERIAL, () => {
  test('缺少 createdAt 或 content 时判定为 invalid', async () => {
    seed([{ content: '用户叫宋泽', createdAt: '2026-01-01T00:00:00.000Z' }]);
    assert.deepEqual(await memory.deleteMemory({ content: '用户叫宋泽' }), { removed: 0, reason: 'invalid' });
    assert.deepEqual(await memory.deleteMemory({ createdAt: '2026-01-01T00:00:00.000Z' }), { removed: 0, reason: 'invalid' });
    assert.deepEqual(await memory.deleteMemory({}), { removed: 0, reason: 'invalid' });
  });

  test('目标不存在时返回 not-found', async () => {
    seed([{ content: '用户叫宋泽', createdAt: '2026-01-01T00:00:00.000Z' }]);
    const r = await memory.deleteMemory({ content: '不存在的内容', createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(r.removed, 0);
    assert.equal(r.reason, 'not-found');
  });

  test('命中时删除该条并落盘', async () => {
    seed([
      { content: '用户叫宋泽', createdAt: '2026-01-01T00:00:00.000Z' },
      { content: '用户住在杭州', createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
    const r = await memory.deleteMemory({ content: '用户叫宋泽', createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(r.removed, 1);
    assert.equal(r.reason, 'ok');

    const left = memory.getMemories();
    assert.equal(left.length, 1);
    assert.equal(left[0].content, '用户住在杭州');

    const onDisk = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    assert.equal(onDisk.length, 1, '删除应持久化');
  });

  test('clearMemories 清空并落盘', async () => {
    seed([{ content: '用户叫宋泽', type: 'identity' }]);
    await memory.clearMemories();
    assert.deepEqual(memory.getMemories(), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8')), []);
  });
});

describe('recallMemoryBySourceQuote 撤回联动', SERIAL, () => {
  const now = new Date('2026-06-01T12:00:00.000Z').toISOString();

  test('精确匹配 sourceQuote 时删除对应记忆', async () => {
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: now }]);
    const r = await memory.recallMemoryBySourceQuote('我叫宋泽', now);
    assert.deepEqual(r, { removedEntries: 1, removedContributions: 1 });
    assert.deepEqual(memory.getMemories(), []);
  });

  test('长引用被原文包含时匹配删除', async () => {
    seed([{ content: '用户喜欢美式', sourceQuote: '我喜欢喝美式咖啡', createdAt: now }]);
    const r = await memory.recallMemoryBySourceQuote('对了，我喜欢喝美式咖啡来着', now);
    assert.equal(r.removedEntries, 1);
  });

  test('高相似度(>=0.7)匹配删除', async () => {
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: now }]);
    const r = await memory.recallMemoryBySourceQuote('我叫宋泽呀', now);
    assert.equal(r.removedEntries, 1);
  });

  test('完全无关的文本不会误删', async () => {
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: now }]);
    const r = await memory.recallMemoryBySourceQuote('今天天气真不错', now);
    assert.deepEqual(r, { removedEntries: 0, removedContributions: 0 });
    assert.equal(memory.getMemories().length, 1);
  });

  test('记忆时间早于消息 5 秒以上时不匹配（时间窗保护）', async () => {
    const memoryTime = new Date('2026-06-01T11:50:00.000Z').toISOString(); // 早 10 分钟
    const sourceTime = new Date('2026-06-01T12:00:00.000Z').toISOString();
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: memoryTime }]);
    const r = await memory.recallMemoryBySourceQuote('我叫宋泽', sourceTime);
    assert.equal(r.removedEntries, 0, '时间窗外的记忆不应被误删');
  });

  test('记忆时间晚于消息 2 小时以上时不匹配', async () => {
    const memoryTime = new Date('2026-06-01T15:00:00.000Z').toISOString(); // 晚 3 小时
    const sourceTime = new Date('2026-06-01T12:00:00.000Z').toISOString();
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: memoryTime }]);
    const r = await memory.recallMemoryBySourceQuote('我叫宋泽', sourceTime);
    assert.equal(r.removedEntries, 0);
  });

  test('空来源文本直接返回两个 0', async () => {
    seed([{ content: '用户叫宋泽', sourceQuote: '我叫宋泽', createdAt: now }]);
    assert.deepEqual(await memory.recallMemoryBySourceQuote('', now), {
      removedEntries: 0,
      removedContributions: 0,
    });
    assert.deepEqual(await memory.recallMemoryBySourceQuote(null, now), {
      removedEntries: 0,
      removedContributions: 0,
    });
  });
});

describe('processMemory 提取流程（假 client 拦截）', SERIAL, () => {
  test('无触发词的普通消息不调用模型', async () => {
    await quiesce();
    seed([]);
    const { client, state } = fakeClient(validReply());
    await memory.processMemory(client, '今天天气真不错');
    assert.equal(state.calls, 0, '普通闲聊不应触发记忆提取');
  });

  test('含敏感词的消息直接跳过，绝不调用模型', async () => {
    await quiesce();
    seed([]);
    const { client, state } = fakeClient(validReply());
    await memory.processMemory(client, '我叫宋泽，我的密码是 abc123456');
    assert.equal(state.calls, 0, '敏感信息不应送进模型');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('触发词消息调用模型并成功保存记忆', async () => {
    await quiesce();
    seed([]);
    const { client, state } = fakeClient(validReply());
    await memory.processMemory(client, '我叫宋泽');
    assert.equal(state.calls, 1);

    const list = memory.getMemories();
    assert.equal(list.length, 1);
    assert.equal(list[0].content, '用户叫宋泽');
    assert.equal(list[0].type, 'identity');
    assert.ok(list[0].createdAt, '应写入创建时间');
  });

  test('「记一下…」也能触发记忆提取（B-2）', async () => {
    await quiesce();
    seed([]);
    const { client, state } = fakeClient(
      JSON.stringify({
        content: '用户提到我记不住时间',
        type: 'fact',
        keywords: ['记不住时间'],
        confidence: 0.95,
        sourceQuote: '你记不住时间这个问题',
      })
    );
    await memory.processMemory(client, '记一下你记不住时间这个问题');
    assert.equal(state.calls, 1, '「记一下」应触发记忆提取');
    assert.equal(memory.getMemories().length, 1, '应写入一条记忆');
  });

  test('「别忘了…」也能触发记忆提取（B-2）', async () => {
    await quiesce();
    seed([]);
    const { client, state } = fakeClient(
      JSON.stringify({
        content: '用户希望明天被提醒',
        type: 'goal',
        keywords: ['明天', '提醒'],
        confidence: 0.95,
        sourceQuote: '明天提醒我',
      })
    );
    await memory.processMemory(client, '别忘了明天提醒我');
    assert.equal(state.calls, 1, '「别忘了」应触发记忆提取');
    assert.equal(memory.getMemories().length, 1, '应写入一条记忆');
  });

  test('相同内容重复保存时去重（更新而非新增）', async () => {
    await quiesce();
    seed([{ content: '用户叫宋泽', type: 'identity', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
    const { client } = fakeClient(validReply());
    await memory.processMemory(client, '我叫宋泽');

    const list = memory.getMemories();
    assert.equal(list.length, 1, '不应产生重复记忆');
    assert.equal(list[0].createdAt, '2026-01-01T00:00:00.000Z', '应保留原始创建时间');
  });

  test('sourceQuote 不是用户原话时拒绝保存', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient(validReply({ sourceQuote: '这句不是用户说的' }));
    await memory.processMemory(client, '我叫宋泽');
    assert.deepEqual(memory.getMemories(), [], 'sourceQuote 必须来自用户原话');
  });

  test('类别证据不足时拒绝置信度 0.5 的候选', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient(validReply({ confidence: 0.5 }));
    await memory.processMemory(client, '我叫宋泽');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('未知 type 被拒绝', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient(validReply({ type: 'secret' }));
    await memory.processMemory(client, '我叫宋泽');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('content 超过 100 字符被拒绝', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient(validReply({ content: '很'.repeat(120), sourceQuote: '我叫宋泽' }));
    await memory.processMemory(client, '我叫宋泽');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('模型返回非法 JSON 时不崩溃、不写入', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient('这不是 JSON');
    await assert.doesNotReject(() => memory.processMemory(client, '我叫宋泽'));
    assert.deepEqual(memory.getMemories(), []);
  });

  test('模型返回空对象 {} 时不写入', async () => {
    await quiesce();
    seed([]);
    const { client } = fakeClient('{}');
    await memory.processMemory(client, '我叫宋泽');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('模型请求抛错时静默失败，不影响既有记忆', async () => {
    await quiesce();
    seed([{ content: '用户住在杭州', type: 'fact' }]);
    const { client } = fakeClient(new Error('API 挂了'));
    await assert.doesNotReject(() => memory.processMemory(client, '我叫宋泽'));
    assert.equal(memory.getMemories().length, 1, '既有记忆不应丢失');
  });

  test('client 为 null 时不崩溃（未配置 API Key 的降级路径）', async () => {
    await quiesce();
    seed([]);
    await assert.doesNotReject(() => memory.processMemory(null, '我叫宋泽'));
  });

  test('先发「记住」再发内容：意图跨消息传递', async () => {
    await quiesce();
    seed([]);

    // 第一轮：只有意图没有内容
    const first = fakeClient('{}');
    await memory.processMemory(first.client, '记住');
    assert.equal(first.state.calls, 1);

    // 第二轮：无触发词的普通消息，应被上一轮遗留的意图带动
    const second = fakeClient(validReply({ sourceQuote: '我叫宋泽' }));
    await memory.processMemory(second.client, '我叫宋泽');
    assert.equal(second.state.calls, 1, '待记忆意图应传递给下一条消息');
  });

  test('交错会话：待记忆意图不会被其他会话继承或消费', async () => {
    await quiesce();
    seed([]);

    const first = fakeClient('{}');
    await memory.processMemory(first.client, '记住', 'session-A');
    assert.equal(first.state.calls, 1);

    // B 的普通消息既不应因 A 的意图触发提取，也不应消费 A 的待处理状态。
    const otherSession = fakeClient(
      validReply({
        content: '我很喜欢抹茶',
        type: 'fact',
        keywords: ['抹茶'],
        sourceQuote: '我很喜欢抹茶',
      })
    );
    const otherOutcome = await memory.processMemory(
      otherSession.client,
      '我很喜欢抹茶',
      'session-B'
    );
    assert.equal(otherOutcome.reason, 'not_triggered');
    assert.equal(otherSession.state.calls, 0);
    assert.deepEqual(memory.getMemories(), []);

    // A 的下一条普通消息仍应消费 A 自己的待处理意图并完成提取。
    const continuation = fakeClient(
      validReply({
        content: '我很喜欢抹茶',
        type: 'fact',
        keywords: ['抹茶'],
        sourceQuote: '我很喜欢抹茶',
      })
    );
    const continuationOutcome = await memory.processMemory(
      continuation.client,
      '我很喜欢抹茶',
      'session-A'
    );
    assert.equal(continuation.state.calls, 1);
    assert.equal(continuationOutcome.written, true);
    assert.deepEqual(
      memory.getMemories()[0].contributions.map(contribution => contribution.sessionId),
      ['session-A']
    );
  });

  test('记忆数量超过上限(100)时裁剪最旧的非 identity 记忆', async () => {
    await quiesce();
    const many = [];
    for (let i = 0; i < 100; i++) {
      many.push({
        content: `无关事实条目${i}`,
        type: 'fact',
        keywords: [`关键词${i}`],
        confidence: 0.9,
        sourceQuote: '我叫宋泽',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      });
    }
    seed(many);

    const { client } = fakeClient(
      validReply({ content: '用户喜欢喝手冲咖啡', type: 'fact', sourceQuote: '我喜欢喝手冲咖啡' })
    );
    await memory.processMemory(client, '我叫宋泽，我喜欢喝手冲咖啡');

    const list = memory.getMemories();
    assert.equal(list.length, 100, '记忆总量应被限制在 100');
    assert.ok(list.some(m => m.content === '用户喜欢喝手冲咖啡'), '新记忆应保留');
    assert.ok(!list.some(m => m.content === '无关事实条目0'), '最旧的记忆应被裁剪');
  });

  test('identity 类型记忆在裁剪时被保护', async () => {
    await quiesce();
    const many = [];
    for (let i = 0; i < 100; i++) {
      many.push({
        content: `无关事实条目${i}`,
        type: 'fact',
        keywords: [`关键词${i}`],
        confidence: 0.9,
        sourceQuote: '我叫宋泽',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      });
    }
    many.push({
      content: '用户叫宋泽',
      type: 'identity',
      keywords: ['名字'],
      confidence: 0.95,
      sourceQuote: '我叫宋泽',
      createdAt: new Date(Date.UTC(2025, 0, 1)).toISOString(),
      updatedAt: new Date(Date.UTC(2025, 0, 1)).toISOString(),
    });
    seed(many);
    assert.equal(memory.getMemories().length, 101);

    const { client } = fakeClient(
      validReply({ content: '用户喜欢喝手冲咖啡', type: 'fact', sourceQuote: '我喜欢喝手冲咖啡' })
    );
    await memory.processMemory(client, '我叫宋泽，我喜欢喝手冲咖啡');

    const list = memory.getMemories();
    assert.equal(list.length, 100);
    assert.ok(list.some(m => m.content === '用户叫宋泽'), 'identity 记忆不应被裁剪');
  });
});

describe('落盘持久化（fsync，a5 回归防护）', SERIAL, () => {
  test('tmp 文件先 fsync 再原子 rename（C2：无 fsync 的写路径会被抓住）', async () => {
    seed([]);

    // 记录 open/fsync/rename 的事件序列。C2 的要求是"临时文件的数据先 fsync
    // 落盘，再 rename 覆盖目标"——只数 fsync 次数是不够的：atomic-write 里
    //  rename 之后还有一次目录 fsync，同样调 fs.fsyncSync，"文件 fsync 被删掉"
    // 的回归会被它喂饱而逃过检测（本次开发中实测过这个漏洞）。
    // 落盘走 server/atomic-write.js 的 writeFileAtomic（异步 FileHandle API）：
    // handle.sync() 不经过 fs.fsyncSync 的 JS 绑定，rename 走 fs.promises.rename，
    // 因此挂钩 fs.promises.open（包装返回的 handle 记录 sync）和 fs.promises.rename。
    const realOpenP = fs.promises.open;
    const realRenameP = fs.promises.rename;
    const events = [];

    fs.promises.open = async (p, ...rest) => {
      const handle = await realOpenP.call(fs.promises, p, ...rest);
      const realSync = handle.sync.bind(handle);

      handle.sync = async () => {
        events.push(['fsync', String(p)]);
        return realSync();
      };

      return handle;
    };
    fs.promises.rename = (from, to) => {
      events.push(['rename', from, to]);
      return realRenameP.call(fs.promises, from, to);
    };

    let writeError = null;
    try {
      const { client } = fakeClient(
        validReply({ content: '用户喜欢爬山', sourceQuote: '我喜欢爬山' })
      );
      await memory.processMemory(client, '记住，我喜欢爬山');
    } catch (error) {
      writeError = error;
    } finally {
      fs.promises.open = realOpenP;
      fs.promises.rename = realRenameP;
    }

    assert.equal(writeError, null, '落盘改造不应让 processMemory 报错');

    const renameIdx = events.findIndex(
      e => e[0] === 'rename' && e[2] === MEMORY_FILE
    );
    assert.ok(renameIdx >= 0, '落盘未走原子 rename');
    const tmpPath = events[renameIdx][1];
    const pidPrefix = `${MEMORY_FILE}.tmp-${process.pid}-`;
    assert.ok(
      tmpPath.startsWith(pidPrefix),
      `临时文件名不符合「带 pid」约定: ${tmpPath}`
    );
    const fsyncIdx = events.findIndex(
      e => e[0] === 'fsync' && e[1] === tmpPath
    );
    assert.ok(
      fsyncIdx >= 0 && fsyncIdx < renameIdx,
      '临时文件未在 rename 之前 fsync——写路径退化为无 fsync 的 writeFile + rename（C2 回归）'
    );

    const list = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
    assert.ok(
      list.some(item => item.content === '用户喜欢爬山'),
      '记忆内容未正确落盘'
    );
  });
});

describe('观察模式（Phase 1 BLUEBIRD_MEMORY_OBSERVER）', SERIAL, () => {
  test('默认 trigger：无触发词不调用模型（锁住回退行为）', async () => {
    await quiesce();
    seed([]);
    delete process.env.BLUEBIRD_MEMORY_OBSERVER;
    const { client, state } = fakeClient(validReply());
    await memory.processMemory(client, '今天天气真不错');
    assert.equal(state.calls, 0, '默认必须维持触发词门控');
    assert.equal(memory.getObserverMode(), 'trigger');
  });

  test('every_turn：无触发词也提取一次；空候选不写入', async () => {
    await quiesce();
    seed([]);
    process.env.BLUEBIRD_MEMORY_OBSERVER = 'every_turn';
    try {
      const { client, state } = fakeClient('{}');
      const outcome = await memory.processMemory(client, '今天天气真不错');
      assert.equal(state.calls, 1, '每轮观察必须对普通消息发起提取');
      // 模型返回 {} 会被 parseModelJson 解析成空对象 → 走 no_content；
      // model_empty 只留给解析失败的返回（Phase 0 口径）。
      assert.equal(outcome.reason, 'no_content');
      assert.equal(outcome.written, false);
      assert.equal(outcome.observerMode, 'every_turn');
      assert.deepEqual(memory.getMemories(), []);
    } finally {
      delete process.env.BLUEBIRD_MEMORY_OBSERVER;
    }
  });

  test('every_turn：提取成功照常写入', async () => {
    await quiesce();
    seed([]);
    process.env.BLUEBIRD_MEMORY_OBSERVER = 'every_turn';
    try {
      const { client, state } = fakeClient(validReply());
      await memory.processMemory(client, '我叫宋泽');
      assert.equal(state.calls, 1);
      const list = memory.getMemories();
      assert.equal(list.length, 1);
      assert.equal(list[0].content, '用户叫宋泽');
    } finally {
      delete process.env.BLUEBIRD_MEMORY_OBSERVER;
    }
  });

  test('every_turn：超长输入截到 2000 码点再进抽取器', async () => {
    await quiesce();
    seed([]);
    process.env.BLUEBIRD_MEMORY_OBSERVER = 'every_turn';
    try {
      const longText = '用户喜欢在雨天听爵士乐'.repeat(400); // 4800 码点
      const { client, state } = fakeClient('{}');
      await memory.processMemory(client, longText);
      assert.equal(state.calls, 1);
      const seen = String(state.lastPayload.messages[1].content);
      assert.ok(
        seen.length <= memory.EXTRACT_INPUT_MAX,
        `抽取输入必须截断，实际 ${seen.length}`
      );
      assert.ok(longText.startsWith(seen), '截断必须是前缀截断');
    } finally {
      delete process.env.BLUEBIRD_MEMORY_OBSERVER;
    }
  });
});

describe('抽取瞬态重试（B3）', SERIAL, () => {
  // 按脚本逐次返回的假 client：数组元素为 Error/类错误对象时抛出，否则作为补全返回
  function scriptClient(replies) {
    const state = { calls: 0 };
    const client = {
      chat: {
        completions: {
          create: async () => {
            const reply = replies[Math.min(state.calls, replies.length - 1)];
            state.calls++;
            if (reply instanceof Error) throw reply;
            if (reply && typeof reply === 'object' && reply.kind) throw reply;
            return { choices: [{ message: { content: reply } }] };
          },
        },
      },
    };
    return { client: withExplicitMemoryExtractionDefaults(client), state };
  }

  test('connection 类瞬态错误重试一次后成功写入', async () => {
    await quiesce();
    seed([]);
    const { client, state } = scriptClient([
      { kind: 'connection' },
      validReply(),
    ]);
    const outcome = await memory.processMemory(client, '我叫宋泽');
    assert.equal(state.calls, 2, '瞬态错误应恰好重试一次');
    assert.equal(outcome.written, true);
    assert.equal(memory.getMemories().length, 1);
  });

  test('auth 类确定性错误不重试', async () => {
    await quiesce();
    seed([]);
    const { client, state } = scriptClient([{ kind: 'auth' }]);
    // 既有契约：extractMemory 外层 catch 把模型错误转成 skip('model_error')，
    // 不上抛——断言落点是否写入与调用次数，而非 rejection。
    const outcome = await memory.processMemory(client, '我叫宋泽');
    assert.equal(outcome.written, false);
    assert.equal(outcome.reason, 'model_error');
    assert.equal(state.calls, 1, '确定性错误不消耗第二次调用');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('连续瞬态错误只重试一次（有界）', async () => {
    await quiesce();
    seed([]);
    const { client, state } = scriptClient([
      { kind: 'timeout' },
      { kind: 'timeout' },
    ]);
    const outcome = await memory.processMemory(client, '我叫宋泽');
    assert.equal(state.calls, 2, '重试上限为 2 次尝试');
    assert.equal(outcome.written, false);
    assert.equal(outcome.reason, 'model_error');
    assert.deepEqual(memory.getMemories(), []);
  });

  test('空返回（{}）不重试：那是模型的结论，不翻倍成本', async () => {
    await quiesce();
    seed([]);
    const { client, state } = scriptClient(['{}', validReply()]);
    const outcome = await memory.processMemory(client, '记住我叫宋泽');
    assert.equal(state.calls, 1, '空返回不应触发重试');
    assert.equal(outcome.reason, 'no_content');
    assert.deepEqual(memory.getMemories(), []);
  });
});
