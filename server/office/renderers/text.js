/* global module, Buffer */
/**
 * txt / md 渲染器。
 *
 * 首版 Markdown 与纯文本的字节语义一致（任务书 §6「Markdown 首版按纯文本展示」），
 * 因此只有一份实现、两种格式绑定——不复制第二份代码冒充「两个渲染器」。
 * 阶段 6 若要给 md 加目录/表格规范化，在这里分叉即可，清单里的 rendererVersion
 * 会随之升级。
 *
 * 约定：
 *   - UTF-8，不带 BOM（BOM 是 CSV 给表格软件用的，文本文件不需要）。
 *   - 换行统一为 LF：同一份内容在 Windows 与 Linux 上必须产出同样的字节，
 *     否则 sha256 会随平台漂移，幂等复用和备份校验都会失真。
 *   - 分块写入（64 KiB），每块之间检查取消信号：大文件被取消时不会写完整组。
 */
const { OfficeError } = require('../errors');

const CHUNK_BYTES = 64 * 1024;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

function normalizeText(value) {
  const text = String(value);
  // 去掉可能存在的 BOM，再统一换行；顺序不能反（CRLF→LF 后再去 BOM 也可以，
  // 但先去掉能避免 "\uFEFF" 被当成内容参与换行替换的边界判断）。
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n?/g, '\n');
}

function render(file, sink, signal) {
  const buffer = Buffer.from(normalizeText(file.text), 'utf8');
  for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
    assertLive(signal);
    sink.write(buffer.subarray(offset, offset + CHUNK_BYTES));
  }
  return { bytes: buffer.length };
}

/**
 * 异步渲染（阶段 6A）：同样的单次遍历，但每块之间让出事件循环。
 * 让出的目的不是"更快"，而是让外部取消/超时能在块边界真正生效；
 * 只有同步 render 时，AbortSignal 要等整份文件写完才会被检查。
 */
async function renderAsync(file, sink, ctx = {}) {
  const signal = ctx.signal || null;
  const buffer = Buffer.from(normalizeText(file.text), 'utf8');
  for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
    assertLive(signal);
    sink.write(buffer.subarray(offset, offset + CHUNK_BYTES));
    await new Promise(resolve => setImmediate(resolve));
  }
  return { bytes: buffer.length };
}

/** 格式校验：归一化后的文本文件必须带正文。 */
function validate(file) {
  if (!file || typeof file.text !== 'string' || file.text.length === 0) {
    throw new OfficeError('office_spec_invalid', '文本文件内容不能为空', 400);
  }
  return true;
}

/** 回读校验：文本格式必须是合法 UTF-8，且不能是空文件。 */
function verify(buffer) {
  if (!buffer || buffer.length === 0) {
    throw new OfficeError('office_format_mismatch', '文本文件为空', 409);
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (_) {
    throw new OfficeError('office_format_mismatch', '文本文件不是合法 UTF-8', 409);
  }
  return true;
}

module.exports = {
  CHUNK_BYTES,
  normalizeText,
  render,
  renderAsync,
  validate,
  verify,
};
