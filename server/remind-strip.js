// 定时提醒标签：/chat（全量）与 /chat/stream（增量）共用同一套规则。
// 标签格式：[remind:时间|任务描述]，例如 [remind:明早八点|提醒我面试]。
// 规则照 stream-strip.js 的 mood 标签：提取标签 -> 从可见回复擦掉 -> 返回清理后的正文。
//
// 时间用中文口语（明早八点 / 下周一三点半 / 12月3日20:00），由 parseRemindTime
// 转成绝对时间戳；解析不了就丢弃这条提醒，绝不瞎猜时间。

const MAX_TAG_BUFFER = 128;
const MAX_TASK_LENGTH = 200;

// 半角/全角括号都认；时间|任务用半角或全角竖线分隔。
const REMIND_TAG_RE = /[［[]\s*remind\s*[:：]\s*([^］|｜]{1,80})\s*[|｜]\s*([^］\]]{1,200})\s*[］\]]/gi;
const ANY_BRACKET_RE = /[［[]\s*remind\s*[:：]\s*[^］\]]*\s*[］\]]/gi;

// 完整回复的标签处理：返回清洗后的正文与提取到的提醒列表。
function stripRemindTags(rawReply) {
  const body = String(rawReply == null ? '' : rawReply);
  const reminders = [];
  for (const match of body.matchAll(REMIND_TAG_RE)) {
    const when = String(match[1] || '').trim();
    const task = String(match[2] || '').trim().slice(0, MAX_TASK_LENGTH);
    if (when && task) reminders.push({ when, task });
  }
  const cleaned = body.replace(ANY_BRACKET_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
  return { reply: cleaned || body, reminders };
}

// 流式增量剥离：缓冲开头可能是提醒标签的字符，识别出完整标签即剥掉。
// 正文中间残留的标签由收尾的 stripRemindTags 全量清洗兜底。
const POTENTIAL_TAG_PREFIX_RE = /^\s*(?:[［[][^］\]]*)?$/;

function createRemindTagStripper() {
  let buffer = '';
  let resolved = false;

  function push(chunk) {
    if (resolved) return chunk;
    buffer += chunk;

    for (;;) {
      // match() 带 g flag 不返回 index，用无 g 的正则测前缀位置
      const match = new RegExp(REMIND_TAG_RE.source, 'i').exec(buffer);
      if (!match || match.index !== 0) break;
      buffer = buffer.slice(match[0].length);
    }

    if (!buffer) return '';

    if (buffer.length <= MAX_TAG_BUFFER && POTENTIAL_TAG_PREFIX_RE.test(buffer)) {
      return '';
    }

    const out = buffer;
    buffer = '';
    resolved = true;
    return out;
  }

  function flush() {
    const out = buffer;
    buffer = '';
    resolved = true;
    return out;
  }

  return { push, flush };
}

const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20, 二十一: 21, 二十二: 22, 二十三: 23, 二十四: 24 };

function cnNumber(text) {
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  if (Object.prototype.hasOwnProperty.call(CN_NUM, text)) return CN_NUM[text];
  const tens = text.match(/^([二三五六七八九])?十([一二三四五六七八九])?$/);
  if (tens) {
    const high = tens[1] ? CN_NUM[tens[1]] : 1;
    const low = tens[2] ? CN_NUM[tens[2]] : 0;
    return high * 10 + low;
  }
  return null;
}

// 把中文口语时间解析成绝对 Date。解析不了返回 null（调用方丢弃该提醒）。
// 支持：明早/明晚/今晚/后天 + 时刻，X月X日 + 时刻，下周一~周日 + 时刻，纯 HH:MM（默认今天或明天）。
function parseRemindTime(text, now = new Date(), timeZone = 'Asia/Shanghai') {
  if (typeof text !== 'string') return null;
  const raw = text.trim().toLowerCase();
  if (!raw) return null;

  // 默认基准：按用户时区的"今天"
  const zonedNow = zonedParts(now, timeZone);
  let base = new Date(zonedNow.year, zonedNow.month - 1, zonedNow.day);
  let dayOffset = 0;

  // 先把日期词剥掉再解析时刻，否则"下周一9点"的"一9"会被当成 1:09。
  // 保留时段词（上午/下午/晚上）用于 12 小时制换算。
  const periodInRaw = /(下午|晚上|晚|中午|早上|早晨|上午)/.exec(raw)?.[1] || '';
  const timeText = raw
    .replace(/下?\s*(周|星期)\s*[一二三四五六日天1-7]/g, '')
    .replace(/(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*[日号]/g, '')
    .replace(/明早|明晚|明天|明日|后天|今晚|今夜|今天/g, '')
    .replace(/(上午|早上|早晨|下午|晚上|晚|中午)/g, '');

  // 时刻：支持 八点 / 八点半 / 8:30 / 20:00
  const timeMatch = timeText.match(/(\d{1,2}|[一二三四五六七八九十]+)\s*[:：]?\s*(\d{1,2})?\s*(点|时)/);
  let hour = null;
  let minute = 0;
  if (timeMatch) {
    hour = cnNumber(timeMatch[1]);
    if (timeMatch[2] != null) minute = Number(timeMatch[2]);
    else if (/点半|时半/.test(timeText)) minute = 30;
  } else {
    const hmMatch = timeText.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
    if (hmMatch) {
      hour = Number(hmMatch[1]);
      minute = Number(hmMatch[2]);
    }
  }
  if (hour == null || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if ((periodInRaw === '下午' || periodInRaw === '晚上' || periodInRaw === '晚') && hour < 12) hour += 12;
  if (periodInRaw === '中午' && hour < 11) hour += 12;
  if (!periodInRaw && hour > 0 && hour < 6) hour += 12; // "八点" 默认晚上？见下方说明

  // 日期偏移
  if (/今晚|今夜|今天/.test(raw)) dayOffset = 0;
  else if (/明早|明晚|明天|明日/.test(raw)) dayOffset = 1;
  else if (/后天/.test(raw)) dayOffset = 2;

  // X月X日
  const mdMatch = raw.match(/(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*[日号]/);
  if (mdMatch) {
    const month = cnNumber(mdMatch[1]);
    const day = cnNumber(mdMatch[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      base = new Date(zonedNow.year, month - 1, day);
      dayOffset = 0;
    }
  }

  // 下周一~周日（简化：本周日=7，下周一=8）
  const weekMatch = raw.match(/下?\s*(周|星期)\s*([一二三四五六日天1-7])/);
  if (weekMatch) {
    const target = cnNumber(weekMatch[2]) ?? ({ 日: 7, 天: 7 }[weekMatch[2]]);
    const todayDow = base.getDay() === 0 ? 7 : base.getDay();
    let delta = target - todayDow;
    if (/下/.test(weekMatch[0])) delta += 7;
    else if (delta <= 0) delta += 7;
    dayOffset = delta;
  }

  base.setDate(base.getDate() + dayOffset);
  base.setHours(hour, minute, 0, 0);

  // 已过去的时间默认顺延到明天同一时刻（"八点提醒我"在晚上说）
  if (base.getTime() <= now.getTime()) base.setDate(base.getDate() + 1);

  return base;
}

function zonedParts(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const v = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
    return { year: Number(v.year), month: Number(v.month), day: Number(v.day) };
  } catch (_) {
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
  }
}

module.exports = {
  stripRemindTags,
  createRemindTagStripper,
  parseRemindTime,
  REMIND_TAG_RE,
};
