/* global module, Buffer */
/**
 * 阶段 6A：测试专用异步二进制渲染器（format = testbin）。
 *
 * 存在的唯一目的：在不引入 Word/Excel/PDF 依赖的前提下，验证
 * 「异步渲染 → 单次遍历 → 字节预算 → 容器校验 → 整组原子发布」这条链路。
 *
 * 容器格式（极小、可独立校验）：
 *   magic(8) = "BB6ATBIN"
 *   payloadLength(4, big-endian)
 *   payload(bytes)  —— 原样保留，包括 0x00
 *
 * 它只在 BLUEBIRD_OFFICE_TEST_FORMATS=1 且非 production 时注册；
 * capabilityFormats() 永远排除 test 格式，因此不会出现在能力声明、
 * 工具参数枚举或任何用户可见的格式选项里。
 */
const { OfficeError } = require('../errors');

const MAGIC = Buffer.from('BB6ATBIN', 'ascii');
const HEADER_BYTES = MAGIC.length + 4;
const CHUNK_BYTES = 64 * 1024;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

function frame(payload) {
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(payload.length, MAGIC.length);
  return Buffer.concat([header, payload]);
}

/** 归一化后的测试文件必须带 Buffer。 */
function validate(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new OfficeError('office_spec_invalid', '测试二进制文件内容不能为空', 400);
  }
  return true;
}

/**
 * 异步渲染：头 + 负载分块写入，每块之间让出事件循环。
 * failAfterBytes 只在测试格式上出现，用来模拟「流写到一半报错」。
 */
async function renderAsync(file, sink, ctx = {}) {
  const signal = ctx.signal || null;
  const payload = file.buffer;
  const header = frame(Buffer.alloc(0));
  header.writeUInt32BE(payload.length, MAGIC.length);
  assertLive(signal);
  sink.write(header);
  let written = 0;
  const failAt = Number.isInteger(file.failAfterBytes) ? file.failAfterBytes : null;
  while (written < payload.length) {
    assertLive(signal);
    if (failAt !== null && written >= failAt) {
      throw new OfficeError('office_render_failed', '渲染流在结束前失败', 500, {
        name: file.name,
        written,
      });
    }
    const end =
      failAt !== null
        ? Math.min(written + CHUNK_BYTES, payload.length, failAt)
        : Math.min(written + CHUNK_BYTES, payload.length);
    sink.write(payload.subarray(written, end));
    written = end;
    if (failAt !== null && written >= failAt) {
      // 写满注入的失败点后立刻报错：模拟「流还没结束就断了」。
      throw new OfficeError('office_render_failed', '渲染流在结束前失败', 500, {
        name: file.name,
        written,
      });
    }
    // 测试专用节流：让「渲染中途取消/超时」在快慢机器上都可复现。
    if (Number.isInteger(file.delayMs) && file.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, file.delayMs));
    } else {
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { bytes: HEADER_BYTES + payload.length };
}

/** 回读校验：magic 与声明长度必须同时成立，未知二进制不做文本回退。 */
function verify(buffer) {
  if (!buffer || buffer.length < HEADER_BYTES) {
    throw new OfficeError('office_format_mismatch', '测试二进制容器过短', 409);
  }
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new OfficeError('office_format_mismatch', '测试二进制容器标识不符', 409);
  }
  const declared = buffer.readUInt32BE(MAGIC.length);
  if (declared !== buffer.length - HEADER_BYTES) {
    throw new OfficeError('office_format_mismatch', '测试二进制容器长度不符', 409, {
      declared,
      actual: buffer.length - HEADER_BYTES,
    });
  }
  return true;
}

module.exports = {
  MAGIC,
  HEADER_BYTES,
  CHUNK_BYTES,
  frame,
  validate,
  renderAsync,
  verify,
};
