'use strict';
/**
 * P2-1 / P2-7 共享的状态缓存写入器。
 *
 * 口径：进程内命中缓存，跨进程仍认文件事实——每次 load 用 mtime 复核，
 * 外部进程改过文件就重新读盘。save 只更新内存快照 + 序列化一次异步原子写，
 * 同一路径的多次 save 合并成最后一次快照；写失败降级为只内存并留受控日志。
 */
const fs = require('fs');
const path = require('path');
const { writeFileAtomicSync } = require('../atomic-write');

const caches = new Map();
const pending = new Map();

function mtimeOf(target) {
  try {
    return fs.statSync(target).mtimeMs;
  } catch (_) {
    return null;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function load(target, readFresh) {
  const mtime = mtimeOf(target);
  const hit = caches.get(target);
  if (hit && hit.mtime === mtime) return clone(hit.state);
  const state = readFresh(target);
  caches.set(target, { mtime, state: clone(state) });
  return clone(state);
}

function write(target, state) {
  caches.set(target, { mtime: mtimeOf(target), state: clone(state) });
  if (pending.get(target)) return target;
  pending.set(target, true);
  setImmediate(() => {
    const snapshot = caches.get(target);
    if (!snapshot) return;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeFileAtomicSync(target, JSON.stringify(snapshot.state, null, 2));
      caches.set(target, { mtime: mtimeOf(target), state: snapshot.state });
    } catch (error) {
      // 写失败不改变内存中的事实，进程继续运行；错误码受控，不含状态正文。
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          event: 'state_async_write_failed',
          file: target,
          reason: (error && error.code) || 'write_error',
        })
      );
    } finally {
      pending.delete(target);
    }
  });
  return target;
}

function invalidate(target) {
  caches.delete(target);
}

module.exports = { load, write, invalidate, mtimeOf };
