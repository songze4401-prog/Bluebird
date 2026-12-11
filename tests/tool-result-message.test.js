const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const message = require('../server/tool-result-message');
const store = require('../server/tool-result-store');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-tool-msg-'));
}

function makeLongResult(chars) {
  return { ok: true, items: Array.from({ length: chars }, (_, i) => `第${i}条记录`) };
}

test('未超限结果原样序列化，不落盘', () => {
  const dir = makeDir();
  const result = { ok: true, value: 42 };

  const content = message.buildToolMessageContent(result, {
    toolName: 'demo',
    callId: 'c1',
    sessionId: 's1',
    storeOptions: { dir },
  });

  assert.equal(content, JSON.stringify(result));
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('超限结果转为 ref + 预览，并可按 ref 读回原文', () => {
  const dir = makeDir();
  const result = makeLongResult(800);

  const content = message.buildToolMessageContent(result, {
    toolName: 'web_search',
    callId: 'call_9',
    sessionId: 'session_9',
    storeOptions: { dir },
  });

  const payload = JSON.parse(content);
  assert.equal(payload.ok, true);
  assert.equal(payload.code, 'result_externalized');
  assert.match(payload.ref, /^[a-f0-9]{64}$/);
  assert.ok(payload.preview.length <= message.TOOL_RESULT_PREVIEW);
  assert.ok(payload.chars > message.TOOL_RESULT_MAX);
  assert.match(payload.hint, /read_tool_result/);

  const read = store.readToolResult({ ref: payload.ref, limit: payload.chars }, { dir });
  assert.equal(read.ok, true);
  assert.equal(read.text, JSON.stringify(result));
});

test('外置失败时退回硬截断，不抛错', () => {
  const dir = makeDir();
  // 超过 store 的 2 MB 上限：保存失败，应退回 truncateText。
  const huge = { ok: true, text: 'x'.repeat(store.MAX_STORED_BYTES + 10) };

  const content = message.buildToolMessageContent(huge, {
    toolName: 'dump',
    callId: 'c2',
    sessionId: 's2',
    storeOptions: { dir },
  });

  assert.ok(content.length <= message.TOOL_RESULT_MAX);
  assert.ok(content.endsWith('…'));
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('undefined 结果返回空串，与历史 truncateText 行为一致', () => {
  const dir = makeDir();
  const content = message.buildToolMessageContent(undefined, { storeOptions: { dir } });
  assert.equal(content, '');
});

test('read_tool_result 的返回体保持内联，不触发二次外置', () => {
  const dir = makeDir();
  // 换行在 JSON 里转义成 \n，制造「长度不大但序列化后膨胀」的极端情况。
  const saved = store.saveToolResult({ text: '\n'.repeat(50_000) }, { dir });
  const readTool = require('../server/tool-read-result');

  const read = readTool.readFittingInline({ ref: saved.ref, offset: 0, limit: 20_000 }, { dir });
  assert.equal(read.ok, true);

  const content = message.buildToolMessageContent(read, { storeOptions: { dir } });
  const payload = JSON.parse(content);
  assert.notEqual(payload.code, 'result_externalized');
  assert.equal(payload.ok, true);
});
