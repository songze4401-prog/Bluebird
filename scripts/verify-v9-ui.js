#!/usr/bin/env node
/* global __dirname */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ACCEPTANCE_FILE = path.join(ROOT, 'app/v9/acceptance-manifest.json');
const REPORT_DIR = path.join(ROOT, 'artifacts/v9-verification');
const REPORT_FILE = path.join(REPORT_DIR, 'latest.json');
const TOOLS = {
  jest: path.join(ROOT, 'node_modules/jest/bin/jest.js'),
  typescript: path.join(ROOT, 'node_modules/typescript/bin/tsc'),
  eslint: path.join(ROOT, 'node_modules/eslint/bin/eslint.js'),
};

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function runCommand(name, args) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [TOOLS[name], ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DEEPSEEK_API_KEY: '', BLUEBIRD_MONITORING: '0' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = String(result.stdout || '');
  const stderr = String(result.stderr || '');
  return {
    name,
    command: [process.execPath, TOOLS[name], ...args].join(' '),
    ok: result.status === 0,
    exitCode: result.status,
    durationMs: Date.now() - started,
    error: result.error ? String(result.error.message || result.error) : null,
    outputTail: result.status === 0 ? '' : `${stdout}\n${stderr}`.slice(-4000),
  };
}

function discoverTests() {
  return fs.readdirSync(path.join(ROOT, 'tests/unit'))
    .filter((name) => /^ui-v9-rebuild-.*\.test\.[jt]sx?$/.test(name))
    .sort()
    .map((name) => path.join('tests/unit', name));
}

function collectAcceptanceResults(jestReport) {
  const observed = new Map();
  for (const suite of jestReport?.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      const match = String(assertion.fullName || assertion.title || '').match(/acceptance:([a-z0-9.-]+)/i);
      if (!match) continue;
      const id = match[1];
      const entries = observed.get(id) ?? [];
      entries.push({
        status: assertion.status,
        durationMs: assertion.duration ?? null,
        file: suite.name ? path.relative(ROOT, suite.name) : null,
        failure: (assertion.failureMessages?.[0] ?? '').slice(0, 1200),
      });
      observed.set(id, entries);
    }
  }
  return observed;
}

function evaluateChecklist(manifest, observed) {
  const checks = [];
  for (const [type, list] of [['card', manifest.cards], ['function', manifest.functions]]) {
    for (const item of list) {
      const matches = observed.get(item.id) ?? [];
      const status = matches.length === 0
        ? 'missing'
        : matches.length > 1
          ? 'duplicate'
          : matches[0].status === 'passed'
            ? 'passed'
            : 'failed';
      checks.push({
        type,
        id: item.id,
        pageId: item.pageId,
        label: item.label,
        overlayId: item.overlayId ?? null,
        status,
        matchCount: matches.length,
        durationMs: matches[0]?.durationMs ?? null,
        file: matches[0]?.file ?? null,
        failure: matches[0]?.failure ?? null,
      });
    }
  }

  const expectedIds = new Set(checks.map((check) => check.id));
  const unexpectedChecks = [...observed.keys()].filter((id) => !expectedIds.has(id)).sort();
  const count = (status) => checks.filter((check) => check.status === status).length;
  return {
    checks,
    unexpectedChecks,
    summary: {
      total: checks.length,
      passed: count('passed'),
      failed: count('failed'),
      missing: count('missing'),
      duplicate: count('duplicate'),
      cards: checks.filter((check) => check.type === 'card').length,
      functions: checks.filter((check) => check.type === 'function').length,
    },
  };
}

function validateManifest(manifest) {
  const errors = [];
  if (manifest?.schemaVersion !== 1) errors.push('acceptance-manifest.json schemaVersion 必须为 1');
  if (!Array.isArray(manifest?.cards) || !Array.isArray(manifest?.functions)) {
    errors.push('acceptance-manifest.json 必须包含 cards 与 functions 数组');
    return errors;
  }
  const ids = [...manifest.cards, ...manifest.functions].map((item) => item?.id);
  if (ids.some((id) => typeof id !== 'string' || !id)) errors.push('检查项 ID 不能为空');
  if (new Set(ids).size !== ids.length) errors.push('检查项 ID 存在重复');
  for (const card of manifest.cards) {
    if (!card.testIDs?.length && !card.testIDPrefix) errors.push(`卡片 ${card.id} 缺少运行时选择器`);
  }
  for (const fn of manifest.functions) {
    if (!fn.handler) errors.push(`功能 ${fn.id} 缺少 handler`);
  }
  return errors;
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(ACCEPTANCE_FILE, 'utf8'));
  const manifestErrors = validateManifest(manifest);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-v9-verify-'));
  const jestJson = path.join(tempDir, 'jest.json');
  const testFiles = discoverTests();
  const commands = [];

  commands.push(runCommand('jest', [
    ...testFiles, '--runInBand', '--silent', '--json', `--outputFile=${jestJson}`,
    '--modulePathIgnorePatterns=<rootDir>/artifacts/',
  ]));
  commands.push(runCommand('typescript', ['-p', 'tsconfig.v9.json']));
  commands.push(runCommand('eslint', [
    'app/v9', ...testFiles, 'scripts/verify-v9-ui.js',
  ]));

  let jestReport = null;
  let jestParseError = null;
  try {
    jestReport = JSON.parse(fs.readFileSync(jestJson, 'utf8'));
  } catch (error) {
    jestParseError = String(error.message || error);
  }

  const observed = collectAcceptanceResults(jestReport);
  const checklist = evaluateChecklist(manifest, observed);
  const regression = jestReport ? {
    ok: jestReport.success === true,
    suites: jestReport.numTotalTestSuites,
    passedSuites: jestReport.numPassedTestSuites,
    failedSuites: jestReport.numFailedTestSuites,
    tests: jestReport.numTotalTests,
    passedTests: jestReport.numPassedTests,
    failedTests: jestReport.numFailedTests,
    pendingTests: jestReport.numPendingTests,
  } : { ok: false, parseError: jestParseError };

  const staticOk = commands.filter((command) => command.name !== 'jest').every((command) => command.ok);
  const checklistOk = checklist.summary.failed === 0 &&
    checklist.summary.missing === 0 &&
    checklist.summary.duplicate === 0 &&
    checklist.unexpectedChecks.length === 0;
  const overallOk = manifestErrors.length === 0 && regression.ok && staticOk && checklistOk;

  const report = {
    generatedAt: new Date().toISOString(),
    overall: overallOk ? 'passed' : 'failed',
    summary: {
      cards: `${checklist.summary.cards - checklist.checks.filter((check) => check.type === 'card' && check.status !== 'passed').length}/${checklist.summary.cards}`,
      functions: `${checklist.summary.functions - checklist.checks.filter((check) => check.type === 'function' && check.status !== 'passed').length}/${checklist.summary.functions}`,
      checklist: checklist.summary,
      regression,
      typescript: commands.find((command) => command.name === 'typescript')?.ok ?? false,
      eslint: commands.find((command) => command.name === 'eslint')?.ok ?? false,
    },
    source: {
      acceptanceManifest: path.relative(ROOT, ACCEPTANCE_FILE),
      acceptanceManifestSha256: sha256(ACCEPTANCE_FILE),
      uiManifest: 'app/v9/ui-manifest.ts',
      uiManifestSha256: sha256(path.join(ROOT, 'app/v9/ui-manifest.ts')),
      frozenHtml: manifest.sourceHtml ?? 'artifacts/v9-freeze/reference/bluebird-main-v9-polish.html',
      frozenHtmlSha256: sha256(path.join(ROOT, manifest.sourceHtml ?? 'artifacts/v9-freeze/reference/bluebird-main-v9-polish.html')),
    },
    manifestErrors,
    unexpectedChecks: checklist.unexpectedChecks,
    checks: checklist.checks,
    commands,
  };

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`);
  fs.rmSync(tempDir, { recursive: true, force: true });

  process.stdout.write(`v9 自动验收：${overallOk ? '通过' : '失败'}\n`);
  process.stdout.write(`卡片 ${report.summary.cards}，功能 ${report.summary.functions}\n`);
  process.stdout.write(`Jest ${regression.passedTests ?? 0}/${regression.tests ?? 0}，TypeScript ${report.summary.typescript ? '通过' : '失败'}，ESLint ${report.summary.eslint ? '通过' : '失败'}\n`);
  process.stdout.write(`报告：${path.relative(ROOT, REPORT_FILE)}\n`);

  const failures = checklist.checks.filter((check) => check.status !== 'passed');
  for (const check of failures) {
    process.stdout.write(`${check.status.toUpperCase()} ${check.id} ${check.label}\n`);
  }
  for (const id of checklist.unexpectedChecks) process.stdout.write(`UNEXPECTED ${id}\n`);
  for (const error of manifestErrors) process.stdout.write(`MANIFEST ${error}\n`);
  for (const command of commands.filter((item) => !item.ok)) {
    process.stdout.write(`${command.name.toUpperCase()} 失败，退出码 ${command.exitCode}\n`);
  }

  process.exitCode = overallOk ? 0 : 1;
}

if (require.main === module) main();

module.exports = {
  collectAcceptanceResults,
  evaluateChecklist,
  validateManifest,
};
