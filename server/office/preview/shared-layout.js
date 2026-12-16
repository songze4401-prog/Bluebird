/* global module, process */
/**
 * 阶段 6D1：生产默认重型排版资源（引擎 + runner）的单实例持有者。
 *
 * 分页预览与 PDF 生成必须共用同一个 runner：两者都通过 runner.open 申请
 * max=1 的转换槽。各自 new 一个 runner 会形成两个互不知情的进程槽。
 *
 * 测试注入仍由调用方控制：office-preview-service 传入 engine 时继续创建私有
 * runner；office-pdf-6d1 传入 runner 时直接使用该 runner。只有生产默认路径
 * 才惰性创建共享资源，没有请求时不启动任何外部进程。
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../../data-dir');
const {
  resolveSoffice,
  resolveFontsDir,
  createLibreOfficeEngine,
} = require('./libreoffice');
const { createPreviewRunner, DEFAULT_TIMEOUT_MS } = require('./runner');

const DEFAULT_CACHE_DIR = path.join(DATA_DIR, 'cache', 'office-preview');
const DEFAULT_MAX_PIXELS = 6000000;

let shared = null;

function buildResource(options = {}) {
  const rootDir = options.cacheDir ? path.resolve(options.cacheDir) : DEFAULT_CACHE_DIR;
  const workRoot = options.workRoot ? path.resolve(options.workRoot) : path.join(rootDir, 'work');
  fs.mkdirSync(workRoot, { recursive: true });
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxPixels =
    Number.isFinite(options.maxPixels) && options.maxPixels > 0
      ? options.maxPixels
      : DEFAULT_MAX_PIXELS;
  const sofficePath = options.sofficePath || resolveSoffice({});
  const fontsDir = options.fontsDir || resolveFontsDir(sofficePath, options);
  const engine =
    options.engine ||
    createLibreOfficeEngine({
      workRoot,
      sofficePath,
      fontsDir,
      timeoutMs,
      profileTemplateDir: options.profileTemplateDir || null,
    });
  const runner =
    options.runner ||
    createPreviewRunner({
      engine,
      maxConcurrent: 1,
      timeoutMs,
      workRoot,
      maxPixels,
      staleJobMs: options.staleJobMs,
      sweepOnStart: options.sweepOnStart !== false,
    });
  return { engine, runner, workRoot };
}

/**
 * 取得生产共享排版资源。只在首次真正需要排版时调用；后续预览/生成复用同一 runner。
 */
function getSharedLayoutResource(options = {}) {
  if (!shared) shared = buildResource(options);
  return shared;
}

function setSharedLayoutResourceForTests(resource) {
  shared = resource || null;
}

function resetSharedLayoutResourceForTests() {
  shared = null;
}

function hasSharedLayoutResource() {
  return shared !== null;
}

module.exports = {
  DEFAULT_CACHE_DIR,
  DEFAULT_MAX_PIXELS,
  getSharedLayoutResource,
  setSharedLayoutResourceForTests,
  resetSharedLayoutResourceForTests,
  hasSharedLayoutResource,
};
