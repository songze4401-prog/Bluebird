'use strict';

/**
 * 视频任务的统一错误类型。
 *
 * 与其他模块的约定一致：错误必须带确定性 code 与 HTTP status，路由层只做
 * 「VideoError → JSON」的映射，不靠 message 文本推断原因。code 前缀统一
 * `video_`，便于监控与前端分支。
 */
class VideoError extends Error {
  constructor(code, message, status = 500, detail = null) {
    super(message);
    this.name = 'VideoError';
    this.code = code;
    this.status = status;
    this.detail = detail || '';
  }
}

/** 对外响应：只暴露 code / message，detail 仅用于日志。 */
function toPublicError(error) {
  if (error instanceof VideoError) {
    return {
      status: error.status,
      body: { error: error.message, code: error.code },
    };
  }
  return {
    status: 500,
    body: { error: '视频任务处理失败', code: 'video_internal_error' },
  };
}

module.exports = { VideoError, toPublicError };
