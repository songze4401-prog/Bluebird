/* global module, process */
/**
 * 阶段 6B：DOCX 渲染 Worker 入口。
 *
 * 只接收已校验的 DocumentSpec 与模板名，返回字节或明确错误；
 * 不读磁盘、不写文件、不接触任务/会话——发布权始终在父线程。
 *
 * 测试同步点（仅 BLUEBIRD_OFFICE_WORKER_TEST_HOOKS=1 时生效）：
 *   test.delayMs  渲染前等待，用于取消/超时
 *   test.crash='exit' 直接退出进程，用于 Worker 异常退出
 */
const { parentPort } = require('worker_threads');
const { renderDocxBuffer } = require('./render');

const TEST_HOOKS = String(process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS || '').trim() === '1';

async function runJob(job) {
  const test = TEST_HOOKS && job && job.test && typeof job.test === 'object' ? job.test : null;
  if (test && test.crash === 'exit') {
    process.exit(7);
  }
  if (test && Number.isInteger(test.delayMs) && test.delayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, Math.min(test.delayMs, 10000)));
  }
  return renderDocxBuffer({ document: job.document, template: job.template });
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
      message: (error && error.message) || '文档渲染失败',
      details: (error && error.details) || null,
    });
  }
});
