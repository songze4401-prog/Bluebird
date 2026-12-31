'use strict';

// Internal only. One atomic shard per owner/session generation and local day.
// Each entry has ONE source. Multi-source summaries belong to the next layer.
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fingerprint = m => hash([m.id, m.role, m.createdAt, m.content]);
const folder = meta => path.join(DATA_DIR, 'diary',
  hash([meta.userId, meta.id, meta.createdAt, meta.diaryEpoch || null]));

function dayOf(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('invalid diary timestamp');
  return new Date(time + 8 * 3600000).toISOString().slice(0, 10);
}

function shard(meta, day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || dayOf(day) !== day) {
    throw new Error('invalid diary day');
  }
  return path.join(folder(meta), day + '.json');
}

function load(file, meta, day) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  if (data.version !== 1 || data.userId !== meta.userId || data.sessionId !== meta.id ||
      data.day !== day || !Array.isArray(data.entries) ||
      !data.entries.every(e => e && typeof e.text === 'string' &&
        typeof e.messageId === 'string' && dayOf(e.createdAt) === day &&
        e.id === hash([path.basename(folder(meta)), e.messageId, e.digest]))) {
    throw new Error('invalid diary shard');
  }
  return data.entries;
}

function save(file, meta, day, entries) {
  if (!entries.length) return fs.rmSync(file, { force: true });
  fs.mkdirSync(folder(meta), { recursive: true, mode: 0o700 });
  writeFileAtomicSync(file, JSON.stringify({
    version: 1, userId: meta.userId, sessionId: meta.id, day, entries,
  }));
}

function live(entry, messages) {
  const matches = messages.filter(m => m.id === entry.messageId);
  if (!matches.length) return entry.trimmed === true;
  return matches.length === 1 && entry.digest === fingerprint(matches[0]);
}

function createDiary(resolve) {
  function owned(userId, sessionId) {
    if (typeof userId !== 'string' || !userId.trim()) throw new Error('diary unavailable');
    const state = resolve(sessionId);
    if (!state || state.meta.userId !== userId) throw new Error('diary unavailable');
    return state;
  }

  function put({ userId, sessionId, messageId, text, eventAt = null, expectedSource = null }) {
    const { meta, messages } = owned(userId, sessionId);
    const matches = messages.filter(m => m.id === messageId);
    if (typeof messageId !== 'string' || !messageId || matches.length !== 1 ||
        !['user', 'assistant'].includes(matches[0].role)) throw new Error('invalid diary source');
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        (eventAt !== null && (typeof eventAt !== 'string' || !Number.isFinite(Date.parse(eventAt))))) {
      throw new Error('invalid diary entry');
    }
    const m = matches[0];
    if (expectedSource && fingerprint(m) !== fingerprint(expectedSource)) {
      throw new Error('diary source changed');
    }
    const day = dayOf(m.createdAt);
    const file = shard(meta, day);
    const entries = load(file, meta, day).filter(e => live(e, messages));
    const digest = fingerprint(m);
    const id = hash([path.basename(folder(meta)), messageId, digest]);
    const entry = { id, messageId, digest, role: m.role, createdAt: m.createdAt,
      eventAt, text: text.trim(), trimmed: false };
    const index = entries.findIndex(e => e.id === id);
    if (expectedSource && index >= 0) return { id, day, existing: true };
    if (index < 0) entries.push(entry);
    else entries[index] = entry;
    save(file, meta, day, entries);
    return { id, day };
  }

  function readDay({ userId, sessionId, day }) {
    const { meta, messages } = owned(userId, sessionId);
    return load(shard(meta, day), meta, day)
      .filter(e => live(e, messages))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map(e => ({ ...e, sessionId }));
  }
  return { put, readDay };
}

// Only after successful session commit. Retention eviction is not a recall.
// If cleanup fails, live checks and rotated epochs still block stale reads.
function afterCommit(meta, removed, action) {
  try {
    if (action === 'clear') return fs.rmSync(folder(meta), { recursive: true, force: true });
    if (!removed.length || !fs.existsSync(folder(meta))) return;
    const days = new Map();
    for (const m of removed) {
      const day = dayOf(m.createdAt);
      if (!days.has(day)) days.set(day, new Set());
      days.get(day).add(fingerprint(m));
    }
    for (const [day, hashes] of days) {
      const file = shard(meta, day);
      const entries = load(file, meta, day);
      if (!entries.some(e => hashes.has(e.digest))) continue;
      const next = action === 'trim'
        ? entries.map(e => hashes.has(e.digest) ? { ...e, trimmed: true } : e)
        : entries.filter(e => !hashes.has(e.digest));
      save(file, meta, day, next);
    }
  } catch {
    console.error('Diary cleanup failed after session commit', action);
  }
}

module.exports = { createDiary, afterCommit };
