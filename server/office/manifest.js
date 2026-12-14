/* global module */
/**
 * 阶段 5A：交付清单（office.bundle.v1）schema。
 *
 * 清单是「一组文件的唯一权威描述」，通过既有的产物引用 {kind,id,version}
 * 存进 result.artifacts（5B）。它**不**是任务状态的第二份副本，也**不**是
 * 可检索的知识正文——正文只有文件字节本身。
 *
 * 硬约束（任务书 §4）：
 *   - 每次任务只提交一份清单，包含全部文件。产物协议按 kind 去重（同一任务
 *     同一 kind 只保留最后一次），所以逐文件提交同一 kind 会把前面的文件挤掉。
 *   - 对外 DTO 只给 taskId/fileId/name/format/mime/sizeBytes/previewable，
 *     绝不暴露 blobKey、磁盘路径、内容或长期下载令牌。
 *   - 清单里的 blobKey 是内部键，读之前必须过白名单正则（防路径穿越）。
 */
const spec = require('./spec');
const { OfficeError } = require('./errors');

const KIND = 'office.bundle.v1';
const SCHEMA_VERSION = 1;
// 预览能力由格式描述表派生（阶段 6A）：二进制/未知容器不得回落成文本预览。
// 对外仍保留这个常量名，旧调用方读到的是同一份 txt/md/csv 列表。
const PREVIEWABLE_FORMATS = Object.freeze(
  spec.FORMAT_KEYS.filter(format => spec.isPreviewable(format))
);
const FILE_ID_RE = /^of_[0-9a-f]{24}$/;
const BLOB_KEY_RE = /^(grp_[0-9a-f]{32})\/(of_[0-9a-f]{24})\.bin$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function invalid(message, details = null) {
  return new OfficeError('office_manifest_invalid', message, 409, details);
}

/** 由准备记录（prepared.json）构造清单；两者必须来自同一份数据，避免两处各写一套。 */
function buildManifest(prepared, { createdAt = null } = {}) {
  if (!prepared || !Array.isArray(prepared.files)) {
    throw invalid('准备记录缺少文件条目');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    requestHash: prepared.requestHash,
    rendererVersion: String(prepared.rendererVersion || spec.RENDERER_VERSION),
    createdAt: createdAt || prepared.createdAt || null,
    files: prepared.files.map(file => ({
      fileId: file.fileId,
      name: file.name,
      format: file.format,
      mime: file.mime,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      blobKey: file.blobKey,
    })),
  };
}

/**
 * 校验清单结构，返回规范化副本（只保留白名单字段）。
 * 任何一处不合规都抛 office_manifest_invalid，不做「尽力修补」——
 * 清单是交付的权威依据，修补过的清单等于伪造交付。
 */
function validateManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('清单必须是对象');
  }
  if (value.schemaVersion !== SCHEMA_VERSION) {
    throw invalid('清单版本不支持', { schemaVersion: value.schemaVersion });
  }
  if (!SHA256_RE.test(String(value.requestHash || ''))) {
    throw invalid('清单缺少规格指纹');
  }
  const rendererVersion = String(value.rendererVersion || '');
  if (!rendererVersion) throw invalid('清单缺少渲染器版本');
  const rawFiles = value.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw invalid('清单里没有文件');
  }
  if (rawFiles.length > spec.LIMITS.maxFiles) {
    throw invalid(`清单文件数超过上限 ${spec.LIMITS.maxFiles}`, { files: rawFiles.length });
  }

  let groupKey = null;
  const seen = new Set();
  const files = rawFiles.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalid('清单文件条目必须是对象', { index });
    }
    const fileId = String(raw.fileId || '');
    if (!FILE_ID_RE.test(fileId)) {
      throw invalid('清单文件 id 无效', { index });
    }
    if (seen.has(fileId)) {
      throw invalid('清单存在重复文件 id', { index, fileId });
    }
    seen.add(fileId);
    const blobMatch = BLOB_KEY_RE.exec(String(raw.blobKey || ''));
    if (!blobMatch) {
      throw invalid('清单存储键无效', { index, fileId });
    }
    if (blobMatch[2] !== fileId) {
      throw invalid('清单存储键与文件 id 不一致', { index, fileId });
    }
    if (groupKey === null) groupKey = blobMatch[1];
    if (blobMatch[1] !== groupKey) {
      // 一份清单只能指向一个文件组：跨组混装会让「整组可见/整组不可见」失效。
      throw invalid('清单文件不属于同一文件组', { index, fileId });
    }
    const format = String(raw.format || '');
    if (!spec.FORMATS[format]) {
      throw new OfficeError('office_format_unsupported', '清单里出现不支持的格式', 409, {
        index,
        format: format || null,
      });
    }
    if (raw.mime !== spec.mimeFor(format)) {
      throw invalid('清单 MIME 与格式不一致', { index, fileId });
    }
    const sizeBytes = raw.sizeBytes;
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
      throw invalid('清单文件大小无效', { index, fileId });
    }
    if (sizeBytes > spec.LIMITS.maxFileBytes) {
      throw invalid('清单文件大小超过上限', { index, fileId, sizeBytes });
    }
    const sha256 = String(raw.sha256 || '');
    if (!SHA256_RE.test(sha256)) {
      throw invalid('清单文件哈希无效', { index, fileId });
    }
    const name = String(raw.name || '');
    if (!name) throw invalid('清单文件缺少名称', { index, fileId });
    return { fileId, name, format, mime: raw.mime, sizeBytes, sha256, blobKey: raw.blobKey };
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    requestHash: value.requestHash,
    rendererVersion,
    createdAt: value.createdAt ? String(value.createdAt) : null,
    groupKey,
    files,
  };
}

/**
 * 对外 DTO：只给前端能用的字段。blobKey / sha256 / 路径一律不出现——
 * 文件 ID 本身不授予访问权，鉴权与归属校验在 5B 的路由层完成。
 */
function summarize(manifest) {
  const validated = manifest && Array.isArray(manifest.files) && manifest.groupKey
    ? manifest
    : validateManifest(manifest);
  return {
    schemaVersion: SCHEMA_VERSION,
    files: validated.files.map(file => ({
      fileId: file.fileId,
      name: file.name,
      format: file.format,
      mime: file.mime,
      sizeBytes: file.sizeBytes,
      previewable: spec.isPreviewable(file.format),
    })),
  };
}

module.exports = {
  KIND,
  SCHEMA_VERSION,
  PREVIEWABLE_FORMATS,
  FILE_ID_RE,
  BLOB_KEY_RE,
  buildManifest,
  validateManifest,
  summarize,
};
