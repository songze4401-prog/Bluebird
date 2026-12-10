/* global module, __dirname, Buffer */
/**
 * 工具结果外置存储（tool-result-store.js）。
 *
 * 背景：agent-runtime 对回传给模型的工具结果做 TOOL_RESULT_MAX 硬截断，
 * 超限部分直接丢弃，模型事后无法恢复，只能让模型重跑一次工具。这里把
 * 超限结果落盘保存，历史里只留引用（ref）与预览，模型需要细节时通过
 * read_tool_result 工具按 ref 分段读回。
 *
 * 落点：`<DATA_DIR>/tool-results/<sha256>.json`，一结果一文件，文件名即
 * 内容摘要，重复保存天然幂等。
 *
 * 清理：每个文件带 createdAt，超过 TTL 或超出条数上限时按最旧淘汰。
 * 外置只是缓存，不是权威数据，淘汰后 read 返回 artifact_not_found，
 * 模型重跑工具即可恢复。
 *
 * 安全边界：ref 只接受 64 位小写十六进制，拼路径前强校验，杜绝穿越。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { textLength } = require('./text-utils');

const DEFAULT_DIR = path.join(DATA_DIR, 'tool-results');
const STORE_VERSION = 1;
// 单个结果的外置硬上限：超过就不再落盘，退回原有截断语义。
// 2 MB 足以覆盖绝大多数检索/文件读取结果，又不至于把磁盘写爆。
const MAX_STORED_BYTES = 2 * 1024 * 1024;
// 保留条数上限与存活时间：外置是缓存，过期淘汰不影响正确性。
const MAX_ENTRIES = 200;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 单次读取的分段上限（码点）。默认值与 TOOL_RESULT_MAX 对齐。
const READ_DEFAULT_CHARS = 4000;
const READ_MAX_CHARS = 20000;
// 清理节流：连续保存时不反复扫目录。
const SWEEP_INTERVAL_MS = 60 * 1000;

const REF_RE = /^[a-f0-9]{64}$/;

let lastSweepAt = 0;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function resolveDir(options) {
  const raw = options && typeof options.dir === 'string' ? options.dir.trim() : '';
  return raw ? path.resolve(raw) : DEFAULT_DIR;
}

/**
 * 保存一段超限的工具结果。
 *
 * @param {{toolName?: string, callId?: string, sessionId?: string, text: string}} input
 * @param {{dir?: string, now?: number}} [options]
 * @returns {{ok: true, ref: string, chars: number, bytes: number} | {ok: false, code: string, error: string}}
 */
function saveToolResult(input, options = {}) {
  const text = input && typeof input.text === 'string' ? input.text : '';
  if (!text) {
    return { ok: false, code: 'empty_result', error: '结果为空，无需外置' };
  }

  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_STORED_BYTES) {
    return {
      ok: false,
      code: 'result_too_large',
      error: `结果超过外置上限（${bytes} > ${MAX_STORED_BYTES} 字节）`,
    };
  }

  const ref = sha256(text);
  const dir = resolveDir(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  try {
    ensureDir(dir);
    const file = path.join(dir, `${ref}.json`);
    // 同名文件已存在说明内容完全相同，直接复用，不重写。
    if (!fs.existsSync(file)) {
      const record = {
        version: STORE_VERSION,
        ref,
        toolName: typeof input.toolName === 'string' ? input.toolName : '',
        callId: typeof input.callId === 'string' ? input.callId : '',
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
        createdAt: now,
        chars: textLength(text),
        bytes,
        text,
      };
      fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    }
    sweep(dir, now);
    return { ok: true, ref, chars: textLength(text), bytes };
  } catch (error) {
    return {
      ok: false,
      code: 'artifact_write_failed',
      error: error && error.message ? error.message : '写入外置结果失败',
    };
  }
}

/**
 * 按引用分段读取。
 *
 * @param {{ref?: string, offset?: number, limit?: number}} input
 * @param {{dir?: string, now?: number}} [options]
 * @returns {{ok: true, ref: string, chars: number, offset: number, text: string, nextOffset: number|null}
 *   | {ok: false, code: string, error: string}}
 */
function readToolResult(input, options = {}) {
  const ref = input && typeof input.ref === 'string' ? input.ref.trim() : '';
  if (!REF_RE.test(ref)) {
    return { ok: false, code: 'invalid_ref', error: 'ref 必须是 64 位十六进制摘要' };
  }

  const dir = resolveDir(options);
  const file = path.join(dir, `${ref}.json`);

  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return {
      ok: false,
      code: 'artifact_not_found',
      error: '外置结果不存在或已过期，请重新执行原工具',
    };
  }

  if (!record || record.ref !== ref || typeof record.text !== 'string') {
    return { ok: false, code: 'artifact_corrupted', error: '外置结果已损坏，请重新执行原工具' };
  }

  const chars = textLength(record.text);
  const rawOffset = Number.isFinite(input.offset) ? Math.floor(input.offset) : 0;
  const offset = Math.min(Math.max(rawOffset, 0), chars);
  const rawLimit = Number.isFinite(input.limit) ? Math.floor(input.limit) : READ_DEFAULT_CHARS;
  const limit = Math.min(Math.max(rawLimit, 1), READ_MAX_CHARS);

  const slice = Array.from(record.text).slice(offset, offset + limit).join('');
  const nextOffset = offset + textLength(slice) < chars ? offset + textLength(slice) : null;

  return {
    ok: true,
    ref,
    toolName: record.toolName || '',
    chars,
    offset,
    text: slice,
    nextOffset,
    // 分段不是结尾时明确提示，避免模型把一次分段当成完整结果。
    summary:
      nextOffset === null
        ? `已读取 ${offset}-${chars} 字，结果已到末尾`
        : `已读取 ${offset}-${offset + textLength(slice)} 字，共 ${chars} 字；用 offset=${nextOffset} 继续`,
  };
}

/**
 * 清理过期与超量条目。按 mtime 升序淘汰最旧的。
 * 失败静默：清理是尽力而为，不影响保存与读取。
 */
function sweep(dir, now) {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;

  let names;
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch (_) {
    return;
  }

  const entries = [];
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      entries.push({ full, mtimeMs: stat.mtimeMs });
    } catch (_) {
      /* 单个文件读失败不影响其它清理 */
    }
  }

  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);

  const expired = entries.filter(entry => now - entry.mtimeMs > TTL_MS);
  const overflowStart = Math.max(0, entries.length - MAX_ENTRIES);
  const victims = new Set([
    ...expired.map(entry => entry.full),
    ...entries.slice(0, overflowStart).map(entry => entry.full),
  ]);

  for (const full of victims) {
    try {
      fs.unlinkSync(full);
    } catch (_) {
      /* 已被其它进程删除或占用：忽略 */
    }
  }
}

/** 仅测试用：重置清理节流，让清理逻辑可被连续验证。 */
function resetSweepThrottleForTests() {
  lastSweepAt = 0;
}

module.exports = {
  DEFAULT_DIR,
  MAX_STORED_BYTES,
  MAX_ENTRIES,
  TTL_MS,
  READ_DEFAULT_CHARS,
  READ_MAX_CHARS,
  saveToolResult,
  readToolResult,
  resetSweepThrottleForTests,
};
