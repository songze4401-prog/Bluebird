/* global process */
/**
 * P1 问答核心（不含音频）：检索、时间提示、引用核对、修复重试。
 * 模型请求用注入桩；不触网、不依赖 ffmpeg。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-answer-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';

const answer = require('../server/video/answer');
const { ModelCallError } = require('../server/model-adapter');

const TIMELINE = [
  { start: 0, end: 6, text: '镜头对着空荡的街道，远处有一辆车驶过', confidence: 0.6 },
  { start: 12, end: 18, text: '一个人走到桌边拿起杯子喝水', confidence: 0.9 },
  { start: 24, end: 30, text: '两人在画面右侧交谈，随后离开', confidence: 0.7 },
  { start: 40, end: 46, text: '镜头切到窗外，下起了雨', confidence: 0.8 },
];

function completion(content, model = 'stub-ask') {
  return {
    model,
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
}

test('中文分词与时间提示解析', () => {
  assert.ok(answer.terms('有人拿起杯子').has('杯子'));

  assert.deepEqual(answer.parseTimeHints('第30秒发生了什么'), [30]);
  assert.deepEqual(answer.parseTimeHints('1分20秒处'), [20, 80]);
  assert.deepEqual(answer.parseTimeHints('01:20 的位置'), [80]);
  assert.deepEqual(answer.parseTimeHints('99秒', 60), []);

  assert.equal(answer.isSummaryIntent('视频整体讲了什么'), true);
  assert.equal(answer.isSummaryIntent('谁拿起了杯子'), false);
});

test('按文本命中检索窗口，零命中返回空数组', () => {
  const hit = answer.retrieveWindows(TIMELINE, '谁拿起了杯子');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].start, 12);

  assert.deepEqual(answer.retrieveWindows(TIMELINE, '有没有出现一只猫'), []);
});

test('总结意图均匀取样，时间提示优先取邻近窗口', () => {
  const summary = answer.retrieveWindows(TIMELINE, '视频整体讲了什么', { limit: 2 });
  assert.equal(summary.length, 2);
  assert.ok(summary[0].start < summary[1].start);

  const near = answer.retrieveWindows(TIMELINE, '第42秒', { limit: 2, durationSec: 60 });
  assert.ok(near.some(item => item.start === 40));
  assert.ok(near.every(item => Math.abs(item.start - 42) <= 8));
});

test('引用核对：命中窗口收敛为原始时间，编造与重复条目被丢弃', () => {
  const windows = answer.retrieveWindows(TIMELINE, '拿起杯子');
  const citations = answer.validateCitations(
    [
      { start: 12.2, end: 17.4 },
      { start: 100, end: 110 },
      { start: 12, end: 18 },
      { start: 'x', end: 3 },
    ],
    windows
  );
  assert.equal(citations.length, 1);
  assert.deepEqual(citations[0], { start: 12, end: 18, text: TIMELINE[1].text });
});

test('零命中时不调用模型，直接给出可核对的无结果回答', async () => {
  let calls = 0;
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '视频里有熊猫吗',
    request: async () => {
      calls += 1;
      return completion('{"answer":"有","citations":[]}');
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.answer, answer.NO_MATCH_ANSWER);
  assert.deepEqual(result.citations, []);
  assert.equal(result.verified, true);
  assert.equal(result.model, null);
});

test('合法引用：答案与引用一起返回，窗口按时间段送进提示词', async () => {
  let seen = null;
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '谁拿起了杯子',
    durationSec: 60,
    request: async payload => {
      seen = payload;
      return completion(
        '{"answer":"第 12 到 18 秒，一个人走到桌边拿起杯子喝水。","citations":[{"start":12,"end":18}]}'
      );
    },
  });

  assert.equal(seen.wantVision, false);
  assert.equal(seen.monitoringKind, 'video_ask');
  const userText = seen.messages[1].content;
  assert.ok(userText.includes('12.0-18.0 秒'));
  assert.ok(userText.includes('谁拿起了杯子'));

  assert.equal(result.verified, true);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].start, 12);
  assert.equal(result.windows.length, 1);
  assert.deepEqual(result.usage, { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
});

test('引用不合法时做一次只修引用的重试', async () => {
  let calls = 0;
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '谁拿起了杯子',
    request: async () => {
      calls += 1;
      if (calls === 1) {
        return completion('{"answer":"有人拿起杯子。","citations":[{"start":3,"end":9}]}');
      }
      return completion('{"answer":"有人拿起杯子。","citations":[{"start":12,"end":18}]}');
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.verified, true);
  assert.equal(result.citations[0].start, 12);
});

test('重试后仍无合法引用：保留答案但标记未核实，不伪造引用', async () => {
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '谁拿起了杯子',
    request: async () => completion('{"answer":"有人拿起杯子。","citations":[{"start":3,"end":9}]}'),
  });
  assert.equal(result.verified, false);
  assert.deepEqual(result.citations, []);
  assert.equal(result.answer, '有人拿起杯子。');
});

test('引用修复轮自身失败时降级为未核实，不让整个追问失败', async () => {
  let calls = 0;
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '谁拿起了杯子',
    request: async () => {
      calls += 1;
      if (calls === 1) {
        return completion('{"answer":"有人拿起了杯子。","citations":[{"start":3,"end":9}]}');
      }
      throw new ModelCallError('server', '500');
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.verified, false);
  assert.deepEqual(result.citations, []);
  assert.equal(result.answer, '有人拿起了杯子。');
});

test('模型返回非 JSON 时明确失败，不返回空答案', async () => {
  await assert.rejects(
    () =>
      answer.answerQuestion({
        timeline: TIMELINE,
        question: '谁拿起了杯子',
        request: async () => completion('我觉得是第 12 秒。'),
      }),
    error => error.code === 'video_model_invalid_json' && error.status === 502
  );
});

test('瞬态错误退避重试一次后成功', async () => {
  let calls = 0;
  const result = await answer.answerQuestion({
    timeline: TIMELINE,
    question: '谁拿起了杯子',
    wait: async () => {},
    request: async () => {
      calls += 1;
      if (calls === 1) throw new ModelCallError('rate_limit', '429');
      return completion('{"answer":"有人拿起杯子。","citations":[{"start":12,"end":18}]}');
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.verified, true);
});

test('空问题与超长问题在调用模型前被拒绝', async () => {
  await assert.rejects(
    () => answer.answerQuestion({ timeline: TIMELINE, question: '  ' }),
    error => error.code === 'video_question_invalid' && error.status === 400
  );
  await assert.rejects(
    () => answer.answerQuestion({ timeline: TIMELINE, question: 'x'.repeat(600) }),
    error => error.code === 'video_question_invalid' && error.status === 400
  );
});
