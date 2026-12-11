/* global module, require, process, Buffer */
'use strict';

/**
 * 通话实时识别桥接（call-stream.js）。
 *
 * 前端用 expo-audio 的 AudioStream 采集 16kHz / 16bit / 单声道 PCM，
 * 通过 WebSocket 持续上行；本模块把音频原样转发给 DashScope 实时识别，
 * 再把增量文本与句末结果推回前端。
 *
 * 为什么不复用 /call/asr：那条路是 HTTP multipart 整段上传，必须等用户
 * 说完才能识别。实时通话要求边说边出字，并把「说完了」交给服务端的
 * sentence_end 判定，前端不需要再放一个「说完了」按钮。
 *
 * 边界：
 * - 鉴权与 HTTP 路由同规则（Authorization: Bearer），另兼容 ?token= 便于调试；
 * - 单连接最长 maxSessionMs，超时主动收尾，防止麦克风常开导致连接泄漏；
 * - 上游 key 只从 voice-config 读取，不下发给客户端；
 * - 客户端断开立即关闭上游，不留孤儿连接。
 *
 * 协议（客户端 → 服务端）：
 *   文本 {"type":"start","sessionId":"..."}  开始一条识别流
 *   二进制                                      PCM 帧（16k/16bit/mono）
 *   文本 {"type":"finish"}                      结束并取最终文本
 *   文本 {"type":"cancel"}                      放弃本次识别
 *
 * 协议（服务端 → 客户端）：
 *   {"type":"ready"}                            上游已就绪，可以发音频
 *   {"type":"partial","text","sentenceId"}      当前句的增量文本
 *   {"type":"sentence","text","sentenceId","beginTime","endTime"} 一句定稿
 *   {"type":"done","text","sentences":[...]}    整段结束
 *   {"type":"error","code","message"}           失败
 */

const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const voiceConfig = require('./voice-config');

const STREAM_PATH = '/call/stream';
const DASHSCOPE_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const MODEL = 'paraformer-realtime-v2';
const SAMPLE_RATE = 16000;
// 单条识别流最长 5 分钟：到点主动收尾，避免常开麦克风拖出长连接。
const MAX_SESSION_MS = 5 * 60 * 1000;
const UPSTREAM_OPEN_TIMEOUT_MS = 10 * 1000;
const FINISH_TIMEOUT_MS = 5 * 1000;
// 单个 PCM 帧上限：正常 100ms 帧约 3.2KB，64KB 足够且能挡住异常客户端。
const MAX_FRAME_BYTES = 64 * 1024;

function matchesToken(actual, expected) {
  const a = String(actual || '');
  const b = String(expected || '');
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (_) {
    return false;
  }
}

function defaultConnectUpstream({ apiKey, url }) {
  return new WebSocket(url, {
    headers: { Authorization: `bearer ${apiKey}` },
  });
}

/**
 * 在已有 HTTP server 上挂 /call/stream 的 WebSocket 升级处理。
 *
 * @param {{server: import('http').Server, connectUpstream?: Function,
 *   logger?: Console, model?: string, sampleRate?: number,
 *   maxSessionMs?: number, openTimeoutMs?: number, finishTimeoutMs?: number,
 *   dashscopeUrl?: string}} options
 * @returns {{close: () => void}}
 */
function createCallStream(options = {}) {
  const {
    server,
    connectUpstream = defaultConnectUpstream,
    logger = console,
    model = MODEL,
    sampleRate = SAMPLE_RATE,
    maxSessionMs = MAX_SESSION_MS,
    openTimeoutMs = UPSTREAM_OPEN_TIMEOUT_MS,
    finishTimeoutMs = FINISH_TIMEOUT_MS,
    dashscopeUrl = DASHSCOPE_URL,
  } = options;

  const wss = new WebSocketServer({ noServer: true });

  function onUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (_) {
      socket.destroy();
      return;
    }
    if (url.pathname !== STREAM_PATH) {
      // 本服务只有这一条 WebSocket 路由，其余升级请求直接拒绝，不留悬挂 socket。
      socket.destroy();
      return;
    }

    const expected = process.env.BLUEBIRD_API_TOKEN;
    const auth = req.headers.authorization || '';
    const headerToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const token = headerToken || url.searchParams.get('token') || '';
    if (!expected || !matchesToken(token, expected)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req);
    });
  }

  wss.on('connection', client => {
    handleConnection(client);
  });

  function send(client, payload) {
    if (client.readyState !== WebSocket.OPEN) return;
    try {
      client.send(JSON.stringify(payload));
    } catch (_) {
      /* 客户端已断：无需再报错 */
    }
  }

  function handleConnection(client) {
    let upstream = null;
    let taskId = null;
    let upstreamReady = false;
    let closing = false;
    let sessionTimer = null;
    let openTimer = null;
    let finishTimer = null;

    const sentences = [];

    const clearTimers = () => {
      if (sessionTimer) clearTimeout(sessionTimer);
      if (openTimer) clearTimeout(openTimer);
      if (finishTimer) clearTimeout(finishTimer);
      sessionTimer = null;
      openTimer = null;
      finishTimer = null;
    };

    const closeUpstream = () => {
      if (!upstream) return;
      const target = upstream;
      upstream = null;
      try {
        target.removeAllListeners();
        // ws 在 CONNECTING 阶段被 close() 时，会在下一个 tick 异步 emit('error')
        //（"WebSocket was closed before the connection was established"）。
        // 上面刚移除全部监听，这个 error 就没有接收者，会升级成未捕获异常把
        // 整个进程打挂；因此关闭前必须补一个吞掉错误的监听。
        target.on('error', () => {});
        target.close();
      } catch (_) {
        /* 已关闭 */
      }
    };

    const fail = (code, message) => {
      if (closing) return;
      closing = true;
      clearTimers();
      send(client, { type: 'error', code, message });
      closeUpstream();
      try {
        client.close();
      } catch (_) {
        /* 已关闭 */
      }
    };

    const finishSession = () => {
      if (closing) return;
      closing = true;
      clearTimers();
      const text = sentences.map(item => item.text).join('');
      send(client, { type: 'done', text, sentences });
      closeUpstream();
      try {
        client.close();
      } catch (_) {
        /* 已关闭 */
      }
    };

    const startSession = () => {
      if (upstream || closing) return;

      let config;
      try {
        config = voiceConfig.getConfig();
      } catch (error) {
        fail('voice_config_invalid', error && error.message ? error.message : '语音配置不可读');
        return;
      }
      if (!config || !config.apiKey) {
        fail('voice_key_missing', '未配置千问语音 API Key');
        return;
      }

      taskId = `call-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

      let socket;
      try {
        socket = connectUpstream({ apiKey: config.apiKey, url: dashscopeUrl });
      } catch (error) {
        fail('call_stream_connect_failed', error && error.message ? error.message : '连接识别服务失败');
        return;
      }
      upstream = socket;

      sessionTimer = setTimeout(() => {
        // 到点不报错：把已经定稿的句子交回前端，由前端决定是否继续。
        finishSession();
      }, maxSessionMs);

      openTimer = setTimeout(() => {
        fail('call_stream_timeout', '识别服务连接超时');
      }, openTimeoutMs);

      socket.on('open', () => {
        if (closing) return;
        socket.send(
          JSON.stringify({
            header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
            payload: {
              task_group: 'audio',
              task: 'asr',
              function: 'recognition',
              model,
              parameters: { format: 'pcm', sample_rate: sampleRate },
              input: {},
            },
          })
        );
      });

      socket.on('message', (data, isBinary) => {
        if (isBinary) return;
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch (_) {
          return;
        }
        const event = message.header && message.header.event;

        if (event === 'task-started') {
          upstreamReady = true;
          if (openTimer) clearTimeout(openTimer);
          openTimer = null;
          send(client, { type: 'ready', model, sampleRate });
          return;
        }

        if (event === 'result-generated') {
          const sentence = message.payload && message.payload.output
            ? message.payload.output.sentence
            : null;
          if (!sentence || typeof sentence.text !== 'string') return;

          if (sentence.sentence_end === true) {
            const finalized = {
              text: sentence.text,
              sentenceId: sentence.sentence_id ?? null,
              beginTime: sentence.begin_time ?? null,
              endTime: sentence.end_time ?? null,
            };
            sentences.push(finalized);
            send(client, { type: 'sentence', ...finalized });
          } else if (sentence.text) {
            send(client, {
              type: 'partial',
              text: sentence.text,
              sentenceId: sentence.sentence_id ?? null,
            });
          }
          return;
        }

        if (event === 'task-finished') {
          finishSession();
          return;
        }

        if (event === 'task-failed') {
          const detail =
            (message.header && message.header.error_message) ||
            (message.payload && message.payload.output && message.payload.output.message) ||
            '识别服务返回失败';
          fail('call_stream_failed', String(detail).slice(0, 200));
        }
      });

      socket.on('error', error => {
        fail('call_stream_error', error && error.message ? error.message : '识别服务连接异常');
      });

      socket.on('close', () => {
        // 上游先关而客户端还在：把已定稿内容交回去，不要静默挂断。
        if (!closing) finishSession();
      });
    };

    const finishTask = () => {
      if (closing || !upstream || !upstreamReady) {
        // 还没 ready 就结束：直接按已有内容收尾，避免前端一直等。
        finishSession();
        return;
      }
      try {
        upstream.send(
          JSON.stringify({
            header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
            payload: { input: {} },
          })
        );
      } catch (_) {
        finishSession();
        return;
      }
      finishTimer = setTimeout(finishSession, finishTimeoutMs);
    };

    client.on('message', (data, isBinary) => {
      if (closing) return;

      if (isBinary) {
        if (!upstream || !upstreamReady) return;
        if (data.length > MAX_FRAME_BYTES) {
          fail('call_stream_frame_too_large', '音频帧超过上限');
          return;
        }
        try {
          upstream.send(data);
        } catch (error) {
          fail('call_stream_send_failed', error && error.message ? error.message : '音频上行失败');
        }
        return;
      }

      let message;
      try {
        message = JSON.parse(data.toString());
      } catch (_) {
        return;
      }

      if (message && message.type === 'start') {
        startSession();
      } else if (message && message.type === 'finish') {
        finishTask();
      } else if (message && message.type === 'cancel') {
        closing = true;
        clearTimers();
        closeUpstream();
        try {
          client.close();
        } catch (_) {
          /* 已关闭 */
        }
      }
    });

    client.on('close', () => {
      closing = true;
      clearTimers();
      closeUpstream();
    });

    client.on('error', () => {
      closing = true;
      clearTimers();
      closeUpstream();
    });
  }

  server.on('upgrade', onUpgrade);

  return {
    close() {
      server.removeListener('upgrade', onUpgrade);
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch (_) {
          /* 已关闭 */
        }
      }
      wss.close();
    },
  };
}

module.exports = {
  STREAM_PATH,
  MODEL,
  SAMPLE_RATE,
  MAX_SESSION_MS,
  createCallStream,
  matchesToken,
};
