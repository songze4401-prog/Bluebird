// 流式空闲超时测试（node:test）：供应商回包中途停住时必须按时中止记 timeout，
// 而非一直等到客户端断连。护栏不误伤慢生成：有数据流动时正常结束。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ModelCallError,
  wrapMonitoredStream,
  readStreamIdleTimeoutMs,
} = require('../server/model-adapter');


function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function fakeMonitor() {
  const calls = [];
  return {
    calls,
    complete(args) {
      calls.push({ type: 'complete', ...args });
    },
    fail(args) {
      calls.push({ type: 'fail', ...args });
    },
  };
}

function makeStream(steps) {
  const iterator = {
    index: 0,
    async next() {
      const step = steps[this.index++];
      if (!step || step.type === 'done') return { done: true, value: undefined };
      if (step.type === 'hang') {
        await sleep(step.ms);
        return this.next();
      }
      if (step.type === 'error') throw step.error;
      return { done: false, value: step.value };
    },
    async return() {
      return { done: true, value: undefined };
    },
    async throw(error) {
      throw error;
    },
  };
  const controller = {
    aborted: false,
    abort() {
      this.aborted = true;
    },
  };
  return {
    controller,
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };
}

async function drain(wrapped) {
  const received = [];
  for await (const chunk of wrapped) received.push(chunk);
  return received;
}

function withEnv(value, fn) {
  const previous = process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
  if (value === undefined) delete process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
  else process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = value;
  return Promise.resolve(fn()).finally(() => {
    if (previous === undefined) delete process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
    else process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = previous;
  });
}

test('空闲超时：停住的流按 timeout 中止，记账 timeout 并中止上游', async () => {
  await withEnv('40', async () => {
    const stream = makeStream([
      { type: 'chunk', value: { choices: [{ delta: { content: 'hi' } }] } },
      { type: 'hang', ms: 400 },
    ]);
    const monitor = fakeMonitor();
    const settled = [];
    const wrapped = wrapMonitoredStream(
      stream,
      monitor,
      Date.now(),
      (ok, code) => settled.push([ok, code]),
      null,
      null,
      null
    );
    await assert.rejects(drain(wrapped), error => {
      assert.ok(error instanceof ModelCallError);
      assert.equal(error.kind, 'timeout');
      return true;
    });
    assert.equal(monitor.calls.length, 1);
    assert.equal(monitor.calls[0].type, 'fail');
    assert.equal(monitor.calls[0].errorCode, 'timeout');
    assert.deepEqual(settled, [[false, 'timeout']]);
    assert.equal(stream.controller.aborted, true, '上游连接应被中止');
  });
});

test('有数据持续流动时不触发：慢一点也正常结束', async () => {
  await withEnv('150', async () => {
    const stream = makeStream([
      { type: 'chunk', value: { choices: [{ delta: { content: 'a' } }] } },
      { type: 'hang', ms: 30 },
      { type: 'chunk', value: { choices: [{ delta: { content: 'b' } }] } },
      { type: 'done' },
    ]);
    const monitor = fakeMonitor();
    const wrapped = wrapMonitoredStream(stream, monitor, Date.now(), null, null, null, null);
    const received = await drain(wrapped);
    assert.equal(received.length, 2);
    assert.equal(monitor.calls[0].type, 'complete');
    assert.equal(stream.controller.aborted, false);
  });
});

test('设为 0 关闭：停顿再久也等它回来', async () => {
  await withEnv('0', async () => {
    const stream = makeStream([
      { type: 'chunk', value: { choices: [{ delta: { content: 'a' } }] } },
      { type: 'hang', ms: 120 },
      { type: 'chunk', value: { choices: [{ delta: { content: 'b' } }] } },
      { type: 'done' },
    ]);
    const monitor = fakeMonitor();
    const wrapped = wrapMonitoredStream(stream, monitor, Date.now(), null, null, null, null);
    const received = await drain(wrapped);
    assert.equal(received.length, 2);
    assert.equal(monitor.calls[0].type, 'complete');
  });
});

test('超时后再次 next 立即抛 timeout，不再等待上游', async () => {
  await withEnv('40', async () => {
    const stream = makeStream([{ type: 'hang', ms: 300 }]);
    const monitor = fakeMonitor();
    const wrapped = wrapMonitoredStream(stream, monitor, Date.now(), null, null, null, null);
    const iterator = wrapped[Symbol.asyncIterator]();
    await assert.rejects(iterator.next(), error => error && error.kind === 'timeout');
    const started = Date.now();
    await assert.rejects(iterator.next(), error => error && error.kind === 'timeout');
    assert.ok(Date.now() - started < 40, '第二次 next 应立即抛出');
  });
});

test('readStreamIdleTimeoutMs：默认、关闭与钳位', () => {
  const previous = process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
  try {
    delete process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
    assert.equal(readStreamIdleTimeoutMs(), 30000);
    process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = '0';
    assert.equal(readStreamIdleTimeoutMs(), 0);
    process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = '-5';
    assert.equal(readStreamIdleTimeoutMs(), 30000);
    process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = 'not-a-number';
    assert.equal(readStreamIdleTimeoutMs(), 30000);
    process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = '999999999';
    assert.equal(readStreamIdleTimeoutMs(), 300000);
    process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = '45000';
    assert.equal(readStreamIdleTimeoutMs(), 45000);
  } finally {
    if (previous === undefined) delete process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
    else process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS = previous;
  }
});
