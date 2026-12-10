'use strict';

/**
 * 任务结果 → 口语播报稿（P2）。
 *
 * 纯函数：只读任务已有字段（status / goal / result.summary / errorCode），
 * 不调模型、不写存储、不改任务状态。通话里的「说出来」由 /call/announce 负责，
 * 这里只决定「说什么」。
 *
 * 为什么不用模型生成：播报发生在任务刚完成的瞬间，再叠一次模型往返会让
 * 播报延迟 2–5 秒，且结果内容本身已在 summary 里；模板化更稳、可测、可控长度。
 */

const { truncate } = require('./call-prompt');

/** TTS 单次上限 600 字；通话要短，播报稿进一步收紧到 200 字。 */
const ANNOUNCE_MAX_CHARS = 200;

/** 单条任务目标在播报里的最大字数（只说做什么，不复述整句需求）。 */
const GOAL_SPEAK_MAX = 16;

/** 单条结果摘要在合并播报里的最大字数，避免一条挤掉其它条。 */
const SUMMARY_SPEAK_MAX = 120;

/** 多任务合并时的条数上限：超过部分下一轮再播，保证一次说完。 */
const ANNOUNCE_MAX_TASKS = 4;

const REASON_TEXT = Object.freeze({
  approval_rejected: '你刚才没同意',
  approval_cancelled: '确认超时了',
  approval_record_missing: '确认记录丢了',
  budget_exceeded: '额度不够了',
  timed_out: '等太久超时了',
  timeout: '等太久超时了',
  cancelled: '被取消了',
  dependency_deadlock: '依赖卡住了',
  task_lease_lost: '执行中断了',
  task_missing: '任务记录丢了',
  parent_session_write_failed: '结果没存下来',
  recovery_uncertain_side_effects: '中途出错，结果不确定',
  recovery_side_effect_unknown: '中途出错，结果不确定',
});

const CN_NUMBERS = Object.freeze({
  2: '两',
  3: '三',
  4: '四',
  5: '五',
  6: '六',
  7: '七',
  8: '八',
  9: '九',
  10: '十',
});

/** 把错误码翻译成一句人话；未知码不外抛原始英文，统一说「出了点问题」。 */
function reasonText(errorCode) {
  const code = typeof errorCode === 'string' ? errorCode.trim() : '';
  if (!code) return '出了点问题';
  return REASON_TEXT[code] || '出了点问题';
}

function speakGoal(goal) {
  const text = String(goal || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return truncate(text, GOAL_SPEAK_MAX);
}

/** 去掉结尾重复标点，避免「…：结果。。」。 */
function trimEnd(text) {
  return String(text || '')
    .replace(/[\s。！？；、，,.;]+$/u, '')
    .trim();
}

function withPeriod(text) {
  const body = trimEnd(text);
  if (!body) return '';
  return `${body}。`;
}

/**
 * 单条任务的一句话。
 * 终态必须给「做完了 / 没查成 + 原因 / 取消 / 超时」；未终态给「还在查」。
 */
function sentenceFor(task) {
  if (!task || typeof task !== 'object') return '';
  const goal = speakGoal(task.goal);
  const prefix = goal ? `${goal}` : '这件事';
  const status = String(task.status || '');
  const summary =
    task.result && typeof task.result.summary === 'string'
      ? trimEnd(task.result.summary)
      : '';

  if (status === 'completed') {
    // goal 本身含动词（「查天气」），再加「查好了」会变成「查天气查好了」；用逗号断开更顺。
    if (summary) return `${prefix}，结果出来了：${truncate(summary, SUMMARY_SPEAK_MAX)}`;
    return `${prefix}已经做完了，结果我放在任务里了`;
  }
  if (status === 'failed') {
    return `${prefix}没查成，${reasonText(task.errorCode)}`;
  }
  if (status === 'timed_out') {
    return `${prefix}没查完，超时了`;
  }
  if (status === 'cancelled') {
    return `${prefix}已经取消了`;
  }
  if (status === 'waiting_approval') {
    return `${prefix}卡在等你确认，方便的时候说一声`;
  }
  if (status === 'recovery') {
    return `${prefix}正在恢复，稍等一下`;
  }
  // queued / accepted / running / retrying 以及缺状态：一律按「还在查」处理。
  return `${prefix}还在查，有结果我马上说`;
}

/**
 * 生成播报稿。空任务列表返回空串（调用方据此判失败，不播空白）。
 * 多条结果合并时加「有 N 件事：」，整体硬截断到 maxChars。
 */
function buildAnnouncement(taskList, { maxChars = ANNOUNCE_MAX_CHARS } = {}) {
  const list = (Array.isArray(taskList) ? taskList : []).filter(
    task => task && typeof task === 'object'
  );
  const sentences = list.map(sentenceFor).filter(Boolean).slice(0, ANNOUNCE_MAX_TASKS);
  if (!sentences.length) return '';

  if (sentences.length === 1) return withPeriod(truncate(sentences[0], maxChars));

  const count = CN_NUMBERS[sentences.length] || String(sentences.length);
  const merged = `有${count}件事：${sentences.join('；')}`;
  return withPeriod(truncate(merged, maxChars));
}

module.exports = {
  ANNOUNCE_MAX_CHARS,
  ANNOUNCE_MAX_TASKS,
  buildAnnouncement,
  reasonText,
  sentenceFor,
};
