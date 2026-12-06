'use strict';

/* global Buffer */

const fs = require('fs');
const { VideoError } = require('./errors');

/**
 * 上传视频的类型判定。
 *
 * 只信文件头，不信 Content-Type：客户端声明只能初筛，真实容器由魔数决定。
 * 白名单收得很窄——只接受 ffmpeg 稳定可解的常见容器（mp4/mov/m4v、
 * matroska/webm、avi、flv、mpeg-ts）。这不是通用格式识别库，故意不做
 * 猜测式兜底：判不出来就 415，而不是让未知字节进 ffmpeg 解码器。
 */

const HEAD_BYTES = 4096;

// ftyp 的 major brand → 容器。只收视频品牌；M4A 等纯音频品牌故意排除。
const MP4_BRANDS = Object.freeze({
  isom: 'mp4',
  iso2: 'mp4',
  iso4: 'mp4',
  iso5: 'mp4',
  iso6: 'mp4',
  mp41: 'mp4',
  mp42: 'mp4',
  avc1: 'mp4',
  dash: 'mp4',
  msdh: 'mp4',
  msnv: 'mp4',
  '3gp4': 'mp4',
  '3gp5': 'mp4',
  qt: 'mov',
  m4v: 'mov',
});

const MIME_BY_CONTAINER = Object.freeze({
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  ts: 'video/mp2t',
});

const EXT_BY_CONTAINER = Object.freeze({
  mp4: 'mp4',
  mov: 'mov',
  mkv: 'mkv',
  webm: 'webm',
  avi: 'avi',
  flv: 'flv',
  ts: 'ts',
});

/** 从文件头识别容器。返回 {container, mime, ext} 或 null。 */
function detectContainer(head) {
  const buf = Buffer.isBuffer(head) ? head : Buffer.alloc(0);
  if (buf.length < 16) return null;

  // ISO BMFF：字节 4..8 是 'ftyp'，8..12 是 major brand
  if (buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    const key = brand === 'qt  ' ? 'qt' : brand.replace(/\s+$/, '').toLowerCase();
    const container = MP4_BRANDS[key];
    if (!container) return null;
    return {
      container,
      mime: MIME_BY_CONTAINER[container],
      ext: EXT_BY_CONTAINER[container],
    };
  }

  // Matroska / WebM：EBML 头 1A 45 DF A3，DocType 在头部明文出现
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head64 = buf.toString('latin1', 0, Math.min(buf.length, 64));
    const container = head64.includes('webm') ? 'webm' : 'mkv';
    return {
      container,
      mime: MIME_BY_CONTAINER[container],
      ext: EXT_BY_CONTAINER[container],
    };
  }

  // AVI：RIFF....AVI␠
  if (
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'AVI '
  ) {
    return { container: 'avi', mime: MIME_BY_CONTAINER.avi, ext: EXT_BY_CONTAINER.avi };
  }

  // FLV：'FLV' + version 1
  if (buf.toString('latin1', 0, 3) === 'FLV' && buf[3] === 0x01) {
    return { container: 'flv', mime: MIME_BY_CONTAINER.flv, ext: EXT_BY_CONTAINER.flv };
  }

  // MPEG-TS：0x47 同步字节按 188 字节重复三次，避免单字节误判
  if (
    buf.length >= 377 &&
    buf[0] === 0x47 &&
    buf[188] === 0x47 &&
    buf[376] === 0x47
  ) {
    return { container: 'ts', mime: MIME_BY_CONTAINER.ts, ext: EXT_BY_CONTAINER.ts };
  }

  return null;
}

/** 读取文件头（最多 HEAD_BYTES）。文件不存在时抛 ENOENT，由调用方处理。 */
function readHead(filePath, bytes = HEAD_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 校验上传文件：大小 → 非空 → 容器白名单。
 *
 * 只读文件头，不把 300MB 读进内存。返回 {bytes, container, mime, ext}。
 */
function validateVideoFile(filePath, { maxUploadBytes } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new VideoError('video_upload_missing', '上传文件不存在', 400);
    }
    throw error;
  }

  if (!stat.isFile()) {
    throw new VideoError('video_upload_invalid', '上传内容不是文件', 400);
  }
  if (stat.size === 0) {
    throw new VideoError('video_upload_empty', '上传内容为空', 400);
  }
  if (Number.isFinite(maxUploadBytes) && stat.size > maxUploadBytes) {
    throw new VideoError(
      'video_too_large',
      `视频超过大小上限（${Math.floor(maxUploadBytes / 1024 / 1024)}MB）`,
      413
    );
  }

  const detected = detectContainer(readHead(filePath));
  if (!detected) {
    throw new VideoError(
      'video_unsupported_container',
      '文件内容不是受支持的视频容器（支持 mp4/mov/mkv/webm/avi/flv/ts）',
      415
    );
  }

  return { bytes: stat.size, ...detected };
}

module.exports = {
  HEAD_BYTES,
  MIME_BY_CONTAINER,
  EXT_BY_CONTAINER,
  detectContainer,
  readHead,
  validateVideoFile,
};
