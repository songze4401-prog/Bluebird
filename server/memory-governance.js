'use strict';

const { memoryCore } = require('./memory-core');
const { assertion, canonical } = require('./memory-assertion');
const { isEffectiveAt } = require('./memory-lifecycle');
const { mergeContributions } = require('./memory-extraction');
const { tombstoneBlocksCandidate } = require('./memory-tombstones');
const sessions = require('./sessions');

const eligible = new Set(['diary_preference', 'user_save_intent_required',
  'single_preference_candidate', 'low_confidence_candidate']);
const day = 86400000;

function evidence(owner, row, end) {
  const days = new Set();
  let explicit = false;
  for (const c of row.contributions || []) {
    if (!c.messageId || !c.sessionId || !sessions.getSessionForUser(c.sessionId, owner)) continue;
    const matches = sessions.getMessages(c.sessionId).filter(m => m.id === c.messageId);
    const m = matches[0];
    if (matches.length !== 1 || m.role !== 'user') continue;
    const at = Date.parse(m.createdAt);
    if (!Number.isFinite(at) || at >= end || at < end - 30 * day) continue;
    const claim = assertion(m.content);
    if (!claim || claim.type !== row.type || canonical(claim.text) !== canonical(row.content) ||
        !c.sourceQuote || !m.content.includes(c.sourceQuote)) continue;
    if (tombstoneBlocksCandidate(memoryCore().getTombstones(), { ...row, contributions: [c] },
      { mode: 'user', userId: owner, sessionId: c.sessionId })) continue;
    days.add(Math.floor((at + 8 * 3600000) / day));
    explicit ||= claim.explicit;
  }
  return { days, explicit };
}

// Positive and negative preferences for the same subject must stay unresolved.
// A different device or work-language claim also needs conflict resolution.
function subject(text) {
  return canonical(text).replace(/^我(?:平时|一直|通常)?(?:不?喜欢|偏好|习惯)/, '')
    .replace(/^(我的(?:手机|工作语言|开发环境|常用设备)是).+$/, '$1');
}

async function govern(owner, end) {
  const core = memoryCore();
  if (!owner || !core.memoryEnabled) return;
  return core.enqueueWrite(async () => {
    const next = core.getMemoryList().map(item => ({ ...item }));
    const rows = next.filter(r => r.userId === owner);
    const changes = [];
    const at = new Date().toISOString();
    function change(row, status, reason) {
      const action = status === 'active' ? 'reinforce' : 'archive';
      changes.push({ id: row.id, from: row.status, to: status, reason, action });
      row.lastDecision = { action, reason, at, actor: 'maintenance', sourceType: 'user' };
      row.status = status;
      row.updatedAt = at;
      if (status === 'archived') {
        row.archivedReason = reason;
        row.validTo = at;
      } else {
        delete row.pendingAt;
        delete row.pendingReason;
      }
    }
    const groups = new Map();
    for (const row of rows) {
      if (row.status !== 'pending' || !eligible.has(row.pendingReason) ||
          row.pendingMutation || row.pendingTargetId || row.eventAt || row.condition ||
          row.validTo || Date.parse(row.validFrom) > Date.now() ||
          !['agent_observed', 'user_asserted'].includes(row.provenance)) continue;
      const key = JSON.stringify([row.type, canonical(row.content)]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      const [row, ...duplicates] = group;
      const others = rows.filter(r => !group.includes(r) && r.type === row.type);
      const same = others.find(r => isEffectiveAt(r, Date.now()) && r.status === 'active' && !r.condition && !r.validTo &&
        !r.eventAt && canonical(r.content) === canonical(row.content));
      const target = same || row;
      const newest = Math.max(...group.map(r => Date.parse(r.updatedAt || r.createdAt)));
      for (const duplicate of same ? group : duplicates) {
        target.contributions = mergeContributions(target.contributions || [], duplicate.contributions || []);
        change(duplicate, 'archived', 'duplicate_observation');
      }
      if (same) {
        same.updatedAt = at;
        continue;
      }
      const { days, explicit } = evidence(owner, row, end);
      const blocked = others.some(r => subject(r.content) === subject(row.content) &&
        r.lastDecision?.reason !== 'duplicate_observation');
      if (!blocked && (explicit || days.size >= 2)) {
        change(row, 'active', explicit ? 'explicit_user_confirmation' : 'independent_days');
      } else if (!days.size && newest < end - 30 * day) {
        change(row, 'archived', 'stale_observation');
      }
    }
    if (!changes.length) return;
    await core.saveMemories(next);
    core.setMemoryList(next);
    core.refreshDerivedMemoryIndex('maintenance');
    for (const change of changes) core.logLifecycleEvent(change);
  });
}

module.exports = { govern };
