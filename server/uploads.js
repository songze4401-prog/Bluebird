'use strict';

/* global __dirname */

/**
 * 云岫 Bluebird — 多模态附件模块（图片 / 普通文件：上传 / 校验 / 存储 / 读取）
 *
 * 职责：
 * - 接收前端 base64 dataURL，校验后落到数据目录；
 * - 表情包（kind=sticker）同时登记进 stickers.json 索引，供 AI 回复引用；
 * - 普通文件保留扩展名落盘、登记 files.json 索引，文本类附带内容预览；
 * - 读取时按内容魔数判定图片类型，不信任客户端声明的 MIME 与文件名。
 *
 * 安全策略：
 * - 文件名用 UUID，图片扩展名由魔数推导、文件扩展名走白名单，杜绝路径遍历；
 * - 图片类型白名单 + 文件头魔数双重校验，文本改后缀冒充图片直接拒绝；
 * - 大小上限 MAX_IMAGE_BYTES / MAX_FILE_BYTES，超限拒绝；
 * - 落盘沿用 atomic-write 的同款策略（tmp 带 pid → fsync → rename），
 *   但本模块写的是二进制：writeFileDurable 固定 utf8 会破坏图片字节，
 *   因此这里用 Buffer 版私有实现，不改动 JSON 模块共用的 atomic-write.js。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 与 memory/emotion/sessions 保持一致的目录解析：测试用 BLUEBIRD_DATA_DIR
// 隔离，未设置时落在 server/data/。
const { DATA_DIR } = require('./data-dir');

const UPLOAD_ROOT = path.join(DATA_DIR, 'uploads');
const STICKERS_FILE = path.join(DATA_DIR, 'stickers.json');
const STICKERS_VERSION = 1;

// 普通文件（非图片）上传：与图片共用 uploads 根目录，但独立子目录与索引，
// 避免和图片的按月扫描逻辑互相干扰。
const FILE_ROOT = path.join(UPLOAD_ROOT, 'files');
const FILE_INDEX_FILE = path.join(UPLOAD_ROOT, 'files.json');
const FILE_INDEX_VERSION = 1;
// 单个文件上限 10MB：base64 后约 13.3MB，/uploads/file 的 json limit 放到 14MB。
const MAX_FILE_BYTES = 10 * 1024 * 1024;
// 索引只保留最近 500 条：文件本身仍留在磁盘，超限只丢弃元信息。
const MAX_FILE_INDEX = 500;
// 文本附件进模型上下文的上限：超过 512KB 不读、截断到 6000 字。
const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
const TEXT_PREVIEW_CHARS = 6000;
// 只按扩展名放行纯文本格式，避免读二进制当文本塞进模型上下文。
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'yaml', 'yml',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'java', 'kt', 'rs',
  'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'swift', 'sh', 'bash', 'zsh', 'sql',
  'html', 'htm', 'css', 'scss', 'less', 'xml', 'svg', 'ini', 'conf', 'toml',
  'env', 'properties', 'diff', 'patch',
]);
const EXT_RE = /^[a-z0-9]{1,8}$/;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const FILE_DATA_URL_RE = /^data:([^,]*);base64,([A-Za-z0-9+/=\s]+)$/;

// 单张图片上限 5MB：base64 后约 6.7MB，/uploads/image 路由的 json limit
// 相应放到 8MB。表情包通常远小于此。
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const KIND_IMAGE = 'image';
const KIND_STICKER = 'sticker';
const ALLOWED_KINDS = [KIND_IMAGE, KIND_STICKER];

// 魔数 → { mime, ext }。以文件内容为准，客户端声明仅作初筛。
const MAGIC_TABLE = [
  {
    mime: 'image/png',
    ext: 'png',
    test: buf =>
      buf.length > 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a,
  },
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    test: buf => buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  },
  {
    mime: 'image/gif',
    ext: 'gif',
    test: buf =>
      buf.length > 5 &&
      buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
      (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61,
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: buf =>
      buf.length > 12 &&
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50,
  },
];

// 路由层统一转 400/413 用
class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
  }
}

/** dataURL 初筛：只放行白名单 MIME 的 base64 dataURL */
const DATA_URL_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/;

function monthDir(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return path.join(UPLOAD_ROOT, `${y}-${m}`);
}

/** Buffer 版持久化写：与 atomic-write.js 同策略，但不强制 utf8 */
function writeBufferDurable(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const tmpFile = `${filePath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmpFile, 'w');
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  fs.renameSync(tmpFile, filePath);

  // 目录 fsync best-effort：Windows 需 'r+'，POSIX 需 'r'，都不支持就放弃
  for (const flag of ['r+', 'r']) {
    let dirFd;
    try {
      dirFd = fs.openSync(path.dirname(filePath), flag);
    } catch (_) {
      continue;
    }
    try {
      fs.fsyncSync(dirFd);
    } catch (_) {
      /* 文件系统不支持目录 fsync，内容本身已钉死，可接受 */
    } finally {
      fs.closeSync(dirFd);
    }
    break;
  }
}

function imageFilePath(id) {
  // id 只允许 UUID 形态：从输入侧就堵死路径遍历，不做"清洗"
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return null;
  }

  // 按月分目录，同 id 在全库唯一；逐月找，找不到即不存在
  let months = [];
  try {
    months = fs.readdirSync(UPLOAD_ROOT);
  } catch (_) {
    return null; // uploads 根目录不存在：还没有任何上传
  }

  for (const month of months) {
    const dir = path.join(UPLOAD_ROOT, month);
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    const hit = entries.find(name => name.startsWith(`${id}.`));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

function loadStickers() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STICKERS_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.stickers)) {
      return {
        version: STICKERS_VERSION,
        stickers: parsed.stickers.filter(
          s => s && typeof s.id === 'string' && typeof s.mime === 'string'
        ),
      };
    }
  } catch (_) {
    /* 不存在或损坏：按空索引处理，文件本身仍在，可人工恢复 */
  }
  return { version: STICKERS_VERSION, stickers: [] };
}

function saveStickers(store) {
  writeBufferDurable(
    STICKERS_FILE,
    Buffer.from(JSON.stringify(store, null, 2), 'utf8')
  );
}

/**
 * 保存一张图片。
 *
 * @param {object} input
 * @param {string} input.dataUrl  data:image/...;base64,....
 * @param {string} input.kind     'image' | 'sticker'
 * @param {string} [input.name]   原始文件名（仅作展示备注，不参与存储路径）
 * @returns {{id, kind, mime, size, name, createdAt}}
 */
function saveImage({ dataUrl, kind, name }) {
  if (!ALLOWED_KINDS.includes(kind)) {
    throw new UploadError(400, `不支持的图片类型 kind：${kind}`);
  }

  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    throw new UploadError(400, '缺少图片数据');
  }

  const matched = DATA_URL_RE.exec(dataUrl.trim());
  if (!matched) {
    throw new UploadError(
      400,
      '图片格式不支持：仅接受 JPEG / PNG / GIF / WebP 的 base64 dataURL'
    );
  }

  let buf;
  try {
    buf = Buffer.from(matched[2].replace(/\s+/g, ''), 'base64');
  } catch (_) {
    throw new UploadError(400, '图片 base64 解码失败');
  }

  if (!buf.length) {
    throw new UploadError(400, '图片内容为空');
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new UploadError(
      413,
      `图片超过大小上限（${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB）`
    );
  }

  // 以内容为准：声明的 MIME 只用于初筛，真实类型由魔数判定
  const magic = MAGIC_TABLE.find(entry => entry.test(buf));
  if (!magic) {
    throw new UploadError(400, '文件内容不是受支持的图片格式');
  }

  const id = crypto.randomUUID();
  const filePath = path.join(monthDir(), `${id}.${magic.ext}`);
  writeBufferDurable(filePath, buf);

  const displayName =
    typeof name === 'string' && name.trim()
      ? path.basename(name.trim()).slice(0, 100)
      : `${id}.${magic.ext}`;

  const meta = {
    id,
    kind,
    mime: magic.mime,
    size: buf.length,
    name: displayName,
    createdAt: new Date().toISOString(),
  };

  if (kind === KIND_STICKER) {
    const store = loadStickers();
    store.stickers.push(meta);
    // 索引无上限保护：表情包由用户上传，量级小；超上限时淘汰最旧的一半
    if (store.stickers.length > 500) {
      store.stickers = store.stickers.slice(-250);
    }
    saveStickers(store);
  }

  return meta;
}

function getImageMeta(id) {
  const filePath = imageFilePath(id);
  if (!filePath) return null;

  const ext = path.extname(filePath).slice(1);
  const magic = MAGIC_TABLE.find(entry => entry.ext === ext);
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch (_) {
    return null;
  }

  // 索引（stickers.json）里有更完整的元数据就复用，补齐 kind/name
  const store = loadStickers();
  const indexed = store.stickers.find(s => s.id === id);

  return {
    id,
    kind: indexed ? KIND_STICKER : KIND_IMAGE,
    mime: magic ? magic.mime : 'application/octet-stream',
    size,
    name: indexed ? indexed.name : path.basename(filePath),
    createdAt: indexed ? indexed.createdAt : undefined,
  };
}

function readImageBuffer(id) {
  const filePath = imageFilePath(id);
  if (!filePath) return null;
  try {
    return fs.readFileSync(filePath);
  } catch (_) {
    return null;
  }
}

/** 供视觉模型使用：读盘并转回 base64 dataURL */
function readImageDataUrl(id) {
  const buf = readImageBuffer(id);
  if (!buf) return null;
  const meta = getImageMeta(id);
  const mime = meta ? meta.mime : 'image/png';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function listStickers({ q = '', limit = 60 } = {}) {
  const keyword = String(q || '').trim();
  let list = loadStickers().stickers;

  if (keyword) {
    list = list.filter(s =>
      (s.name || '').includes(keyword) || s.id.includes(keyword)
    );
  }

  const max = Math.min(Math.max(Number(limit) || 60, 1), 200);
  return list.slice(-max).reverse();
}

/**
 * 删除图片文件与索引记录。调用方负责先确认没有消息再引用它
 * （引用检查在 index.js 的撤回 / 清理流程里做）。
 */
function deleteImage(id) {
  const filePath = imageFilePath(id);
  if (!filePath) return false;

  try {
    fs.unlinkSync(filePath);
  } catch (_) {
    return false;
  }

  const store = loadStickers();
  if (store.stickers.some(s => s.id === id)) {
    store.stickers = store.stickers.filter(s => s.id !== id);
    saveStickers(store);
  }
  return true;
}

// ================= 普通文件（非图片） =================
// 与图片的区别：文件按原始字节落盘（保留扩展名，供用户下载/服务端按类型
// 读取），元信息登记在 files.json 索引里；图片依赖魔数推导扩展名、没有索引。

const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fileMonthFolder(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/** 扩展名白名单化：只保留 1–8 位字母数字，其余一律按 bin 存。 */
function fileExt(name) {
  const ext = path.extname(typeof name === 'string' ? name : '').slice(1).toLowerCase();
  return EXT_RE.test(ext) ? ext : 'bin';
}

/** MIME 只做展示与下载头，客户端声明非法时退回 octet-stream。 */
function normalizeFileMime(mime) {
  // 去掉 charset 等参数：只保留 type/subtype。
  const value =
    typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  return MIME_RE.test(value) ? value : 'application/octet-stream';
}

function loadFileIndex() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE_INDEX_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.files)) {
      return {
        version: FILE_INDEX_VERSION,
        files: parsed.files.filter(
          item => item && typeof item.id === 'string' && typeof item.file === 'string'
        ),
      };
    }
  } catch (_) {
    /* 不存在或损坏：按空索引处理；文件本身仍在磁盘，可人工恢复 */
  }
  return { version: FILE_INDEX_VERSION, files: [] };
}

function saveFileIndex(store) {
  writeBufferDurable(
    FILE_INDEX_FILE,
    Buffer.from(JSON.stringify(store, null, 2), 'utf8')
  );
}

/** 索引项 → 对外元信息（不含内部相对路径） */
function publicFileMeta(meta) {
  return {
    id: meta.id,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    createdAt: meta.createdAt,
    ...(meta.textPreview ? { textPreview: meta.textPreview } : {}),
    ...(meta.textTruncated ? { textTruncated: true } : {}),
  };
}

function findFileEntry(id) {
  if (typeof id !== 'string' || !FILE_ID_RE.test(id)) return null;
  return loadFileIndex().files.find(item => item.id === id) || null;
}

/**
 * 读取文本预览：只对白名单扩展名、且不超过 512KB 的文件生效。
 * 含 NUL 字节视为二进制（扩展名说谎），直接放弃预览。
 */
function readTextPreview(filePath, size, ext) {
  if (!TEXT_EXTS.has(ext) || size > TEXT_PREVIEW_MAX_BYTES) return null;

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }

  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\u0000')) return null;

  const trimmed = text.trim();
  if (!trimmed) return null;

  return trimmed.length > TEXT_PREVIEW_CHARS
    ? { textPreview: trimmed.slice(0, TEXT_PREVIEW_CHARS), textTruncated: true }
    : { textPreview: trimmed };
}

/**
 * 保存一个普通文件。
 *
 * @param {object} input
 * @param {string} input.dataUrl  data:<mime>;base64,....
 * @param {string} [input.name]   原始文件名（仅展示 + 推导扩展名）
 * @returns {{id, name, mime, size, createdAt, textPreview?, textTruncated?}}
 */
function saveFile({ dataUrl, name }) {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    throw new UploadError(400, '缺少文件数据');
  }

  const matched = FILE_DATA_URL_RE.exec(dataUrl.trim());
  if (!matched) {
    throw new UploadError(400, '文件格式不支持：只接受 base64 dataURL');
  }

  let buf;
  try {
    buf = Buffer.from(matched[2].replace(/\s+/g, ''), 'base64');
  } catch (_) {
    throw new UploadError(400, '文件 base64 解码失败');
  }

  if (!buf.length) {
    throw new UploadError(400, '文件内容为空');
  }
  if (buf.length > MAX_FILE_BYTES) {
    throw new UploadError(
      413,
      `文件超过大小上限（${Math.floor(MAX_FILE_BYTES / 1024 / 1024)}MB）`
    );
  }

  const id = crypto.randomUUID();
  const ext = fileExt(name);
  // 相对路径只由服务端生成：目录按年月，文件名是 UUID + 白名单扩展名。
  const relFile = `${fileMonthFolder()}/${id}.${ext}`;
  const filePath = path.join(FILE_ROOT, relFile);
  writeBufferDurable(filePath, buf);

  const displayName =
    typeof name === 'string' && name.trim()
      ? path.basename(name.trim()).slice(0, 120)
      : `${id}.${ext}`;

  const meta = {
    id,
    name: displayName,
    mime: normalizeFileMime(matched[1]),
    size: buf.length,
    file: relFile,
    createdAt: new Date().toISOString(),
    ...(readTextPreview(filePath, buf.length, ext) || {}),
  };

  const store = loadFileIndex();
  store.files.push(meta);
  if (store.files.length > MAX_FILE_INDEX) {
    store.files = store.files.slice(-MAX_FILE_INDEX);
  }
  saveFileIndex(store);

  return publicFileMeta(meta);
}

function getFileMeta(id) {
  const entry = findFileEntry(id);
  if (!entry) return null;

  const filePath = path.join(FILE_ROOT, entry.file);
  try {
    if (!fs.statSync(filePath).isFile()) return null;
  } catch (_) {
    return null;
  }

  return publicFileMeta(entry);
}

function readFileBuffer(id) {
  const entry = findFileEntry(id);
  if (!entry) return null;
  try {
    return fs.readFileSync(path.join(FILE_ROOT, entry.file));
  } catch (_) {
    return null;
  }
}

/**
 * 删除普通文件：移除磁盘文件与 files.json 条目。
 * 文档记录/派生文本/检索索引由 doc-library 在调用方联动清理。
 */
function deleteFile(id) {
  const entry = findFileEntry(id);
  if (!entry) return false;
  try {
    fs.rmSync(path.join(FILE_ROOT, entry.file), { force: true });
  } catch (_) {
    /* 文件可能已不存在，继续清理索引 */
  }
  const store = loadFileIndex();
  const before = store.files.length;
  store.files = store.files.filter(item => item.id !== id);
  if (store.files.length !== before) saveFileIndex(store);
  return true;
}

module.exports = {
  UploadError,
  MAX_IMAGE_BYTES,
  MAX_FILE_BYTES,
  KIND_IMAGE,
  KIND_STICKER,
  saveImage,
  getImageMeta,
  readImageBuffer,
  readImageDataUrl,
  listStickers,
  deleteImage,
  saveFile,
  getFileMeta,
  readFileBuffer,
  deleteFile,
};
