'use strict';

/**
 * 极简 multipart/form-data 解析：只服务 /call/asr 的单文件上传。
 *
 * 为什么不引依赖：项目禁止新增 npm 依赖；这里只需要「一个 audio 字段 + 文件字节」，
 * 用 boundary 切分比引入 axios/multer 更可控，也更容易写确定性测试。
 * 限制：只支持单文件、不支持嵌套、不支持 RFC 5987 文件名编码（文件名不参与业务）。
 */

const DEFAULT_LIMIT = 12 * 1024 * 1024;

function multipartError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function boundaryOf(contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  const boundary = match ? (match[1] || match[2] || '').trim() : '';
  return boundary || null;
}

function parseHeaders(raw) {
  const headers = {};
  for (const line of raw.split('\r\n')) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

function parseDisposition(value) {
  const out = { name: '', filename: '' };
  for (const part of String(value || '').split(';')) {
    const [rawKey, rawVal] = part.split('=');
    if (!rawVal) continue;
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim().replace(/^"|"$/g, '');
    if (key === 'name') out.name = val;
    if (key === 'filename') out.filename = val;
  }
  return out;
}

/** 从完整 multipart body 中取出指定字段的文件。 */
function parseMultipart(buffer, boundary, { field = 'audio' } = {}) {
  const delimiter = Buffer.from(`--${boundary}`);
  let cursor = buffer.indexOf(delimiter);
  if (cursor < 0) {
    throw multipartError('voice_asr_audio_invalid', 'multipart 缺少 boundary 分隔符', 400);
  }

  while (cursor >= 0) {
    let start = cursor + delimiter.length;
    if (buffer.slice(start, start + 2).toString('latin1') === '--') break;
    if (buffer.slice(start, start + 2).toString('latin1') === '\r\n') start += 2;

    const next = buffer.indexOf(delimiter, start);
    if (next < 0) break;

    let segment = buffer.slice(start, next);
    if (segment.slice(-2).toString('latin1') === '\r\n') {
      segment = segment.slice(0, -2);
    }

    const headerEnd = segment.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = parseHeaders(segment.slice(0, headerEnd).toString('latin1'));
      if (headers['content-disposition']) {
        const disposition = parseDisposition(headers['content-disposition']);
        if (disposition.name === field) {
          return {
            buffer: segment.slice(headerEnd + 4),
            mime: headers['content-type'] || 'application/octet-stream',
            filename: disposition.filename || null,
          };
        }
      }
    }

    cursor = next;
  }

  throw multipartError('voice_asr_audio_invalid', `multipart 中缺少 ${field} 文件`, 400);
}

/** 读取请求体并解析出 audio 文件；超过上限立即 413。 */
function readAudioMultipart(req, { field = 'audio', limitBytes = DEFAULT_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'] || '';
    if (!/^multipart\/form-data/i.test(contentType)) {
      reject(multipartError('voice_asr_audio_invalid', '请使用 multipart/form-data 上传音频', 415));
      return;
    }
    const boundary = boundaryOf(contentType);
    if (!boundary) {
      reject(multipartError('voice_asr_audio_invalid', 'multipart 缺少 boundary', 400));
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        finish(multipartError('voice_asr_too_large', '音频超过大小上限', 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      try {
        finish(null, parseMultipart(Buffer.concat(chunks), boundary, { field }));
      } catch (error) {
        finish(error);
      }
    });

    req.on('error', error => {
      finish(multipartError('voice_asr_audio_invalid', error.message || '音频上传失败', 400));
    });
    req.on('aborted', () => {
      finish(multipartError('voice_asr_audio_invalid', '音频上传已中断', 400));
    });
  });
}

module.exports = {
  DEFAULT_LIMIT,
  boundaryOf,
  parseHeaders,
  parseDisposition,
  parseMultipart,
  readAudioMultipart,
};
