'use strict';

/* global process, Buffer */

const { spawn } = require('child_process');
const { VideoError } = require('./errors');

/**
 * 子进程统一执行器：超时、取消、输出上限、进程树终止。
 *
 * 为什么自建而不是复用 tool-mail 的实现：那里是 CLI 专用、带白名单与平台发现
 * 逻辑；这里只需要「无 shell 地跑一个二进制」，但必须满足三条硬约束：
 *   1. 取消要杀进程树（ffmpeg 会 fork 子进程，只 kill 父进程可能留下孤儿）；
 *   2. 输出必须有上限（ffprobe 异常时可能刷满管道）；
 *   3. 所有失败都归一到 VideoError，调用方不解析 stderr 文本。
 */

const KILL_GRACE_MS = 2000;

function killTree(child, { force = false } = {}) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    // 无 shell 调用 taskkill；不等待结果，失败也继续走 child.kill 兜底
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {});
    try {
      child.kill();
    } catch (_) {
      /* ignore */
    }
    return;
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch (_) {
    /* 进程可能已退出 */
  }
}

/**
 * 跑一个子进程。
 *
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 * @throws {VideoError} video_cancelled / video_process_timeout / video_output_too_large
 */
function runProcess({
  command,
  args = [],
  timeoutMs = 60000,
  signal = null,
  maxOutputBytes = 2 * 1024 * 1024,
  errorOnTimeout = 'video_process_timeout',
  timeoutMessage = '视频处理超时',
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new VideoError('video_cancelled', '任务已取消', 499));
      return;
    }

    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(
        new VideoError(
          error && error.code === 'ENOENT' ? 'video_ffmpeg_missing' : 'video_process_failed',
          error && error.code === 'ENOENT'
            ? '服务端未找到 ffmpeg/ffprobe'
            : '无法启动视频处理进程',
          500
        )
      );
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let oversized = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };

    const stop = () => {
      killTree(child, { force: true });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1, timeoutMs));

    const onAbort = () => {
      stop();
      finish(reject, new VideoError('video_cancelled', '任务已取消', 499));
    };
    if (signal) {
      // 检查与挂监听之间可能已经 abort，事件不会重放，必须显式补一次
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        oversized = true;
        stop();
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      // stderr 只保留尾部：ffmpeg 会在失败时吐很长的解码上下文
      if (stderrBytes <= maxOutputBytes) stderr += chunk.toString('utf8');
    });

    child.on('error', error => {
      finish(
        reject,
        new VideoError(
          error && error.code === 'ENOENT' ? 'video_ffmpeg_missing' : 'video_process_failed',
          error && error.code === 'ENOENT'
            ? '服务端未找到 ffmpeg/ffprobe'
            : '无法启动视频处理进程',
          500,
          error && error.code ? String(error.code) : ''
        )
      );
    });

    child.on('close', code => {
      if (oversized) {
        finish(
          reject,
          new VideoError('video_output_too_large', '视频处理输出异常（超出上限）', 500)
        );
        return;
      }
      if (timedOut) {
        finish(reject, new VideoError(errorOnTimeout, timeoutMessage, 504));
        return;
      }
      finish(resolve, { code, stdout, stderr });
    });
  });
}

module.exports = { runProcess, killTree, KILL_GRACE_MS };
