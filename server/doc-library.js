/**
 * 云岫 Bluebird — 文档库（doc-library.js）
 *
 * DATA_DIR/documents/index.json 记录每份文档的解析状态与派生信息，
 * 内存串行队列驱动 queued→parsing→ready/failed 状态机。
 * 解析产物：归一化全文 documents/text/<fileId>.txt + 统一检索索引。
 * 删除时同步清理记录、文本、检索 source。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { config, DOC_ROOT_NAME } = require('./doc-config');
const { writeFileAtomicSync } = require('./atomic-write');

const INDEX_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function createDocLibrary(deps) {
  const {
    dataDir,
    readFileBuffer,
    getFileMeta,
    extractDocument,
    ingestDocumentText,
    removeSource,
  } = deps;

  const DOC_ROOT = path.join(dataDir, DOC_ROOT_NAME);
  const TEXT_DIR = path.join(DOC_ROOT, 'text');
  const INDEX_FILE = path.join(DOC_ROOT, 'index.json');

  const queue = [];
  let pumping = false;
  let records = loadRecords();

  function ensureDirs() {
    fs.mkdirSync(TEXT_DIR, { recursive: true });
  }

  function loadRecords() {
    try {
      const raw = fs.readFileSync(INDEX_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.documents === 'object') {
        return parsed.documents;
      }
    } catch (_) {
      /* 不存在或损坏：从空开始 */
    }
    return {};
  }

  function saveRecords() {
    ensureDirs();
    writeFileAtomicSync(INDEX_FILE, JSON.stringify({ version: INDEX_VERSION, documents: records }, null, 2));
  }

  function textFileFor(fileId) {
    return path.join(TEXT_DIR, `${fileId}.txt`);
  }

  function getRecord(fileId) {
    return records[fileId] || null;
  }

  function publicView(record) {
    if (!record) return null;
    return {
      fileId: record.fileId,
      status: record.status,
      stage: record.stage,
      progress: record.progress,
      pages: record.pages,
      chars: record.chars,
      chunkCount: record.chunkCount,
      outline: record.outline,
      error: record.error,
    };
  }

  function evictOldestIfNeeded(incomingId) {
    const ids = Object.keys(records).filter(id => id !== incomingId);
    if (ids.length < config.maxDocs) return null;
    ids.sort((a, b) => {
      const ta = Date.parse(records[a].updatedAt || 0) || 0;
      const tb = Date.parse(records[b].updatedAt || 0) || 0;
      return ta - tb;
    });
    const oldest = ids[0];
    cleanupDerived(oldest);
    delete records[oldest];
    saveRecords();
    return oldest;
  }

  function cleanupDerived(fileId) {
    const record = records[fileId];
    try {
      if (record && record.textFile) {
        const tf = path.join(dataDir, record.textFile);
        fs.rmSync(tf, { force: true });
      }
    } catch (_) {
      /* 文本可能已不存在 */
    }
    try {
      if (record && record.sourceId && typeof removeSource === 'function') {
        removeSource(record.sourceId);
      }
    } catch (_) {
      /* 索引清理失败不阻塞记录删除 */
    }
  }

  function setStage(record, stage, progress) {
    record.stage = stage;
    record.progress = progress;
    record.updatedAt = nowIso();
    saveRecords();
  }

  async function process(fileId) {
    const record = records[fileId];
    if (!record) return;
    record.status = 'parsing';
    setStage(record, 'extract', 10);

    const buffer = readFileBuffer(fileId);
    if (!buffer) {
      record.status = 'failed';
      record.error = 'doc_empty';
      record.errorText = '原文件不可读';
      setStage(record, 'extract', 10);
      return;
    }

    const ext = (record.name.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    const extracted = await extractDocument({ buffer, ext });
    if (!extracted.ok) {
      record.status = 'failed';
      record.error = extracted.errorCode;
      record.errorText = extracted.error;
      setStage(record, 'extract', 10);
      return;
    }

    record.pages = extracted.pages;
    record.chars = extracted.text.length;
    record.outline = extracted.outline;
    record.format = extracted.format;
    record.truncated = Boolean(extracted.truncated);

    ensureDirs();
    const textPath = textFileFor(fileId);
    fs.writeFileSync(textPath, extracted.text, 'utf8');
    record.textFile = path.relative(dataDir, textPath);
    setStage(record, 'chunk', 40);

    const ingested = await ingestDocumentText({
      fileId,
      name: record.name,
      mime: record.mime,
      text: extracted.text,
      pages: extracted.pages,
      outline: extracted.outline,
      format: extracted.format,
    });

    if (!ingested.ok) {
      // 索引写失败：全文仍可用，文档标 ready，发送时只用 outline+预览。
      record.status = 'ready';
      record.chunkCount = 0;
      record.indexError = ingested.errorCode;
      setStage(record, 'done', 100);
      return;
    }

    record.sourceId = ingested.sourceId;
    record.chunkCount = ingested.chunkCount;
    record.status = 'ready';
    setStage(record, 'done', 100);
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    const next = queue.shift();
    if (next) {
      process(next)
        .catch(error => {
          const record = records[next];
          if (record) {
            record.status = 'failed';
            record.error = 'doc_parse_timeout';
            record.errorText = '文档解析超时';
            setStage(record, 'extract', 10);
          }
        })
        .finally(() => {
          pumping = false;
          if (queue.length) pump();
        });
    }
  }

  function enqueue(fileId) {
    if (!config.enabled) return { ok: false, errorCode: 'doc_disabled' };
    const meta = getFileMeta(fileId);
    if (!meta) return { ok: false, errorCode: 'doc_not_found' };

    evictOldestIfNeeded(fileId);
    const existing = records[fileId];
    if (existing && existing.status === 'ready') {
      return { ok: true, document: publicView(existing), reused: true };
    }

    const record = {
      fileId,
      name: meta.name,
      mime: meta.mime,
      bytes: meta.size,
      status: 'queued',
      stage: 'queued',
      progress: 0,
      pages: 0,
      chars: 0,
      chunkCount: 0,
      outline: [],
      sourceId: null,
      textFile: null,
      error: null,
      errorText: null,
      truncated: false,
      indexError: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    records[fileId] = record;
    saveRecords();
    const doc = publicView(record);
    queue.push(fileId);
    pump();
    return { ok: true, document: doc };
  }

  function reparse(fileId) {
    const record = records[fileId];
    if (!record) return { ok: false, errorCode: 'doc_not_found' };
    record.status = 'queued';
    record.stage = 'queued';
    record.progress = 0;
    record.error = null;
    record.errorText = null;
    record.indexError = null;
    record.sourceId = null;
    record.chunkCount = 0;
    record.outline = [];
    record.updatedAt = nowIso();
    saveRecords();
    const doc = publicView(record);
    queue.push(fileId);
    pump();
    return { ok: true, document: doc };
  }

  function remove(fileId) {
    const record = records[fileId];
    if (!record) return { ok: false, errorCode: 'doc_not_found' };
    cleanupDerived(fileId);
    delete records[fileId];
    saveRecords();
    return { ok: true };
  }

  // 启动恢复：进程被杀时 parsing 记录重置为 queued 重新入队。
  function recover() {
    if (!config.enabled) return;
    let recovered = 0;
    for (const fileId of Object.keys(records)) {
      if (records[fileId].status === 'parsing') {
        records[fileId].status = 'queued';
        records[fileId].stage = 'queued';
        records[fileId].progress = 0;
        records[fileId].updatedAt = nowIso();
        queue.push(fileId);
        recovered += 1;
      }
    }
    if (recovered) saveRecords();
    if (queue.length) pump();
    return recovered;
  }

  return {
    enqueue,
    reparse,
    remove,
    getDocument: getRecord,
    publicView,
    recover,
    _records: records,
  };
}

module.exports = { createDocLibrary };
