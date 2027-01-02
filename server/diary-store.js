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

const revisionOf = e => hash([e.id, e.text, e.editVersion || 0]);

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
    const file = shard(meta, day);
    if (!fs.existsSync(file)) return [];
    return load(file, meta, day)
      .filter(e => live(e, messages))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map(e => ({ ...e, sessionId }));
  }
  function edit({ userId, sessionId, day, id, revision, text }) {
    const { meta, messages } = owned(userId, sessionId);
    const file = shard(meta, day);
    const entries = load(file, meta, day);
    const row = entries.find(e => e.id === id && e.role === 'user');
    if (!row || !live(row, messages) || revisionOf(row) !== revision) return false;
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) return false;
    row.text = text.trim();
    row.editVersion = (row.editVersion || 0) + 1;
    save(file, meta, day, entries);
    return true;
  }
  return { put, readDay, edit, revisionOf };
}

// Only after successful session commit. Retention eviction is not a recall.
// If cleanup fails, live checks and rotated epochs still block stale reads.
function afterCommit(meta, removed, action, retry = false) {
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
    if (retry) throw new Error('cleanup deferred');
    if (action === 'trim') return;
    try {
      const job = {
        meta: { id: meta.id, userId: meta.userId, createdAt: meta.createdAt, diaryEpoch: meta.diaryEpoch },
        action, removed: removed.map(m => ({ day: dayOf(m.createdAt), digest: fingerprint(m) })),
      };
      fs.mkdirSync(queue, { recursive: true, mode: 0o700 });
      writeFileAtomicSync(path.join(queue, hash(job) + '.json'), JSON.stringify(job));
    } catch {
      console.error('Diary cleanup queue unavailable');
    }
  }
}


const queue = path.join(DATA_DIR, 'diary-cleanup');

// Replay only exact failed operations. Never infer a deletion from a missing
// or corrupt session database. Jobs contain no message or diary text.
function retryCleanup() {
  if (!fs.existsSync(queue)) return;
  for (const name of fs.readdirSync(queue)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(queue, name);
    try {
      const job = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (hash(job) + '.json' !== name) throw new Error('invalid job');
      if (job.action === 'clear') {
        afterCommit(job.meta, [], 'clear', true);
      } else if (job.action === 'recall') {
        for (const { day, digest } of job.removed) {
          const target = shard(job.meta, day);
          const rows = load(target, job.meta, day);
          if (rows.some(e => e.digest === digest)) {
            save(target, job.meta, day, rows.filter(e => e.digest !== digest));
          }
        }
      } else throw new Error('unknown action');
      fs.unlinkSync(file);
    } catch {
      console.error('Diary cleanup still pending');
    }
  }
}

// Backups may run in another process or against a restored data directory.
// Fail closed on unverifiable shards, without mutating the source.
function backupFilter(root) {
  let index;
  return file => {
    try {
      index ||= JSON.parse(fs.readFileSync(path.join(root, 'sessions.json'), 'utf8'));
      const name = path.basename(path.dirname(file));
      const meta = index.sessions.find(m => path.basename(folder(m)) === name);
      if (!meta) return false;
      const day = path.basename(file, '.json');
      if (path.basename(shard(meta, day)) !== path.basename(file)) return false;
      let messages = index.messages?.[meta.id];
      if (index.storage === 'split') {
        const prefix = createHash('sha256').update(meta.id).digest('hex');
        const part = index.messageFiles?.[meta.id] ?? prefix + '.json';
        if (!part.startsWith(prefix) || !/^(-[a-f0-9]{32})?\.json$/.test(part.slice(64))) return false;
        messages = JSON.parse(fs.readFileSync(path.join(root, 'sessions', part), 'utf8')).messages;
      }
      return Array.isArray(messages) && load(file, meta, day).every(e => live(e, messages));
    } catch {
      return false;
    }
  };
}

module.exports = { createDiary, afterCommit, retryCleanup, backupFilter };
