/* global __dirname */
/**
 * 云岫 Bluebird — 设备中心（设备登记 + 在线状态）回归。
 *
 * 只验证本模块与路由契约；不加载 server/index.js，避免真实 .env 与服务副作用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('node:events');
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-devices-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_DEVICES = '1';

const express = require('express');
const devices = require('../server/devices');
const { createDevicesRouter } = require('../server/routes/devices');

const UID_A = 'user-a';
const UID_B = 'user-b';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2026-12-09T00:00:00.000Z');

function uniqueId(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function input(overrides = {}) {
  return {
    userId: UID_A,
    deviceId: ID_1,
    name: 'Pixel 7',
    model: 'Google Pixel 7',
    platform: 'android',
    osName: 'Android',
    osVersion: '14',
    appVersion: '0.4.1',
    appState: 'foreground',
    ...overrides,
  };
}

function makeApp({ requireAuth = (req, res, next) => next() } = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    createDevicesRouter({
      requireAuth,
      resolveUserId: () => UID_A,
      auditAction: () => {},
    })
  );
  return app;
}

async function startApp(app) {
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

beforeEach(() => {
  process.env.BLUEBIRD_DEVICES = '1';
  devices.resetCacheForTests();
  fs.rmSync(devices.DEVICES_FILE, { force: true });
});

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('首次心跳登记设备，列表返回在线状态与公开字段', () => {
  const created = devices.heartbeat(input({ now: T0 }));
  assert.equal(created.created, true);
  assert.equal(created.device.userId, UID_A);

  const list = devices.listDevices({ userId: UID_A, now: T0 + 1000 });
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].id, ID_1);
  assert.equal(list.devices[0].name, 'Pixel 7');
  assert.equal(list.devices[0].model, 'Google Pixel 7');
  assert.equal(list.devices[0].status, 'online');
  assert.equal(list.devices[0].userId, undefined);
  assert.ok(list.serverTime);
  assert.deepEqual(list.statusTtl, {
    onlineMs: devices.ONLINE_TTL_MS,
    backgroundMs: devices.BACKGROUND_TTL_MS,
  });
});

test('同一 deviceId 幂等更新，不新增记录且保留 createdAt', () => {
  const first = devices.heartbeat(input({ now: T0 }));
  const second = devices.heartbeat(
    input({ now: T0 + 30_000, appState: 'background' })
  );

  assert.equal(second.created, false);
  const list = devices.listDevices({ userId: UID_A, now: T0 + 30_000 });
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].createdAt, first.device.createdAt);
  assert.equal(list.devices[0].lastSeenAt, new Date(T0 + 30_000).toISOString());
  assert.equal(list.devices[0].status, 'background');
});

test('状态边界：前台 90 秒内在线，后台 10 分钟内为后台', () => {
  devices.heartbeat(input({ now: T0 }));

  assert.equal(
    devices.listDevices({ userId: UID_A, now: T0 + devices.ONLINE_TTL_MS })
      .devices[0].status,
    'online'
  );
  assert.equal(
    devices.listDevices({
      userId: UID_A,
      now: T0 + devices.ONLINE_TTL_MS + 1,
    }).devices[0].status,
    'offline'
  );

  const backgroundAt = T0 + 2000;
  devices.heartbeat(
    input({ now: backgroundAt, appState: 'background' })
  );
  assert.equal(
    devices.listDevices({
      userId: UID_A,
      now: backgroundAt + devices.BACKGROUND_TTL_MS,
    }).devices[0].status,
    'background'
  );
  assert.equal(
    devices.listDevices({
      userId: UID_A,
      now: backgroundAt + devices.BACKGROUND_TTL_MS + 1,
    }).devices[0].status,
    'offline'
  );
});

test('用户隔离：列表只返回本人设备', () => {
  devices.heartbeat(input({ userId: UID_A, deviceId: ID_1 }));
  devices.heartbeat(
    input({ userId: UID_B, deviceId: ID_2, name: 'iPhone' })
  );

  assert.deepEqual(
    devices.listDevices({ userId: UID_A }).devices.map((item) => item.id),
    [ID_1]
  );
  assert.deepEqual(
    devices.listDevices({ userId: UID_B }).devices.map((item) => item.id),
    [ID_2]
  );
});

test('设备数量达到 20 台后拒绝第 21 台', () => {
  for (let index = 0; index < devices.MAX_DEVICES_PER_USER; index += 1) {
    devices.heartbeat(input({ deviceId: uniqueId(index) }));
  }

  assert.throws(
    () => devices.heartbeat(input({ deviceId: uniqueId(20) })),
    (error) => error.code === 'device_limit'
  );
});

test('非法 deviceId / platform / appState 返回 invalid_device', () => {
  assert.throws(
    () => devices.heartbeat(input({ deviceId: 'not-a-uuid' })),
    (error) => error.code === 'invalid_device'
  );
  assert.throws(
    () => devices.heartbeat(input({ platform: 'windows' })),
    (error) => error.code === 'invalid_device'
  );
  assert.throws(
    () => devices.heartbeat(input({ appState: 'sleeping' })),
    (error) => error.code === 'invalid_device'
  );
});

test('字段清洗：超长名称截断，缺省平台回落 other', () => {
  const result = devices.heartbeat(
    input({
      name: 'x'.repeat(100),
      model: 'm'.repeat(100),
      platform: undefined,
      appVersion: 'v'.repeat(50),
    })
  );

  assert.equal(Array.from(result.device.name).length, 60);
  assert.equal(Array.from(result.device.model).length, 80);
  assert.equal(Array.from(result.device.appVersion).length, 32);
  assert.equal(result.device.platform, 'other');
});

test('存储损坏时列表降级为空、写入拒绝且保留原文件', () => {
  fs.writeFileSync(devices.DEVICES_FILE, '{ not json', 'utf8');
  devices.resetCacheForTests();

  const list = devices.listDevices({ userId: UID_A });
  assert.equal(list.devices.length, 0);
  assert.equal(list.degraded, true);
  assert.throws(
    () => devices.heartbeat(input()),
    (error) => error.code === 'device_store_unavailable'
  );
  assert.equal(fs.readFileSync(devices.DEVICES_FILE, 'utf8'), '{ not json');
});

test('列表排序：在线优先，其次按最后活跃倒序', () => {
  devices.heartbeat(input({ deviceId: ID_1, now: T0 }));
  devices.heartbeat(
    input({ deviceId: ID_2, name: 'iPhone', platform: 'ios', now: T0 + 1000 })
  );

  const list = devices.listDevices({ userId: UID_A, now: T0 + 2000 });
  assert.deepEqual(list.devices.map((item) => item.id), [ID_2, ID_1]);
});

test('HTTP：心跳 200、列表 200、非法体 400', async () => {
  const running = await startApp(makeApp());
  try {
    const heartbeat = await fetch(`${running.base}/devices/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: ID_1,
        name: 'Pixel 7',
        platform: 'android',
        appState: 'foreground',
      }),
    });
    assert.equal(heartbeat.status, 200);
    const heartbeatBody = await heartbeat.json();
    assert.equal(heartbeatBody.ok, true);
    assert.equal(heartbeatBody.device.id, ID_1);
    assert.equal(heartbeatBody.device.status, 'online');

    const list = await fetch(`${running.base}/devices`);
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.equal(listBody.devices.length, 1);

    const invalid = await fetch(`${running.base}/devices/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'bad' }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'invalid_device');
  } finally {
    await running.close();
  }
});

test('HTTP：两台设备分别登记，列表按最后活跃排序', async () => {
  const running = await startApp(makeApp());
  try {
    const postHeartbeat = (body) =>
      fetch(`${running.base}/devices/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const first = await postHeartbeat({
      deviceId: ID_1,
      name: 'Pixel 7',
      platform: 'android',
      appState: 'foreground',
    });
    assert.equal(first.status, 200);

    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = await postHeartbeat({
      deviceId: ID_2,
      name: 'iPhone 15',
      platform: 'ios',
      appState: 'foreground',
    });
    assert.equal(second.status, 200);

    const response = await fetch(`${running.base}/devices`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.devices.length, 2);
    assert.deepEqual(
      body.devices.map((device) => device.id),
      [ID_2, ID_1]
    );
    assert.equal(
      body.devices.every((device) => device.status === 'online'),
      true
    );
  } finally {
    await running.close();
  }
});

test('HTTP：requireAuth 拒绝时返回 401', async () => {
  const running = await startApp(
    makeApp({
      requireAuth: (req, res) =>
        res.status(401).json({ error: 'Unauthorized' }),
    })
  );
  try {
    const response = await fetch(`${running.base}/devices`, {
      method: 'GET',
    });
    assert.equal(response.status, 401);
  } finally {
    await running.close();
  }
});

test('HTTP：BLUEBIRD_DEVICES=0 时心跳 404、列表为空', async () => {
  process.env.BLUEBIRD_DEVICES = '0';
  const running = await startApp(makeApp());
  try {
    const heartbeat = await fetch(`${running.base}/devices/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: ID_1 }),
    });
    assert.equal(heartbeat.status, 404);
    assert.equal((await heartbeat.json()).code, 'devices_disabled');

    const list = await fetch(`${running.base}/devices`);
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.equal(listBody.disabled, true);
    assert.deepEqual(listBody.devices, []);
  } finally {
    process.env.BLUEBIRD_DEVICES = '1';
    await running.close();
  }
});
