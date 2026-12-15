/* global module, Buffer */
/**
 * 阶段 6C1：确定性 ZIP 写入器（仅 store / deflate，无 ZIP64）。
 *
 * 为什么不用通用压缩库：
 *   - 工作簿只有固定十几个 XML 部件，容器结构完全可控；
 *   - 固定 DOS 时间戳（1980-01-01 00:00:00）与条目顺序，同一规格产出相同字节，
 *     指纹与回归比对不依赖生成时刻；
 *   - 解压/读取由独立实现（docx/zip.js 与 xlsx 读取库）复核，生成器不验证自己。
 */
const zlib = require('zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const VERSION = 20;
const FLAG_UTF8 = 0x0800;
// 1980-01-01 00:00:00（DOS 日期：年-1980 左移 9 | 月左移 5 | 日）。
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
// 避免 5 MiB 内单部件/总量意外膨胀到 32 位边界之外。
const MAX_ENTRIES = 128;
const MAX_PART_BYTES = 64 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {Array<{name: string, data: Buffer|string}>} entries
 * @returns {Buffer}
 */
function buildZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('ZIP 至少需要一个条目');
  }
  if (entries.length > MAX_ENTRIES) throw new Error('ZIP 条目数量超限');
  const seen = new Set();
  const prepared = entries.map(entry => {
    const name = String(entry && entry.name);
    if (!name || seen.has(name)) throw new Error('ZIP 条目名缺失或重复');
    if (/[^\x20-\x7e]/.test(name) || name.includes('\\') || name.startsWith('/')) {
      throw new Error('ZIP 条目名必须是相对 ASCII 路径');
    }
    seen.add(name);
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    if (raw.length > MAX_PART_BYTES) throw new Error('ZIP 单个部件过大');
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    return {
      name,
      nameBytes: Buffer.from(name, 'ascii'),
      raw,
      payload: useDeflate ? deflated : raw,
      method: useDeflate ? 8 : 0,
      crc: crc32(raw),
      offset: 0,
    };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const item of prepared) {
    item.offset = localSize;
    localSize += 30 + item.nameBytes.length + item.payload.length;
    centralSize += 46 + item.nameBytes.length;
  }
  const total = localSize + centralSize + 22;
  const out = Buffer.alloc(total);
  let cursor = 0;

  for (const item of prepared) {
    out.writeUInt32LE(SIG_LOCAL, cursor);
    out.writeUInt16LE(VERSION, cursor + 4);
    out.writeUInt16LE(FLAG_UTF8, cursor + 6);
    out.writeUInt16LE(item.method, cursor + 8);
    out.writeUInt16LE(DOS_TIME, cursor + 10);
    out.writeUInt16LE(DOS_DATE, cursor + 12);
    out.writeUInt32LE(item.crc, cursor + 14);
    out.writeUInt32LE(item.payload.length, cursor + 18);
    out.writeUInt32LE(item.raw.length, cursor + 22);
    out.writeUInt16LE(item.nameBytes.length, cursor + 26);
    out.writeUInt16LE(0, cursor + 28);
    cursor += 30;
    item.nameBytes.copy(out, cursor);
    cursor += item.nameBytes.length;
    item.payload.copy(out, cursor);
    cursor += item.payload.length;
  }

  const centralOffset = cursor;
  for (const item of prepared) {
    out.writeUInt32LE(SIG_CENTRAL, cursor);
    out.writeUInt16LE(VERSION, cursor + 4);
    out.writeUInt16LE(VERSION, cursor + 6);
    out.writeUInt16LE(FLAG_UTF8, cursor + 8);
    out.writeUInt16LE(item.method, cursor + 10);
    out.writeUInt16LE(DOS_TIME, cursor + 12);
    out.writeUInt16LE(DOS_DATE, cursor + 14);
    out.writeUInt32LE(item.crc, cursor + 16);
    out.writeUInt32LE(item.payload.length, cursor + 20);
    out.writeUInt32LE(item.raw.length, cursor + 24);
    out.writeUInt16LE(item.nameBytes.length, cursor + 28);
    out.writeUInt16LE(0, cursor + 30);
    out.writeUInt16LE(0, cursor + 32);
    out.writeUInt16LE(0, cursor + 34);
    out.writeUInt16LE(0, cursor + 36);
    out.writeUInt32LE(0, cursor + 38);
    out.writeUInt32LE(item.offset, cursor + 42);
    cursor += 46;
    item.nameBytes.copy(out, cursor);
    cursor += item.nameBytes.length;
  }
  if (cursor !== centralOffset + centralSize) throw new Error('ZIP 中央目录计算不一致');

  out.writeUInt32LE(SIG_EOCD, cursor);
  out.writeUInt16LE(0, cursor + 4);
  out.writeUInt16LE(0, cursor + 6);
  out.writeUInt16LE(prepared.length, cursor + 8);
  out.writeUInt16LE(prepared.length, cursor + 10);
  out.writeUInt32LE(centralSize, cursor + 12);
  out.writeUInt32LE(centralOffset, cursor + 16);
  out.writeUInt16LE(0, cursor + 20);
  return out;
}

module.exports = {
  DOS_TIME,
  DOS_DATE,
  MAX_ENTRIES,
  MAX_PART_BYTES,
  crc32,
  buildZip,
};
