/**
 * 定时主动提醒：标签提取 / 时间解析 / 存储与调度 / skip 判定。
 *
 * 全程用临时 BLUEBIRD_DATA_DIR，不碰 server/data 真实数据。
 * 运行：node --test tests/proactive-reminders.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { stripRemindTags, createRemindTagStripper, parseRemindTime, extractRemindTime, registerReplyReminders } = require('../server/remind-strip');

// 必须在 require proactive-reminders 之前设好数据目录
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-proactive-'));
process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
const reminders = require('../server/proactive-reminders');

const NOW = new Date('2026-12-02T23:00:00.000Z'); // 北京时间 12-03 07:00

test('stripRemindTags 提取标签并从可见回复擦除', () => {
  const raw = '[mood:calm]好的[remind:明早八点|提醒我面试]收到';
  const { reply, reminders } = stripRemindTags(raw);
  assert.deepEqual(reminders, [{ when: '明早八点', task: '提醒我面试' }]);
  assert.ok(!reply.includes('remind'));
  assert.ok(reply.includes('好的收到'));
});

test('stripRemindTags 全角括号与全角竖线也认', () => {
  const { reminders } = stripRemindTags('记下了［remind：明晚八点｜给我打气］');
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].task, '给我打气');
});

test('stripRemindTags 没有标签时原文不动', () => {
  const { reply, reminders } = stripRemindTags('普通回复');
  assert.equal(reply, '普通回复');
  assert.equal(reminders.length, 0);
});

test('流式 stripper 不出标签碎片', () => {
  const s = createRemindTagStripper();
  const chunks = ['[rem', 'ind:明早八点|提醒面试', ']好的'];
  const out = chunks.map((c) => s.push(c)).join('') + s.flush();
  assert.ok(!out.includes('remind'));
  assert.ok(out.includes('好的'));
});

test('parseRemindTime 解析常见口语时间', () => {
  const cases = [
    ['明早八点', '2026-12-04T00:00:00.000Z'],
    ['明晚八点', '2026-12-04T12:00:00.000Z'],
    ['今天下午三点', '2026-12-03T07:00:00.000Z'],
    ['下周一9点', '2026-12-07T01:00:00.000Z'],
    ['下周一上午九点半', '2026-12-07T01:30:00.000Z'],
    ['12月5日20点', '2026-12-05T12:00:00.000Z'],
    ['晚上八点', '2026-12-03T12:00:00.000Z'],
  ];
  for (const [text, expected] of cases) {
    const d = parseRemindTime(text, NOW, 'Asia/Shanghai');
    assert.equal(d && d.toISOString(), expected, text);
  }
});

test('parseRemindTime 不受进程时区影响（CI 是 UTC，本机 GMT+8）', () => {
  // 解析结果只取决于显式传入的 timeZone，不能依赖进程本地时区。
  // 之前用 new Date(y, m, d) + setHours 构造，CI 上会差 8 小时。
  const cases = [
    ['明早八点', '2026-12-04T00:00:00.000Z'],
    ['下周一9点', '2026-12-07T01:00:00.000Z'],
  ];
  for (const [text, expected] of cases) {
    const d = parseRemindTime(text, NOW, 'Asia/Shanghai');
    assert.equal(d && d.toISOString(), expected, `${text} @ ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  }
});

test('parseRemindTime 支持相对时间', () => {
  const cases = [
    ['十分钟以后', '2026-12-02T23:10:00.000Z'],
    ['10分钟后', '2026-12-02T23:10:00.000Z'],
    ['半小时后', '2026-12-02T23:30:00.000Z'],
    ['两个小时后', '2026-12-03T01:00:00.000Z'],
    ['一刻钟后', '2026-12-02T23:15:00.000Z'],
  ];
  for (const [text, expected] of cases) {
    const d = parseRemindTime(text, NOW, 'Asia/Shanghai');
    assert.equal(d && d.toISOString(), expected, text);
  }
});

test('parseRemindTime 的凌晨不会被加成下午', () => {
  // 北京时间 00:00，凌晨一点在 1 小时后；旧实现会加成 13:00。
  const earlyNow = new Date('2026-12-02T16:00:00.000Z');
  const one = parseRemindTime('凌晨一点', earlyNow, 'Asia/Shanghai');
  assert.equal(one && one.toISOString(), '2026-12-02T17:00:00.000Z');
  const minute = parseRemindTime('凌晨1点56分', earlyNow, 'Asia/Shanghai');
  assert.equal(minute && minute.toISOString(), '2026-12-02T17:56:00.000Z');
});

test('parseRemindTime 支持中文分钟与只给分钟的口语说法', () => {
  // NOW 是北京时间 12-03 07:00；"两点四十五" 按下午两点算（与现有“八点默认晚上”规则一致）。
  const cases = [
    ['两点四十五', '2026-12-03T06:45:00.000Z'],
    ['两点四十五分', '2026-12-03T06:45:00.000Z'],
    ['2点45', '2026-12-03T06:45:00.000Z'],
    ['下午两点四十五', '2026-12-03T06:45:00.000Z'],
    ['2:45 的时候', '2026-12-03T06:45:00.000Z'],
    ['45 的时候', '2026-12-02T23:45:00.000Z'],
    ['45分', '2026-12-02T23:45:00.000Z'],
  ];
  for (const [text, expected] of cases) {
    const d = parseRemindTime(text, NOW, 'Asia/Shanghai');
    assert.equal(d && d.toISOString(), expected, text);
  }
  // 当前已过 45 分：顺延到下一小时（07:50 → 08:45）
  const later = new Date('2026-12-02T23:50:00.000Z');
  const next = parseRemindTime('45 的时候', later, 'Asia/Shanghai');
  assert.equal(next && next.toISOString(), '2026-12-03T00:45:00.000Z');
});

test('extractRemindTime 从回复/用户原话里找最近的未来时间', () => {
  // 截图场景：北京时间 14:40，回复里同时出现“2:45”和“2:40”，要取最近的未来时间 14:45。
  const NOW_1440 = new Date('2026-12-03T06:40:00.000Z');
  const reply = '好，2:45 提醒你出门。现在 2:40，还有 5 分钟，可以先换鞋、拿钥匙。';
  const fromReply = extractRemindTime(reply, NOW_1440, 'Asia/Shanghai');
  assert.equal(fromReply && fromReply.toISOString(), '2026-12-03T06:45:00.000Z');
  const fromUser = extractRemindTime('2:45 的时候提醒我一下出门', NOW_1440, 'Asia/Shanghai');
  assert.equal(fromUser && fromUser.toISOString(), '2026-12-03T06:45:00.000Z');
  const minuteOnly = extractRemindTime('45 的时候提醒我一下出门', NOW_1440, 'Asia/Shanghai');
  assert.equal(minuteOnly && minuteOnly.toISOString(), '2026-12-03T06:45:00.000Z');
  const tomorrow = extractRemindTime('明天早上八点提醒我面试', NOW_1440, 'Asia/Shanghai');
  assert.equal(tomorrow && tomorrow.toISOString(), '2026-12-04T00:00:00.000Z');
  assert.equal(extractRemindTime('改天吧', NOW_1440, 'Asia/Shanghai'), null);
});

test('parseRemindTime 解析不了返回 null', () => {
  assert.equal(parseRemindTime('', NOW), null);
  assert.equal(parseRemindTime('改天吧', NOW), null);
});

test('registerReplyReminders：漏标签但正文承诺了提醒时自动补设，不给用户看技术提示', () => {
  const NOW_1440 = new Date('2026-12-03T06:40:00.000Z');
  const calls = [];
  const schedule = (input) => {
    calls.push(input);
    return { ok: true, reminder: { id: 'r1' } };
  };
  const reply = '好，2:45 提醒你出门。现在 2:40，还有 5 分钟，可以先换鞋、拿钥匙。';
  const result = registerReplyReminders({
    sessionId: 's1',
    userText: '2:45 的时候提醒我一下出门',
    replyText: reply,
    parsedReminders: [],
    claimedUnbacked: true,
    schedule,
    now: NOW_1440,
  });
  assert.equal(result.scheduled, true);
  assert.equal(result.unbacked, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fireAt.toISOString(), '2026-12-03T06:45:00.000Z');
  assert.equal(calls[0].task, '2:45 的时候提醒我一下出门');
  assert.equal(calls[0].sessionId, 's1');
});

test('registerReplyReminders：标签时间写坏时用用户原话兜底', () => {
  const NOW_1440 = new Date('2026-12-03T06:40:00.000Z');
  const calls = [];
  const result = registerReplyReminders({
    sessionId: 's1',
    userText: '2:45 的时候提醒我一下出门',
    replyText: '好，到点提醒你。',
    parsedReminders: [{ when: '待会儿', task: '提醒出门' }],
    claimedUnbacked: false,
    schedule: (input) => {
      calls.push(input);
      return { ok: true };
    },
    now: NOW_1440,
  });
  assert.equal(result.scheduled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fireAt.toISOString(), '2026-12-03T06:45:00.000Z');
});

test('registerReplyReminders：正常标签直接登记；实在设不上才标记 unbacked', () => {
  const NOW_1440 = new Date('2026-12-03T06:40:00.000Z');
  const calls = [];
  const okResult = registerReplyReminders({
    sessionId: 's1',
    userText: '2:45 提醒我出门',
    replyText: '好，2:45 提醒你出门。',
    parsedReminders: [{ when: '2:45', task: '提醒出门' }],
    claimedUnbacked: false,
    schedule: (input) => {
      calls.push(input);
      return { ok: true };
    },
    now: NOW_1440,
  });
  assert.equal(okResult.scheduled, true);
  assert.equal(okResult.unbacked, false);
  assert.equal(calls[0].task, '提醒出门');

  const failResult = registerReplyReminders({
    sessionId: 's1',
    userText: '到时候提醒我一下',
    replyText: '好，到时提醒你。',
    parsedReminders: [],
    claimedUnbacked: true,
    schedule: () => ({ ok: false, reason: 'too_far' }),
    now: NOW_1440,
  });
  assert.equal(failResult.scheduled, false);
  assert.equal(failResult.unbacked, true);
});

test('schedule 拒绝太近/太远/空任务', () => {
  reminders.resetForTest();
  assert.equal(reminders.schedule({ fireAt: new Date(Date.now() + 500), task: 'x' }).reason, 'too_soon');
  assert.equal(reminders.schedule({ fireAt: new Date(Date.now() + 40 * 86400000), task: 'x' }).reason, 'too_far');
  assert.equal(reminders.schedule({ fireAt: new Date(Date.now() + 3600000), task: '  ' }).reason, 'empty_task');
});

test('schedule 接受只剩几秒的提醒（不再卡 5 分钟提前量）', () => {
  reminders.resetForTest();
  const fireAt = new Date(Date.now() + 5000);
  const result = reminders.schedule({ fireAt, task: '马上出门', sessionId: 's1' });
  assert.equal(result.ok, true);
  reminders.cancel(result.reminder.id);
});

test('schedule 落盘并列出 pending', () => {
  reminders.resetForTest();
  const fireAt = new Date(Date.now() + 3600000);
  const result = reminders.schedule({ fireAt, task: '提醒面试', sessionId: 's1' });
  assert.equal(result.ok, true);
  assert.ok(result.reminder.id);
  const list = reminders.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].task, '提醒面试');
  assert.ok(fs.existsSync(reminders.STORE_FILE));
});

test('fire 调 handler，skip 时取消，正常时标记 fired', async () => {
  fs.rmSync(reminders.STORE_FILE, { force: true });
  reminders.resetForTest();
  const fireAt = new Date(Date.now() + 3600000);
  const r1 = reminders.schedule({ fireAt, task: 'A', sessionId: 's1' });
  const r2 = reminders.schedule({ fireAt, task: 'B', sessionId: 's1' });

  reminders.setFireHandler(async (record) => (record.task === 'A' ? { skip: true } : { skip: false }));
  const a = await reminders.fire(r1.reminder.id);
  const b = await reminders.fire(r2.reminder.id);
  assert.equal(a.skipped, true);
  assert.equal(b.skipped, false);
  assert.equal(reminders.list().length, 0);
  assert.equal(reminders.list({ status: 'cancelled' })[0].task, 'A');
  assert.equal(reminders.list({ status: 'fired' })[0].task, 'B');
});

test('主动消息里的标签被剥掉，不会递归注册新提醒', () => {
  // fireHandler 生成文本后走 stripRemindTags：标签被擦掉，因此不会二次注册
  const generated = '[mood:calm]好的，明早我会提醒你[remind:明早八点|老任务]';
  const afterMood = generated.replace(/\[mood:[^\]]*\]/g, '');
  const { reply } = stripRemindTags(afterMood);
  assert.ok(!reply.includes('remind'));
  assert.equal(reply.trim(), '好的，明早我会提醒你');
});

test.after(() => {
  reminders.stop();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});
// CI trigger 170033
