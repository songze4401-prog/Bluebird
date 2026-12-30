'use strict';

// Chinese calendar days, independent of host TZ. Never anchor to updatedAt.
const DAY = 86400000;
const OFFSET = 8 * 3600000;
const digits = '零一二三四五六七八九';

function dayNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (!text.includes('十')) return digits.indexOf(text);
  const [tens, units] = text.split('十');
  return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
}

function oneOffTask(item) {
  return item.type === 'goal' &&
    /^(?:用户)?(?:要求|请求|请|帮我)(?:助手|AI|帮忙)?(?:总结|整理|生成|翻译|写入|制作)/i.test(item.content) &&
    !/每天|每周|每月|定期|长期|以后|持续|总是/.test(item.content);
}

function schedule(item) {
  if (!['goal', 'fact'].includes(item.type)) return null;
  const text = String(item.content || '');
  if (/每[年月周天日]|定期|长期|一直|周期性/.test(text)) return null;
  const anchor = Date.parse(item.observedAt || item.createdAt || '');
  // Legacy one-shot requests remain available for historical queries.
  if (oneOffTask(item) && Number.isFinite(anchor) && !item.eventAt) {
    return { end: anchor + DAY };
  }
  if (/过几天|这几天|几天后/.test(text) && /考试|参加|活动|开会|面试|出差/.test(text)) {
    // Retrieval horizon only. Do not invent an exam date or mark it completed.
    if (Number.isFinite(anchor) && !item.eventAt && !/\d+月\d+/.test(text)) {
      return { end: anchor + 7 * DAY, mentioned: new Date(anchor + OFFSET).toISOString().slice(0, 10) };
    }
  }
  const relative = text.match(/下个?月(\d{1,2}|[一二三]?十[一二三四五六七八九]?|[一二三四五六七八九])[号日]/);
  const absolute = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})[号日]/);
  if ((!relative && !absolute) || !/活动|考试|面试|开会|会议|出差/.test(text)) return null;
  const base = new Date(anchor + OFFSET);
  const month = absolute
    ? Date.UTC(+absolute[1], +absolute[2] - 1, 1)
    : Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1);
  const day = absolute ? +absolute[3] : dayNumber(relative[1]);
  const date = new Date(month + (day - 1) * DAY);
  if (date.getUTCDate() !== day || (absolute && date.getUTCMonth() + 1 !== +absolute[2])) return null;
  const token = absolute || relative;
  const tail = text.replace(token[0], '').replace(/^用户/, '');
  // Only collapse empty descriptions. Distinct appointments on the same day survive.
  const generic = /^(?:（下个?月[一二三四五六七八九十\d]+[号日]）)?有一?个活动(?:，具体内容用户未说明)?[。.]?$/.test(tail);
  if (!generic && !/^(?:用户)?(?:将于|计划于|在)?$/.test(text.slice(0, token.index))) return null;
  if (!generic && !/^(?:要|将|计划)?(?:参加|有|举行|举办|开会|出差|面试|考试)/.test(text.slice(token.index + token[0].length))) return null;
  if (!generic && /至|到|结束|取消|改到|推迟|以来|之后|之前|[~～]|[、和]/.test(text)) return null;
  const start = date.getTime() - OFFSET;
  if (item.eventAt && !(Date.parse(item.eventAt) >= start && Date.parse(item.eventAt) < start + DAY)) return null;
  const iso = date.toISOString().slice(0, 10);
  return { end: start + DAY, key: generic ? iso : null, iso, token: token[0] };
}

function expiry(item) {
  if (item.validTo) return item.validTo;
  const end = schedule(item)?.end;
  return end ? new Date(end).toISOString() : null;
}

// Apply after ACL and filters. Leave stored text, tombstones and audit IDs intact.
function calendarView(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const timing = !item.condition && schedule(item);
    if (timing?.mentioned) {
      result.push({ ...item, validTo: expiry(item), content: timing.mentioned + ' 提到（确切日期未知）' + item.content });
      continue;
    }
    if (timing?.iso && !timing.key) {
      result.push({ ...item, validTo: expiry(item), content: item.content.replace(timing.token, timing.iso) });
      continue;
    }
    const key = timing?.key;
    if (!key) {
      result.push(item);
      continue;
    }
    const identity = JSON.stringify([key, item.userId, item.status, item.type, item.eventAt]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const [year, month, day] = key.split('-');
    result.push({ ...item, content: year + '年' + Number(month) + '月' + Number(day) + '日有一个活动' });
  }
  return result;
}
module.exports = { schedule, expiry, oneOffTask, calendarView };
