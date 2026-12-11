const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../server/tool-result-store');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-tool-results-'));
}

test('保存后可按 ref 读回全文', () => {
  const dir = makeDir();
  const saved = store.saveToolResult(
    { toolName: 'web_search', callId: 'call_1', sessionId: 's1', text: 'hello 世界' },
    { dir }
  );

  assert.equal(saved.ok, true);
  assert.match(saved.ref, /^[a-f0-9]{64}$/);
  assert.equal(saved.chars, 8);

  const read = store.readToolResult({ ref: saved.ref }, { dir });
  assert.equal(read.ok, true);
  assert.equal(read.text, 'hello 世界');
  assert.equal(read.offset, 0);
  assert.equal(read.nextOffset, null);
});

test('同一内容重复保存得到同一 ref，不重复写文件', () => {
  const dir = makeDir();
  const first = store.saveToolResult({ text: '相同内容' }, { dir });
  const second = store.saveToolResult({ text: '相同内容' }, { dir });

  assert.equal(first.ref, second.ref);
  assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.json')).length, 1);
});

test('分段读取按 offset/limit 推进 nextOffset', () => {
  const dir = makeDir();
  const text = '一二三四五六七八九十'.repeat(100);
  const saved = store.saveToolResult({ text }, { dir });

  const first = store.readToolResult({ ref: saved.ref, offset: 0, limit: 300 }, { dir });
  assert.equal(first.ok, true);
  assert.equal(first.text.length, 300);
  assert.equal(first.nextOffset, 300);

  const last = store.readToolResult({ ref: saved.ref, offset: 900, limit: 300 }, { dir });
  assert.equal(last.ok, true);
  assert.equal(last.nextOffset, null);
  assert.equal(last.text.length, 100);
});

test('offset 越界时按末尾处理，不抛错', () => {
  const dir = makeDir();
  const saved = store.saveToolResult({ text: 'abc' }, { dir });

  const read = store.readToolResult({ ref: saved.ref, offset: 999 }, { dir });
  assert.equal(read.ok, true);
  assert.equal(read.text, '');
  assert.equal(read.nextOffset, null);
});

test('非法 ref 一律拒绝，不做路径拼接', () => {
  const dir = makeDir();
  for (const ref of ['../etc/passwd', 'ABC', '', 'a'.repeat(63), `${'a'.repeat(64)}x`]) {
    const read = store.readToolResult({ ref }, { dir });
    assert.equal(read.ok, false);
    assert.equal(read.code, 'invalid_ref');
  }
});

test('不存在的 ref 返回 artifact_not_found', () => {
  const dir = makeDir();
  const read = store.readToolResult({ ref: 'f'.repeat(64) }, { dir });
  assert.equal(read.ok, false);
  assert.equal(read.code, 'artifact_not_found');
});

test('超过外置上限的结果拒绝保存', () => {
  const dir = makeDir();
  const saved = store.saveToolResult(
    { text: 'x'.repeat(store.MAX_STORED_BYTES + 1) },
    { dir }
  );
  assert.equal(saved.ok, false);
  assert.equal(saved.code, 'result_too_large');
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('空结果不落盘', () => {
  const dir = makeDir();
  const saved = store.saveToolResult({ text: '' }, { dir });
  assert.equal(saved.ok, false);
  assert.equal(saved.code, 'empty_result');
});

test('sweep 淘汰超过 TTL 的条目', () => {
  const dir = makeDir();
  const old = store.saveToolResult({ text: '旧结果' }, { dir });
  const oldFile = path.join(dir, `${old.ref}.json`);

  // 把 mtime 拨到 TTL 之前，模拟过期。
  const expired = Date.now() - store.TTL_MS - 60_000;
  fs.utimesSync(oldFile, new Date(expired), new Date(expired));

  store.resetSweepThrottleForTests();
  store.saveToolResult({ text: '新结果' }, { dir, now: Date.now() });

  assert.equal(fs.existsSync(oldFile), false);
});
