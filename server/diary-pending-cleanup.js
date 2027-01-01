'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');
const { getInstanceUserId } = require('./user-scope');
const memory = require('./memory');

// Shared with diary file cleanup, excluded from backup. Different filename
// prefix keeps the two replay handlers independent.
const dir = path.join(DATA_DIR, 'diary-cleanup');
const nameOf = job => 'pending-' + createHash('sha256').update(JSON.stringify(job)).digest('hex') + '.json';

function apply(job) {
  return memory.clearSessionMemories(job.sessionId, job.userId, {
    diaryPendingOnly: true, pendingIds: job.ids,
  });
}

// Session deletion is already committed. Never signal that it failed.
// Capture exact IDs so retry cannot remove later entries in a reused session.
async function cleanup(sessionId, userId) {
  const job = { sessionId, userId, ids: [] };
  try {
    await memory.clearSessionMemories(sessionId, userId, { diaryPendingOnly: true });
    return {};
  } catch {
    console.error('Diary pending memory cleanup failed');
    try {
      job.ids = memory.getPendingMemoriesForUser(userId)
        .filter(m => m.pendingReason === 'diary_preference' &&
          m.contributions.some(c => c.sessionId === sessionId))
        .map(m => m.id);
      if (!job.ids.length) return { diaryCleanup: 'failed' };
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomicSync(path.join(dir, nameOf(job)), JSON.stringify(job));
      return { diaryCleanup: 'pending' };
    } catch {
      return { diaryCleanup: 'failed' };
    }
  }
}

async function retry() {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^pending-[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const job = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (name !== nameOf(job) || job.userId !== getInstanceUserId() || !Array.isArray(job.ids)) continue;
      await apply(job);
      fs.unlinkSync(file);
    } catch {
      console.error('Diary pending cleanup still pending');
    }
  }
}

module.exports = { cleanup, retry };
