/* global module, Buffer */
/**
 * 阶段 6B：极简 ZIP 读取器（只读，内存内）。
 *
 * 为什么自己写：
 *   - DOCX 的容器校验必须独立于生成库，不能"用生成器自己验证自己"；
 *   - 只读中央目录 + local header，够用且没有额外依赖；
 *   - 只支持 store / deflate 两种方法（DOCX 实际只会用这两种），
 *     不支持 ZIP64（5 MiB 上限内不可能出现）。
 *
 * 安全：拒绝绝对路径与 `..` 条目；限制条目数与解压总量，避免压缩炸弹。
 */
const zlib = require('zlib');
const { OfficeError } = require('../errors');

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const DEFAULTS = Object.freeze({
  maxEntries: 512,
  maxTotalBytes: 32 * 1024 * 1024,
});

function bad(message, details = null) {
  return new OfficeError('office_format_mismatch', message, 409, details);
}

function findEocd(buffer) {
  const min = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === SIG_EOCD) return offset;
  }
  return -1;
}

function safeName(name) {
  if (!name || name.includes('\u0000')) return false;
  if (name.startsWith('/') || name.startsWith('\\')) return false;
  if (name.split(/[\\/]/).some(part => part === '..')) return false;
  return true;
}

/**
 * 读取 ZIP 内所有条目。返回 Map<name, Buffer>。
 * 任何结构异常都抛 office_format_mismatch（调用方按"容器不符"处理）。
 */
function unzip(buffer, { maxEntries = DEFAULTS.maxEntries, maxTotalBytes = DEFAULTS.maxTotalBytes } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw bad('ZIP 文件过短');
  const eocd = findEocd(buffer);
  if (eocd < 0) throw bad('找不到 ZIP 中央目录');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw bad('不支持 ZIP64 容器');
  if (count > maxEntries) throw bad('ZIP 条目过多', { count });
  if (cdOffset + cdSize > buffer.length) throw bad('ZIP 中央目录越界');

  const entries = new Map();
  let total = 0;
  let pointer = cdOffset;
  for (let index = 0; index < count; index += 1) {
    if (pointer + 46 > buffer.length) throw bad('ZIP 中央目录条目截断');
    if (buffer.readUInt32LE(pointer) !== SIG_CENTRAL) throw bad('ZIP 中央目录签名不符');
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const uncompressedSize = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const nameStart = pointer + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw bad('ZIP 条目名截断');
    const name = buffer.toString('utf8', nameStart, nameEnd);
    pointer = nameEnd + extraLength + commentLength;
    if (!safeName(name)) throw bad('ZIP 条目名不合法', { name });
    if (entries.has(name)) throw bad('ZIP 条目重复', { name });
    if (localOffset + 30 > buffer.length) throw bad('ZIP 本地头越界', { name });
    if (buffer.readUInt32LE(localOffset) !== SIG_LOCAL) throw bad('ZIP 本地头签名不符', { name });
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) throw bad('ZIP 条目数据越界', { name });
    const raw = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(uncompressedSize, 1) });
      } catch (_) {
        throw bad('ZIP 条目解压失败', { name });
      }
    } else {
      throw bad('不支持的 ZIP 压缩方法', { name, method });
    }
    if (uncompressedSize && data.length !== uncompressedSize) {
      throw bad('ZIP 条目长度不符', { name, expected: uncompressedSize, actual: data.length });
    }
    total += data.length;
    if (total > maxTotalBytes) throw bad('ZIP 解压总量超限', { bytes: total });
    entries.set(name, data);
  }
  return entries;
}

module.exports = {
  SIG_EOCD,
  SIG_CENTRAL,
  SIG_LOCAL,
  DEFAULTS,
  unzip,
};
