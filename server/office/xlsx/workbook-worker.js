/* global module, process, Buffer */
/**
 * 阶段 6C2：XLSX 受限解析 Worker。
 *
 * 只接收已由交付路由校验归属/哈希的字节副本；在 Worker 内复用 container 的
 * 完整校验与 ST_Xstring 解码，提取预览/分页所需的紧凑结构。不读盘、不写文件、
 * 不返回原始 XML/ZIP 字节。
 *
 * 测试同步点（仅 BLUEBIRD_OFFICE_WORKER_TEST_HOOKS=1 时生效）：
 *   test.delayMs       解析前等待，用于超时/取消
 *   test.crash='exit'  直接退出进程
 *   test.readyBarrier  SharedArrayBuffer（>=4 字节）：进入任务后写 1 唤醒
 */
const { parentPort } = require('worker_threads');
const { extractWorkbook } = require('./container');

const TEST_HOOKS = String(process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS || '').trim() === '1';

function signalReady(test) {
  if (!test || !(test.readyBarrier instanceof SharedArrayBuffer) || test.readyBarrier.byteLength < 4) {
    return;
  }
  const view = new Int32Array(test.readyBarrier);
  Atomics.store(view, 0, 1);
  Atomics.notify(view, 0);
}

async function runJob(job) {
  const test = TEST_HOOKS && job && job.test && typeof job.test === 'object' ? job.test : null;
  if (test && test.crash === 'exit') process.exit(7);
  signalReady(test);
  if (test && Number.isInteger(test.delayMs) && test.delayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, Math.min(test.delayMs, 10000)));
  }
  const input = job && job.buffer;
  if (!input || typeof input.byteLength !== 'number') {
    throw new Error('缺少工作簿字节');
  }
  return extractWorkbook(Buffer.from(input));
}

parentPort.on('message', async job => {
  try {
    const workbook = await runJob(job || {});
    parentPort.postMessage({ ok: true, workbook });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      code: (error && error.code) || 'office_render_failed',
      message: (error && error.message) || '工作簿解析失败',
      status: Number.isInteger(error && error.status) ? error.status : 500,
      details: (error && error.details) || null,
    });
  }
});
