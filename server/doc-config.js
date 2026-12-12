/**
 * 云岫 Bluebird — 长文档处理配置（doc-config.js）
 *
 * 全部配置项有默认值（§10），运行期只读 process.env，进程内缓存一次。
 * 关闭 BLUEBIRD_DOC_PARSE 即回到上传不建文档记录的旧行为。
 */
'use strict';

function readInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === '1' || value === 'true';
}

const DOC_ROOT_NAME = 'documents';

const config = {
  enabled: readBool(process.env.BLUEBIRD_DOC_PARSE, true),
  maxPages: readInt(process.env.BLUEBIRD_DOC_MAX_PAGES, 500),
  maxChars: readInt(process.env.BLUEBIRD_DOC_MAX_CHARS, 2000000),
  chunkChars: readInt(process.env.BLUEBIRD_DOC_CHUNK_CHARS, 1800),
  chunkOverlap: readInt(process.env.BLUEBIRD_DOC_CHUNK_OVERLAP, 200),
  parseTimeoutMs: readInt(process.env.BLUEBIRD_DOC_PARSE_TIMEOUT_MS, 60000),
  contextChars: readInt(process.env.BLUEBIRD_DOC_CONTEXT_CHARS, 12000),
  topKPerFile: readInt(process.env.BLUEBIRD_DOC_TOP_K_PER_FILE, 3),
  maxDocs: readInt(process.env.BLUEBIRD_DOC_MAX_DOCS, 200),
  queueConcurrency: readInt(process.env.BLUEBIRD_DOC_QUEUE, 1),
};

module.exports = { config, DOC_ROOT_NAME };
