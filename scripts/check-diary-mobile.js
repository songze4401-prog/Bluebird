'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bb-maint-'));
process.env.BLUEBIRD_DATA_DIR = root;
process.env.BLUEBIRD_USER_ID = 'tester';
process.env.MEMORY_ENABLED = 'true';
after(() => fs.rmSync(root, { recursive: true, force: true }));
const express = require('express');
const sessions = require('../server/sessions');
const memory = require('../server/memory');
const { createMemoryRouter } = require('../server/routes/memory');
const { runDaily } = require('../server/memory-maintenance');

test('mobile diary HTTP: privacy, source lifecycle, revisions and day boundary', async t => {
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({
    requireAuth: (req, res, next) => req.headers.owner ? next() : res.sendStatus(401),
    resolveUserId: req => req.headers.owner,
  }));
  const server = app.listen(0, '127.0.0.1');
  await require('events').once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/memory/diary?day=2027-01-01';
  function request(owner, suffix = '', body) {
    return fetch(url + suffix, { headers: { owner, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
  }
  const userId = 'tester';
  const sessionId = sessions.createSession({ userId }).id;
  const message = { id: 'm', role: 'user', content: '今天看了书', createdAt: '2026-12-31T16:01:00Z' };
  sessions.appendMessages(sessionId, [message]);
  await runDaily(Date.parse('2027-01-01T21:00:00Z'));
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await request(userId, '&day=invalid')).status, 400);
  const response = await request(userId);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const data = await response.json();
  assert.equal(data.maintenance.through, '2027-01-01');
  assert.equal(data.total, 1);
  const [entry] = data.entries;
  assert.ok(!('digest' in entry));
  const source = '&id=' + entry.id + '&sessionId=' + sessionId;
  const edit = { ...entry, text: '读完一本书' };
  const other = await (await request('other')).json();
  assert.equal(other.total, 0);
  assert.equal(other.maintenance, null);
  assert.equal((await request('other', source)).status, 404);
  assert.equal((await request('other', '', edit)).status, 404);
  assert.equal((await request(userId, '', { ...edit, text: '我的密码' })).status, 422);
  assert.equal((await request(userId, '', edit)).status, 200);
  assert.equal((await request(userId, '', edit)).status, 409);
  const updated = (await (await request(userId)).json()).entries[0];
  assert.equal(updated.text, edit.text);
  assert.equal(updated.edited, true);
  assert.equal((await (await request(userId, source)).json()).content, message.content);
  sessions.replaceMessages(sessionId, []);
  assert.equal((await request(userId, source)).status, 404);
  assert.equal((await request(userId, '', updated)).status, 409);
  assert.equal((await (await request(userId)).json()).total, 0);
  memory.MEMORY_ENABLED = false;
  assert.equal((await request(userId)).status, 403);
});
