'use strict';

/**
 * P3 镜头切分采样。
 *
 * 均匀抽帧对长镜头、慢动作足够，但镜头切换密集的片段会把帧浪费在同一场景。
 * 有镜头边界时改为「每个镜头取中点」，镜头数超过帧数上限则按时间顺序均匀挑选。
 * 任何异常都退回均匀抽帧（由调用方决定），这里只做确定性计算。
 */

function normalizeScenes(scenes, durationSec) {
  const list = Array.isArray(scenes) ? scenes : [];
  const limit = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;
  const out = [];
  for (const raw of list) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) continue;
    if (limit !== null && value >= limit) continue;
    out.push(Number(value.toFixed(3)));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * 按镜头边界生成采样时间点（镜头中点）。
 *
 * @param {number[]} scenes 镜头切换时间点（秒）
 * @param {number} durationSec 视频总时长
 * @returns {number[]} 升序时间点，最多 maxFrames 个；无有效镜头返回 []
 */
function shotTimestamps(scenes, durationSec, { maxFrames = 48, minShotSec = 0.5 } = {}) {
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return [];

  const cleaned = normalizeScenes(scenes, duration);
  // 没有任何边界信息时返回空数组：调用方应退回均匀抽帧，而不是把整片当一个镜头只取一帧
  if (!cleaned.length) return [];

  const bounds = [0, ...cleaned, duration];
  const midpoints = [];
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const from = bounds[i];
    const to = bounds[i + 1];
    if (to - from < minShotSec) continue;
    midpoints.push(Number(((from + to) / 2).toFixed(3)));
  }
  if (!midpoints.length) return [];

  const limit = Math.max(1, maxFrames);
  if (midpoints.length <= limit) return midpoints;

  // 镜头数超过上限：按原始顺序等间隔挑选，保留全片覆盖
  const picked = [];
  const step = midpoints.length / limit;
  for (let i = 0; i < limit; i += 1) {
    picked.push(midpoints[Math.min(midpoints.length - 1, Math.floor(i * step))]);
  }
  return [...new Set(picked)].sort((a, b) => a - b);
}

module.exports = { normalizeScenes, shotTimestamps };
