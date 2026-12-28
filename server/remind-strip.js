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
  const tens = text.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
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

  // 相对时间优先：十分钟以后 / 10分钟后 / 半小时后 / 两个小时后 / 一刻钟后。
  const relative = parseRelativeTime(raw, now);
  if (relative) return relative;

  // 默认基准：按用户时区的"今天"。全程用墙上时间的数字运算，
  // 最后一次性转 UTC——绝不能用进程本地时区构造 Date（CI 是 UTC，本机是 GMT+8，
  // 同一串输入会算出差 8 小时的结果）。
  const zonedNow = zonedParts(now, timeZone);
  let base = { y: zonedNow.year, m: zonedNow.month, d: zonedNow.day };
  let dayOffset = 0;

  // 先把日期词剥掉再解析时刻，否则"下周一9点"的"一9"会被当成 1:09。
  // 保留时段词（上午/下午/晚上）用于 12 小时制换算。
  const periodInRaw = /(下午|晚上|晚|中午|早上|早晨|上午|凌晨|半夜)/.exec(raw)?.[1] || '';
  const timeText = raw
    .replace(/下?\s*(周|星期)\s*[一二三四五六日天1-7]/g, '')
    .replace(/(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*[日号]/g, '')
    .replace(/明早|明晚|明天|明日|后天|今晚|今夜|今天/g, '')
    .replace(/(上午|早上|早晨|下午|晚上|晚|中午|凌晨|半夜)/g, '');

  // 时刻：支持 八点 / 八点半 / 两点四十五 / 2点45 / 8:30 / 20:00
  const timeMatch = timeText.match(/(\d{1,2}|[一二三四五六七八九十两]+)\s*[:：]?\s*(\d{1,2})?\s*(点|时)/);
  let hour = null;
  let minute = 0;
  if (timeMatch) {
    hour = cnNumber(timeMatch[1]);
    if (timeMatch[2] != null) minute = Number(timeMatch[2]);
    else if (/点半|时半/.test(timeText)) minute = 30;
    else {
      // 分钟在“点”之后："凌晨1点56分" / "两点四十五" / "2点45"（“分”可省略）。
      const minuteMatch = timeText.match(/(?:点|时)\s*(\d{1,2}|[一二三四五六七八九十两]+)\s*分?/);
      if (minuteMatch) minute = cnNumber(minuteMatch[1]) ?? 0;
    }
  } else {
    const hmMatch = timeText.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
    if (hmMatch) {
      hour = Number(hmMatch[1]);
      minute = Number(hmMatch[2]);
    }
  }
  if (hour == null) {
    // 只说了分钟（"45 的时候" / "45分"）：取下一个该分钟时刻，最多顺延 1 小时。
    const minuteOnly =
      raw.match(/^(\d{1,2})\s*(?:分)?\s*(?:的)?\s*(?:时候|时)$/) || raw.match(/^(\d{1,2})\s*分$/);
    if (minuteOnly) {
      const targetMinute = Number(minuteOnly[1]);
      if (targetMinute >= 0 && targetMinute <= 59) {
        return nextMinuteOccurrence(targetMinute, now, timeZone);
      }
    }
    return null;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if ((periodInRaw === '下午' || periodInRaw === '晚上' || periodInRaw === '晚') && hour < 12) hour += 12;
  if (periodInRaw === '中午' && hour < 11) hour += 12;
  // 凌晨/半夜：12 点归零，其余保持 1-5 点，绝不再加 12。
  if ((periodInRaw === '凌晨' || periodInRaw === '半夜') && hour === 12) hour = 0;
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
      base = { y: zonedNow.year, m: month, d: day };
      dayOffset = 0;
    }
  }

  // 下周一~周日（简化：本周日=7，下周一=8）
  const weekMatch = raw.match(/下?\s*(周|星期)\s*([一二三四五六日天1-7])/);
  if (weekMatch) {
    const target = cnNumber(weekMatch[2]) ?? ({ 日: 7, 天: 7 }[weekMatch[2]]);
    // 用 UTC 构造算星期，避免进程时区干扰
    const todayDowRaw = new Date(Date.UTC(base.y, base.m - 1, base.d)).getUTCDay();
    const todayDow = todayDowRaw === 0 ? 7 : todayDowRaw;
    let delta = target - todayDow;
    if (/下/.test(weekMatch[0])) delta += 7;
    else if (delta <= 0) delta += 7;
    dayOffset = delta;
  }

  // 日期偏移：用 UTC 日历运算，得到目标时区的墙上日期
  const shifted = new Date(Date.UTC(base.y, base.m - 1, base.d + dayOffset));
  let y = shifted.getUTCFullYear();
  let m = shifted.getUTCMonth() + 1;
  let d = shifted.getUTCDate();

  let result = zonedWallTimeToUtc(y, m, d, hour, minute, timeZone);

  // 已过去的时间默认顺延到明天同一时刻（"八点提醒我"在晚上说）
  if (result.getTime() <= now.getTime()) {
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    result = zonedWallTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, timeZone);
  }

  return result;
}

// 相对时间："十分钟以后" / "10分钟后" / "半小时后" / "两个小时后" / "一刻钟后"。
// 返回绝对 Date；不是相对表达时返回 null，交给后面的口语钟点解析。
function parseRelativeTime(raw, now) {
  if (/一刻钟(?:以)?后/.test(raw)) {
    return new Date(now.getTime() + 15 * 60 * 1000);
  }
  const match = raw.match(
    /(\d{1,4}|[一二三四五六七八九十两]+|半)\s*个?\s*(分钟|分|小时|钟头|钟)\s*(?:以)?后/
  );
  if (!match) return null;
  const amount = match[1] === '半' ? 0.5 : cnNumber(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  // 注意不能只用 /钟/ 判断小时："分钟" 里也含"钟"。
  const unitMinutes = match[2] === '小时' || match[2] === '钟头' || match[2] === '钟' ? 60 : 1;
  return new Date(now.getTime() + amount * unitMinutes * 60 * 1000);
}

// 把目标时区的"墙上时间"转成真实 UTC 时间戳。
// 做法：先假设这组数字是 UTC，格式化出它在目标时区的墙上时间，
// 两者之差就是目标时区相对 UTC 的偏移，再减掉它。
function zonedWallTimeToUtc(y, m, d, hour, minute, timeZone) {
  const utcGuess = Date.UTC(y, m - 1, d, hour, minute, 0, 0);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(utcGuess));
    const v = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
    const wallAsUtc = Date.UTC(
      Number(v.year), Number(v.month) - 1, Number(v.day),
      Number(v.hour), Number(v.minute), Number(v.second)
    );
    // 目标时区比 UTC 快 8 小时：墙上时间 = UTC+8，所以真实 UTC = utcGuess - 偏移
    const offsetMs = wallAsUtc - utcGuess;
    return new Date(utcGuess - offsetMs);
  } catch (_) {
    return new Date(utcGuess);
  }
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

function zonedDateTimeParts(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).formatToParts(date);
    const v = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
    return {
      year: Number(v.year),
      month: Number(v.month),
      day: Number(v.day),
      hour: Number(v.hour),
      minute: Number(v.minute),
    };
  } catch (_) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    };
  }
}

// 只给了分钟时取“下一个该分钟”：当前小时还没过就本小时，过了就下一小时（跨天自动进位）。
function nextMinuteOccurrence(minute, now, timeZone) {
  const p = zonedDateTimeParts(now, timeZone);
  let candidate = zonedWallTimeToUtc(p.year, p.month, p.day, p.hour, minute, timeZone);
  if (candidate.getTime() > now.getTime()) return candidate;
  let hour = p.hour + 1;
  let y = p.year;
  let m = p.month;
  let d = p.day;
  if (hour >= 24) {
    hour = 0;
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    y = next.getUTCFullYear();
    m = next.getUTCMonth() + 1;
    d = next.getUTCDate();
  }
  candidate = zonedWallTimeToUtc(y, m, d, hour, minute, timeZone);
  return candidate;
}

// 从一段自然语言里找最合适的提醒时间（HH:MM / 中文钟点 / 相对时间 / “45 的时候”）。
// 模型漏写 [remind:] 标签或标签里时间写坏时，用它从用户原话/回复正文里兜底补设。
function extractRemindTime(text, now = new Date(), timeZone = 'Asia/Shanghai') {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) return null;
  const candidates = [];
  for (const match of raw.matchAll(/(\d{1,2})\s*[:：]\s*(\d{2})/g)) {
    candidates.push(`${match[1]}:${match[2]}`);
  }
  const cnTimeRe =
    /(?:(?:今天|明天|明早|明晚|今晚|后天|下周[一二三四五六日天]|(?:[一二三四五六七八九十两\d]{1,3})\s*月\s*[一二三四五六七八九十两\d]{1,3}\s*[日号]))?\s*(?:上午|早上|早晨|下午|晚上|晚|中午|凌晨|半夜)?\s*(?:\d{1,2}|[一二三四五六七八九十两]+)\s*[点时]\s*(?:\d{1,2}|[一二三四五六七八九十两]+)?\s*(?:分|半)?/g;
  for (const match of raw.matchAll(cnTimeRe)) {
    const candidate = match[0].trim();
    if (candidate) candidates.push(candidate);
  }
  for (const match of raw.matchAll(
    /(?:\d{1,4}|[一二三四五六七八九十两]+|半)\s*个?\s*(?:分钟|分|小时|钟头|钟)\s*(?:以)?后|一刻钟(?:以)?后/g
  )) {
    candidates.push(match[0]);
  }
  for (const match of raw.matchAll(/(\d{1,2})\s*(?:分)?\s*的?\s*时候/g)) {
    candidates.push(`${match[1]} 的时候`);
  }
  // 同一段话里可能有多个时刻（如“现在 2:40……2:45 提醒你”），取最近的那个未来时间。
  let best = null;
  for (const candidate of candidates) {
    const parsed = parseRemindTime(candidate, now, timeZone);
    if (!parsed) continue;
    const lead = parsed.getTime() - now.getTime();
    if (lead <= 0 || lead > 30 * 24 * 60 * 60 * 1000) continue;
    if (!best || lead < best.lead) best = { lead, parsed };
  }
  return best ? best.parsed : null;
}

// 回复里的提醒登记：先按 [remind:] 标签登记；标签时间解析不了时用用户原话兜底；
// 模型漏标签但正文承诺了提醒（claimedUnbacked）时，直接从原话/正文提取时间自动补设。
// 返回 { scheduled, failed, unbacked }：unbacked=true 表示承诺了提醒却没设上。
function registerReplyReminders({
  sessionId,
  userText,
  replyText,
  parsedReminders = [],
  claimedUnbacked = false,
  schedule,
  now = new Date(),
  timeZone = 'Asia/Shanghai',
}) {
  const targets = parsedReminders.map((reminder) => ({
    fireAt: parseRemindTime(reminder.when, now, timeZone),
    task: reminder.task,
  }));
  if (claimedUnbacked) {
    targets.push({
      fireAt:
        extractRemindTime(userText, now, timeZone) ||
        extractRemindTime(replyText, now, timeZone),
      task: String(userText || replyText || '').trim().slice(0, 200),
    });
  }
  let scheduled = false;
  let failed = false;
  for (const target of targets) {
    let fireAt = target.fireAt;
    if (!fireAt) {
      fireAt =
        extractRemindTime(userText, now, timeZone) ||
        extractRemindTime(replyText, now, timeZone);
    }
    if (!fireAt) {
      failed = true;
      continue;
    }
    const outcome = schedule({ fireAt, task: target.task, sessionId });
    if (outcome && outcome.ok) {
      scheduled = true;
    } else {
      failed = true;
      if (outcome && outcome.reason) {
        console.warn(`[proactive-reminders] schedule skipped: ${outcome.reason}`);
      }
    }
  }
  return { scheduled, failed, unbacked: claimedUnbacked ? !scheduled : failed };
}

module.exports = {
  stripRemindTags,
  createRemindTagStripper,
  parseRemindTime,
  extractRemindTime,
  registerReplyReminders,
  REMIND_TAG_RE,
};
