/**
 * 桌面内置网页视图（主进程）：一个活动网页 + 严格隔离。
 *
 * 设计边界（与任务书 Bluebird-Desktop-Browser-Task 一一对应）：
 *  - 外部网页用独立 WebContentsView 加载：sandbox + contextIsolation + 无 Node +
 *    不挂应用 preload + 独立临时 session（persist 关闭，退出即丢），
 *    因此外部页面拿不到应用 IPC、desktop 桥接、工作区、模型密钥或本地后端。
 *  - 只有主窗口的渲染进程能下命令；IPC 入口在 main.js 里先校验 event.sender，
 *    本模块再做视图身份（viewId）+ 请求参数校验，迟到事件一律丢弃。
 *  - 只接受公开 http(s)：初始地址、重定向、后续导航、弹窗全部过同一道闸；
 *    拦非网页协议、应用自身 origin、本地/私网/保留地址与 metadata。
 *  - 独立会话默认拒绝权限请求、拦截下载和自动弹窗；
 *    「系统浏览器打开」只能由用户点击触发，主进程对地址重新校验。
 *  - 生命周期：视图绑定窗口；关闭/切会话/切文件预览/退出时释放；
 *    布局随右栏与窗口变化；被设置页/模态覆盖时隐藏原生视图让出焦点与点击区。
 *
 * 复用原则：借鉴 MiniMax browser-core 的「会话归属 + 代次拒绝迟到状态」思想，
 * 适配为单活动网页视图（不引入整包，不留 Agent 控制语义）。上游提交见 PR 描述。
 */

'use strict';

const { isPrivateAddress } = require('../server/model-adapter');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];
const MAX_URL_LENGTH = 2048;

/** 校验候选地址是否允许在内置网页视图加载。返回 { ok, url, reason }。 */
function validateWebUrl(raw, appOrigins) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_URL_LENGTH) {
    return { ok: false, reason: 'invalid_url' };
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch (_) {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'url_credentials' };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_HOST_SUFFIXES.some(s => hostname.endsWith(s))) {
    return { ok: false, reason: 'blocked_host' };
  }
  // 应用自身 origin（dev 的 localhost:8081 / 生产静态服务 127.0.0.1:*）一律拒绝，
  // 避免外部页面被指回应用本身、读取桌面桥接上下文。
  const origin = url.origin;
  if (Array.isArray(appOrigins) && appOrigins.some(item => {
    try { return new URL(item).origin === origin; } catch (_) { return false; }
  })) {
    return { ok: false, reason: 'app_origin' };
  }
  // 字面量 IP（IPv4/IPv6）直接判私网/保留；域名不在此处做 DNS 预解析，
  // 由 webRequest 的 onBeforeRequest 对解析后的目标 IP 再校验一层。
  if (isIpLiteral(hostname)) {
    let literal = hostname;
    if (literal.startsWith('::ffff:')) literal = literal.slice(7);
    try {
      if (isPrivateAddress(literal)) return { ok: false, reason: 'private_address' };
    } catch (_) {
      return { ok: false, reason: 'invalid_url' };
    }
  }
  return { ok: true, url: url.href, reason: null };
}

function isIpLiteral(hostname) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

/** 从 URL 取可读域名，失败时给安全占位。 */
function domainOf(raw) {
  try {
    return new URL(raw).hostname.replace(/^www\./i, '') || '未知站点';
  } catch (_) {
    return '未知站点';
  }
}

function emptyBounds() {
  return { x: 0, y: 0, width: 1, height: 1 };
}

function saneBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < 1 || height < 1 || width > 20000 || height > 20000) return null;
  if (x < -20000 || y < -20000 || x > 20000 || y > 20000) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/**
 * 创建网页预览管理器。
 *
 * @param {object} deps
 * @param {Electron.BrowserWindow} deps.window 主窗口（单窗口绑定）
 * @param {object} deps.electron electron 模块（注入便于测试）
 * @param {string[]} deps.appOrigins 应用自身 origin 列表（禁止回指）
 * @param {(payload:object)=>void} deps.emit 向主窗口渲染进程发状态事件
 */
function createWebPreviewManager({ window, electron, appOrigins = [], emit = () => {} }) {
  const { WebContentsView, session, shell } = electron;
  let active = null; // { id, view, webSession, url, title, domain, status, bounds, hidden }
  let nextId = 1;
  let disposed = false;
  // 域名 → 是否解析到私网。只缓存结论，避免每个子资源都触发 DNS 查询。
  const dnsVerdict = new Map();

  function stateOf(reason) {
    if (!active) return { active: false, viewId: null, reason: reason || null };
    return {
      active: true,
      viewId: active.id,
      url: active.url,
      title: active.title || active.domain,
      domain: active.domain,
      status: active.status,
      canGoBack: active.view.webContents.canGoBack(),
      hidden: active.hidden === true,
      reason: reason || null,
    };
  }

  function pushState(reason) {
    if (disposed) return;
    emit({ type: 'web-preview:state', payload: stateOf(reason) });
  }

  function destroyActive() {
    if (!active) return;
    const current = active;
    active = null;
    try {
      if (!window.isDestroyed()) window.contentView.removeChildView(current.view);
    } catch (_) { /* 窗口可能正在关闭 */ }
    try {
      current.view.webContents.close();
    } catch (_) { /* 已释放 */ }
    try {
      // 独立临时会话：卸载视图后清空存储，确保退出即丢、不留 cookie/cache。
      current.webSession.clearStorageData();
    } catch (_) { /* 清理失败不影响释放 */ }
    try {
      current.webSession = null;
    } catch (_) { /* ignore */ }
  }

  function applyBounds(view, bounds) {
    try {
      view.setBounds(bounds || emptyBounds());
    } catch (_) { /* 窗口尺寸变化瞬间可能失败，下一次布局会纠正 */ }
  }

  /** 打开一个新网页视图；同一时刻只允许一个活动视图。 */
  function open({ url, title, bounds }) {
    if (disposed || !window || window.isDestroyed()) return { ok: false, reason: 'no_window' };
    const checked = validateWebUrl(url, appOrigins);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    destroyActive();

    const id = nextId++;
    const partition = `web-preview-${id}-${Date.now()}`;
    const webSession = session.fromPartition(partition, { cache: false });
    const view = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // 关键：不挂应用 preload，外部网页拿不到桌面桥接；
        // webSecurity 保持默认（不允许网页读本地文件）。
        spellcheck: false,
        // 独立会话默认拒绝一切权限（摄像头/麦克风/通知/定位等）。
      },
    });

    active = {
      id,
      view,
      webSession,
      url: checked.url,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : '',
      domain: domainOf(checked.url),
      status: 'loading',
      bounds: saneBounds(bounds) || emptyBounds(),
      hidden: false,
    };

    // ---- 会话级策略：权限全拒、下载拦截、重定向与子资源再校验 ----
    webSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    webSession.setPermissionCheckHandler(() => false);
    webSession.on('will-download', event => event.preventDefault());

    // 统一拦截：初始地址、重定向、后续导航、子资源都过同一道闸。
    // 字面量私网/协议/应用自身同步判定；域名解析到私网则异步解析后取消请求。
    // 只对导航类请求做 DNS 解析（子资源同域，避免每个图片/脚本都查 DNS）。
    function decideRequest(details, callback) {
      const check = validateWebUrl(details.url, appOrigins);
      if (!check.ok) {
        if (details.resourceType === 'mainFrame') pushState('blocked');
        callback({ cancel: true });
        return;
      }
      let host = '';
      try { host = new URL(details.url).hostname.replace(/^\[|\]$/g, ''); } catch (_) { /* ignore */ }
      const isNavigation = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
      if (!host || isIpLiteral(host) || !isNavigation) {
        callback({ cancel: false });
        return;
      }
      if (dnsVerdict.has(host)) {
        callback({ cancel: dnsVerdict.get(host) === 'private' });
        return;
      }
      try {
        require('node:dns').lookup(host, { all: true }, (err, addresses) => {
          if (err || !Array.isArray(addresses)) {
            dnsVerdict.set(host, 'unknown');
            callback({ cancel: false }); // 解析失败依赖字面闸与渲染层导航守卫兜底
            return;
          }
          const privateHit = addresses.some(a => {
            try { return isPrivateAddress(a.address); } catch (_) { return false; }
          });
          dnsVerdict.set(host, privateHit ? 'private' : 'public');
          if (privateHit && details.resourceType === 'mainFrame') pushState('private_address');
          callback({ cancel: privateHit });
        });
      } catch (_) {
        callback({ cancel: false });
      }
    }
    webSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, decideRequest);
    webSession.webRequest.onBeforeRedirect({ urls: ['*://*/*'] }, details => {
      const check = validateWebUrl(details.redirectURL, appOrigins);
      if (!check.ok) {
        if (details.resourceType === 'mainFrame') pushState('blocked');
        return { cancel: true };
      }
      return { cancel: false };
    });

    const contents = view.webContents;
    // 弹窗/新窗口：一律拒绝，不给外部页面开子窗口的能力。
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // 外部页面自身的导航也要过闸（用户点了页面内链接）。
    contents.on('will-navigate', (event, target) => {
      const check = validateWebUrl(target, appOrigins);
      if (!check.ok) {
        event.preventDefault();
        pushState('blocked');
      }
    });
    contents.on('did-start-loading', () => {
      if (active && active.id === id) { active.status = 'loading'; pushState(); }
    });
    contents.on('did-finish-load', () => {
      if (active && active.id === id) {
        active.status = 'ready';
        active.url = contents.getURL();
        active.title = contents.getTitle() || active.title || active.domain;
        pushState();
      }
    });
    contents.on('did-fail-load', (_event, errorCode, errorDescription) => {
      if (active && active.id === id) {
        active.status = 'error';
        pushState(errorDescription || `error_${errorCode}`);
      }
    });
    // 外部页面不得打开开发者工具或触达应用菜单。
    contents.on('renderer-process-crashed', () => {
      if (active && active.id === id) { active.status = 'error'; pushState('crashed'); }
    });

    window.contentView.addChildView(view);
    applyBounds(view, active.bounds);
    try { contents.loadURL(checked.url); } catch (_) { /* 状态由 did-fail-load 反映 */ }
    pushState();
    return { ok: true, viewId: id, url: checked.url, domain: active.domain };
  }

  /** 布局同步：只有当前活动视图接受，迟到/越界参数忽略。 */
  function layout({ viewId, bounds }) {
    if (disposed || !active || active.id !== viewId) return false;
    const sane = saneBounds(bounds);
    if (!sane) return false;
    active.bounds = sane;
    applyBounds(active.view, sane);
    return true;
  }

  function back({ viewId }) {
    if (!active || active.id !== viewId) return false;
    try { active.view.webContents.goBack(); } catch (_) { return false; }
    return true;
  }

  function reload({ viewId }) {
    if (!active || active.id !== viewId) return false;
    try { active.view.webContents.reload(); } catch (_) { return false; }
    return true;
  }

  /** 用户点「在系统浏览器打开」：主进程重新校验地址，绝不使用页面内注入的地址。 */
  function openExternal({ viewId }) {
    if (!active || active.id !== viewId) return { ok: false, reason: 'not_active' };
    const checked = validateWebUrl(active.url, appOrigins);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    try {
      shell.openExternal(checked.url);
      return { ok: true };
    } catch (_) {
      return { ok: false, reason: 'open_external_failed' };
    }
  }

  /** 被设置页/应用内模态覆盖：隐藏原生视图，让出焦点与鼠标点击区域。 */
  function setHidden({ viewId, hidden }) {
    if (!active || active.id !== viewId) return false;
    active.hidden = hidden === true;
    try {
      if (active.hidden) {
        applyBounds(active.view, emptyBounds());
        active.view.setVisible(false);
      } else {
        active.view.setVisible(true);
        applyBounds(active.view, active.bounds);
      }
    } catch (_) { /* 视图可能已销毁 */ }
    pushState();
    return true;
  }

  /** 关闭：必须带当前视图身份，避免旧视图的迟到 close 误杀新视图。 */
  function close({ viewId }) {
    if (!active || active.id !== viewId) return false;
    destroyActive();
    pushState();
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    destroyActive();
  }

  return {
    open,
    layout,
    back,
    reload,
    close,
    openExternal,
    setHidden,
    dispose,
    state: () => stateOf(),
    // 供测试断言隔离配置与当前 id，不参与 IPC。
    _internals: { validateWebUrl, domainOf, saneBounds, active: () => active },
  };
}

module.exports = {
  validateWebUrl,
  domainOf,
  saneBounds,
  createWebPreviewManager,
};
