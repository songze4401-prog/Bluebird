const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

// 隔离：data-dir 在模块加载时解析，必须先设环境再 require。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-call-stream-'));
process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_API_TOKEN = 'test-token-call-stream';
fs.writeFileSync(
  path.join(DATA_DIR, 'voice-config.json'),
  JSON.stringify({
    version: 1,
    enabled: true,
    mode: 'all',
    threshold: 80,
    hideText: false,
    provider: 'dashscope',
    region: 'beijing',
    apiKey: 'test-key',
    endpoint: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    languageType: 'Chinese',
    timeoutMs: 15000,
    savedAt: null,
  })
);

const { createCallStream } = require('../server/call-stream');

const TOKEN = 'test-token-call-stream';

function once(emitter, event) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      emitter.removeListener(event, onEvent);
      reject(error);
    };
    const onEvent = (...args) => {
      emitter.removeListener('error', onError);
      resolve(args);
    };
    emitter.once(event, onEvent);
    emitter.once('error', onError);
  });
}

async function startFakeUpstream() {
  const wss = new WebSocketServer({ port: 0 });
  await once(wss, 'listening');

  const state = { sockets: [], audio: [], messages: [] };

  wss.on('connection', socket => {
    state.sockets.push(socket);
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        state.audio.push(data);
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch (_) {
        return;
      }
      state.messages.push(message);
      const action = message.header && message.header.action;
      if (action === 'run-task') {
        socket.send(
          JSON.stringify({
            header: { event: 'task-started', task_id: message.header.task_id },
            payload: {},
          })
        );
      }
      if (action === 'finish-task') {
        socket.send(JSON.stringify({ header: { event: 'task-finished' }, payload: { output: {} } }));
      }
    });
  });

  return {
    wss,
    url: `ws://127.0.0.1:${wss.address().port}`,
    state,
  };
}

async function startServer(upstreamUrl) {
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const stream = createCallStream({
    server,
    connectUpstream: () => new WebSocket(upstreamUrl),
    logger: { warn() {}, error() {} },
  });

  return {
    server,
    stream,
    url: `ws://127.0.0.1:${server.address().port}/call/stream`,
  };
}

async function connect(url, token = TOKEN) {
  const socket = new WebSocket(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  await once(socket, 'open');
  return socket;
}

function nextMessage(socket) {
  return new Promise(resolve => {
    socket.once('message', data => resolve(JSON.parse(data.toString())));
  });
}

test('缺少 token 时拒绝升级', async () => {
  const upstream = await startFakeUpstream();
  const server = await startServer(upstream.url);

  const socket = new WebSocket(server.url);
  await new Promise(resolve => {
    socket.once('error', () => resolve());
    socket.once('open', () => resolve());
  });

  assert.notEqual(socket.readyState, WebSocket.OPEN);
  socket.terminate();

  server.stream.close();
  server.server.close();
  upstream.wss.close();
});

test('start 后转发音频、推送句子并在 finish 时返回整段文本', async () => {
  const upstream = await startFakeUpstream();
  const server = await startServer(upstream.url);
  const client = await connect(server.url);

  const readyPromise = nextMessage(client);
  client.send(JSON.stringify({ type: 'start', sessionId: 's1' }));
  const ready = await readyPromise;
  assert.equal(ready.type, 'ready');
  assert.equal(ready.sampleRate, 16000);

  // 等假上游收到 run-task，确认请求形态。
  await new Promise(resolve => setTimeout(resolve, 50));
  const runTask = upstream.state.messages.find(item => item.header.action === 'run-task');
  assert.ok(runTask);
  assert.equal(runTask.payload.model, 'paraformer-realtime-v2');
  assert.equal(runTask.payload.parameters.sample_rate, 16000);

  // 音频帧原样转发。
  const pcm = Buffer.alloc(3200, 7);
  client.send(pcm);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(upstream.state.audio.length, 1);
  assert.equal(upstream.state.audio[0].length, pcm.length);

  const upstreamSocket = upstream.state.sockets[0];

  // 增量文本。
  const partialPromise = nextMessage(client);
  upstreamSocket.send(
    JSON.stringify({
      header: { event: 'result-generated' },
      payload: {
        output: {
          sentence: { sentence_id: 1, text: '你好', sentence_end: false, sentence_begin: false },
        },
      },
    })
  );
  const partial = await partialPromise;
  assert.equal(partial.type, 'partial');
  assert.equal(partial.text, '你好');

  // 句末。
  const sentencePromise = nextMessage(client);
  upstreamSocket.send(
    JSON.stringify({
      header: { event: 'result-generated' },
      payload: {
        output: {
          sentence: {
            sentence_id: 1,
            text: '你好，我是 Bluebird。',
            sentence_end: true,
            begin_time: 0,
            end_time: 2400,
          },
        },
      },
    })
  );
  const sentence = await sentencePromise;
  assert.equal(sentence.type, 'sentence');
  assert.equal(sentence.text, '你好，我是 Bluebird。');
  assert.equal(sentence.endTime, 2400);

  // finish：假上游收到 finish-task 并回 task-finished，客户端拿到 done。
  const donePromise = nextMessage(client);
  client.send(JSON.stringify({ type: 'finish' }));
  const done = await donePromise;
  assert.equal(done.type, 'done');
  assert.equal(done.text, '你好，我是 Bluebird。');
  assert.equal(done.sentences.length, 1);

  client.terminate();
  server.stream.close();
  server.server.close();
  upstream.wss.close();
});

test('上游 task-failed 时向客户端返回 error', async () => {
  const upstream = await startFakeUpstream();
  const server = await startServer(upstream.url);
  const client = await connect(server.url);

  const readyPromise = nextMessage(client);
  client.send(JSON.stringify({ type: 'start', sessionId: 's2' }));
  await readyPromise;

  await new Promise(resolve => setTimeout(resolve, 50));
  const upstreamSocket = upstream.state.sockets[0];

  const errorPromise = nextMessage(client);
  upstreamSocket.send(
    JSON.stringify({
      header: { event: 'task-failed', error_message: 'invalid audio' },
      payload: {},
    })
  );

  const error = await errorPromise;
  assert.equal(error.type, 'error');
  assert.equal(error.code, 'call_stream_failed');

  client.terminate();
  server.stream.close();
  server.server.close();
  upstream.wss.close();
});

test('上游仍在校验握手时客户端断开：不产生未捕获异常', async () => {
  // 只接受 TCP 连接、不完成 WebSocket 握手，让上游一直停在 CONNECTING。
  const hanging = net.createServer(socket => socket.on('error', () => {}));
  await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve));

  const server = await startServer(`ws://127.0.0.1:${hanging.address().port}`);
  const client = await connect(server.url);
  client.send(JSON.stringify({ type: 'start', sessionId: 's-pending' }));
  await new Promise(resolve => setTimeout(resolve, 50));

  client.terminate();
  // ws 关闭 CONNECTING 连接时错误在下一个 tick 才 emit，必须等待才能复现。
  await new Promise(resolve => setTimeout(resolve, 100));

  // 进程仍存活且服务可用：还能再建立连接。
  const again = await connect(server.url);
  again.terminate();
  await new Promise(resolve => setTimeout(resolve, 50));

  server.stream.close();
  server.server.close();
  hanging.close();
});

test('cancel 后不再转发音频', async () => {
  const upstream = await startFakeUpstream();
  const server = await startServer(upstream.url);
  const client = await connect(server.url);

  const readyPromise = nextMessage(client);
  client.send(JSON.stringify({ type: 'start', sessionId: 's3' }));
  await readyPromise;

  client.send(JSON.stringify({ type: 'cancel' }));
  await new Promise(resolve => setTimeout(resolve, 50));

  const before = upstream.state.audio.length;
  client.send(Buffer.alloc(1600, 1));
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.equal(upstream.state.audio.length, before);

  client.terminate();
  server.stream.close();
  server.server.close();
  upstream.wss.close();
});
