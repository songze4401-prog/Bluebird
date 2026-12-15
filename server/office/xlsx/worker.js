/* global module, process */
/**
 * 阶段 6C1：XLSX 渲染 Worker 入口。
 *
 * 只接收 WorkbookSpec（先规范化再生成），返回字节或明确错误；
 * 不读磁盘、不写文件、不接触任务/会话——发布权始终在父线程。
 *
 * 测试同步点（仅 BLUEBIRD_OFFICE_WORKER_TEST_HOOKS=1 时生效）：
 *   test.delayMs        生成前等待，用于取消/超时
 *   test.crash='exit'   直接退出进程，用于 Worker 异常退出
 *   test.readyBarrier   SharedArrayBuffer（>=4 字节）：进入任务后写入 1 并唤醒，
 *                       父线程据此在确定时机触发取消/超时，不依赖机器速度
 */
const { parentPort } = require('worker_threads');
const { renderXlsxBuffer } = require('./render');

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
  if (test && test.crash === 'exit') {
    process.exit(7);
  }
  signalReady(test);
  if (test && Number.isInteger(test.delayMs) && test.delayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, Math.min(test.delayMs, 10000)));
  }
  return renderXlsxBuffer({ workbook: job.workbook });
}

parentPort.on('message', async job => {
  try {
    const buffer = await runJob(job || {});
    // 转移独立 ArrayBuffer：Buffer 可能来自共享池，直接转移会带走无关内存。
    const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    parentPort.postMessage({ ok: true, bytes: copy }, [copy]);
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      code: (error && error.code) || 'office_render_failed',
      message: (error && error.message) || '工作簿渲染失败',
      status: Number.isInteger(error && error.status) ? error.status : 500,
      details: (error && error.details) || null,
    });
  }
});
