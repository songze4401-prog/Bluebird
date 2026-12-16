const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 隔离：data-dir 在模块加载时解析，必须先设环境再 require。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-cross-session-'));
process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_RETRIEVAL = '1';
process.env.BLUEBIRD_API_TOKEN = 'test-token-cross-session';

const sessions = require('../server/sessions');
const retrieval = require('../server/retrieval');
const conversation = require('../server/retrieval/connectors/conversation');
const tool = require('../server/tool-search-past-messages');

function seed() {
  const first = sessions.createSession({ title: '宠物', userId: 'u1' });
  sessions.appendMessages(first.id, [
    { role: 'user', content: '我家狗叫豆豆，是金毛，三岁了。', createdAt: '2026-11-01T10:00:00.000Z' },
    { role: 'assistant', content: '记住了，豆豆是金毛。', createdAt: '2026-11-01T10:00:10.000Z' },
  ]);

  const second = sessions.createSession({ title: '旅行', userId: 'u1' });
  sessions.appendMessages(second.id, [
    { role: 'user', content: '上次去杭州玩了三天。', createdAt: '2026-11-05T09:00:00.000Z' },
  ]);

  const other = sessions.createSession({ title: '别人的会话', userId: 'u2' });
  sessions.appendMessages(other.id, [
    { role: 'user', content: '我家也有一只狗叫豆豆。', createdAt: '2026-11-06T09:00:00.000Z' },
  ]);

  return { first, second, other };
}

test('跨会话收集只取该用户的会话，chunk scope 为用户级', () => {
  const { first } = seed();
  const collected = conversation.collectUserConversationChunks('u1', {
    maxChunkChars: 400,
  });

  assert.equal(collected.sessions, 2);
  assert.equal(collected.items.length, 2);
  for (const item of collected.items) {
    assert.ok(item.source.id.startsWith('conversation-user:'));
    assert.equal(item.source.metadata.scope, 'user');
    for (const chunk of item.chunks) {
      assert.equal(chunk.scope.visibility, 'user');
      assert.equal(chunk.scope.userId, 'u1');
    }
  }

  // 排除当前会话后只剩另一个。
  const excluded = conversation.collectUserConversationChunks('u1', {
    excludeSessionId: first.id,
    maxChunkChars: 400,
  });
  assert.equal(excluded.items.length, 1);
});

test('跨会话检索命中历史原文，且不会串到其他用户', async () => {
  seed();

  const result = await retrieval.search({
    query: '豆豆',
    userId: 'u1',
    sessionId: null,
    crossSession: true,
    sources: ['conversation'],
    limit: 5,
  });

  assert.equal(result.ok, true);
  assert.ok(result.evidence.length >= 1);

  const joined = result.evidence.map(item => item.content).join('\n');
  assert.match(joined, /豆豆/);
  assert.doesNotMatch(joined, /我家也有一只狗/);

  const u2 = await retrieval.search({
    query: '豆豆',
    userId: 'u2',
    sessionId: null,
    crossSession: true,
    sources: ['conversation'],
    limit: 5,
  });
  assert.equal(u2.ok, true);
  assert.ok(u2.evidence.every(item => /我家也有一只狗/.test(item.content) || item.content.includes('豆豆')));
  assert.ok(!u2.evidence.some(item => item.content.includes('金毛，三岁')));
});

test('未开启跨会话且无 sessionId 时仍拒绝 conversation 检索', async () => {
  const result = await retrieval.search({
    query: '豆豆',
    userId: 'u1',
    sources: ['conversation'],
    limit: 5,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'session_required');
});

test('工具参数校验：query 必填、limit 夹到上限', () => {
  assert.equal(tool.validate({}).ok, false);
  assert.equal(tool.validate({ query: '   ' }).ok, false);
  assert.equal(tool.validate({ limit: 3 }).ok, false);

  const ok = tool.validate({ query: '豆豆', limit: 99 });
  assert.equal(ok.ok, true);
  assert.equal(ok.args.limit, 8);
});

test('工具在缺少用户身份时明确拒绝', async () => {
  const result = await tool.definition.handler({ query: '豆豆' }, { sessionId: 's1' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'user_required');
});

test('工具跨会话检索可查本用户其它会话，排除当前会话与其他用户', async () => {
  const marker = `隔离词${Date.now()}`;
  const older = sessions.createSession({ title: '跨会话来源', userId: 'u1' });
  sessions.appendMessages(older.id, [
    { role: 'user', content: `${marker} 只出现在这个旧会话里。`, createdAt: '2026-11-02T10:00:00.000Z' },
  ]);
  const current = sessions.createSession({ title: '当前会话', userId: 'u1' });
  sessions.appendMessages(current.id, [
    { role: 'user', content: `${marker} 属于当前会话，必须被排除。`, createdAt: '2026-11-03T10:00:00.000Z' },
  ]);
  const otherUser = sessions.createSession({ title: '其他用户', userId: 'u2' });
  sessions.appendMessages(otherUser.id, [
    { role: 'user', content: `${marker} 属于其他用户，不能返回。`, createdAt: '2026-11-04T10:00:00.000Z' },
  ]);

  const result = await tool.definition.handler(
    { query: marker, limit: 5 },
    { userId: 'u1', sessionId: current.id }
  );
  assert.equal(result.ok, true);
  assert.ok(result.matches.length >= 1);
  assert.ok(result.matches.every(item => item.sessionId !== current.id));
  assert.ok(result.matches.every(item => !item.text.includes('其他用户')));
  assert.ok(result.matches.some(item => item.text.includes('只出现在这个旧会话里')));
});
