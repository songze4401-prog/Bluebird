/* global require, process, console */
/**
 * 桌面内置网页视图：地址安全闸与视图身份测试（纯逻辑，不启动 Electron）。
 *
 * 覆盖任务书第 2–4 节的可测部分：
 *   - 只接受公开 http(s)；拦非网页协议、用户凭据、保留主机名/后缀；
 *   - 拦字面量 IPv4/IPv6 私网与保留地址、云 metadata；
 *   - 拦应用自身 origin（dev/prod），避免外部页面回指应用读桌面桥接；
 *   - 域名/坐标归一化；布局参数边界；
 *   - 视图身份：迟到/越界的 viewId 不得操作当前视图（通过 manager 的假 electron 注入）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-web-preview-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_API_TOKEN = 'web-preview-test-token';

const {
  validateWebUrl,
  domainOf,
  saneBounds,
  createWebPreviewManager,
} = require('../desktop/web-preview');
const { extractWebSources } = require('../server/agents/web-sources');

const APP_ORIGINS = ['http://localhost:8081', 'http://127.0.0.1:51234'];

let passed = 0;
let failed = 0;
function check(name, ok, extra = '') {
  if (ok) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function main() {
  // ---- 公开地址放行 ----
  for (const url of [
    'https://example.com/',
    'http://news.example.org/a?b=1',
    'https://github.com/songze4401-prog/Bluebird',
    'https://8.8.8.8/',
  ]) {
    check(`放行 ${url}`, validateWebUrl(url, APP_ORIGINS).ok === true, JSON.stringify(validateWebUrl(url, APP_ORIGINS)));
  }

  // ---- 协议与凭据 ----
  check('拒绝 file 协议', validateWebUrl('file:///C:/secret', APP_ORIGINS).reason === 'unsupported_protocol');
  check('拒绝 javascript 协议', validateWebUrl('javascript:alert(1)', APP_ORIGINS).reason === 'unsupported_protocol');
  check('拒绝 data 协议', validateWebUrl('data:text/html,x', APP_ORIGINS).reason === 'unsupported_protocol');
  check('拒绝带凭据 URL', validateWebUrl('https://user:pass@example.com/', APP_ORIGINS).reason === 'url_credentials');
  check('拒绝空地址', validateWebUrl('   ', APP_ORIGINS).reason === 'invalid_url');
  check('拒绝超长地址', validateWebUrl('https://example.com/' + 'a'.repeat(3000), APP_ORIGINS).reason === 'invalid_url');

  // ---- 保留主机名/后缀 ----
  check('拒绝 localhost', validateWebUrl('http://localhost/x', APP_ORIGINS).reason === 'blocked_host');
  check('拒绝 *.local', validateWebUrl('http://printer.local/', APP_ORIGINS).reason === 'blocked_host');
  check('拒绝 metadata', validateWebUrl('http://metadata.google.internal/', APP_ORIGINS).reason === 'blocked_host');

  // ---- 字面量私网/保留 ----
  check('拒绝 127.0.0.1', validateWebUrl('http://127.0.0.1/x', APP_ORIGINS).reason === 'private_address');
  check('拒绝 192.168.1.1', validateWebUrl('http://192.168.1.1/', APP_ORIGINS).reason === 'private_address');
  check('拒绝 10.0.0.1', validateWebUrl('http://10.0.0.1/', APP_ORIGINS).reason === 'private_address');
  check('拒绝 169.254.169.254', validateWebUrl('http://169.254.169.254/', APP_ORIGINS).reason === 'private_address');
  check('拒绝 ::1', validateWebUrl('http://[::1]/', APP_ORIGINS).reason === 'private_address');

  // ---- 应用自身 origin ----
  check('拒绝 dev origin', validateWebUrl('http://localhost:8081/chat', APP_ORIGINS).reason === 'app_origin' || validateWebUrl('http://localhost:8081/chat', APP_ORIGINS).reason === 'blocked_host');
  check('拒绝 prod 静态服务', validateWebUrl('http://127.0.0.1:51234/', APP_ORIGINS).reason === 'app_origin' || validateWebUrl('http://127.0.0.1:51234/', APP_ORIGINS).reason === 'private_address');

  // ---- 归一化与坐标边界 ----
  check('域名去 www', domainOf('https://www.example.com/a') === 'example.com', domainOf('https://www.example.com/a'));
  check('非法域名占位', domainOf('not a url') === '未知站点');
  check('合法坐标', saneBounds({ x: 10, y: 40, width: 400, height: 600 }) !== null);
  check('拒绝零宽坐标', saneBounds({ x: 0, y: 0, width: 0, height: 600 }) === null);
  check('拒绝 NaN 坐标', saneBounds({ x: NaN, y: 0, width: 400, height: 600 }) === null);
  check('拒绝超大坐标', saneBounds({ x: 0, y: 0, width: 99999, height: 600 }) === null);

  // ---- 视图身份：假 electron 注入，验证迟到命令被拒绝 ----
  const events = [];
  const fakeContents = {
    on: () => {},
    setWindowOpenHandler: () => {},
    canGoBack: () => false,
    getURL: () => 'https://example.com/',
    getTitle: () => 'Example',
    loadURL: () => {},
    goBack: () => { events.push('back'); },
    reload: () => { events.push('reload'); },
    close: () => {},
  };
  const fakeView = {
    webContents: fakeContents,
    setBounds: () => {},
    setVisible: () => {},
  };
  const fakeElectron = {
    WebContentsView: class { constructor() { return fakeView; } },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: () => {},
        webRequest: { onBeforeRequest: () => {}, onBeforeRedirect: () => {} },
        clearStorageData: () => {},
      }),
    },
    shell: { openExternal: () => { events.push('external'); } },
    app: {},
  };
  const fakeWindow = {
    isDestroyed: () => false,
    contentView: { addChildView: () => {}, removeChildView: () => {} },
    webContents: { send: () => {} },
  };
  const manager = createWebPreviewManager({
    window: fakeWindow,
    electron: fakeElectron,
    appOrigins: APP_ORIGINS,
  });

  const open1 = manager.open({ url: 'https://example.com/', title: 'Example', bounds: saneBounds({ x: 0, y: 40, width: 400, height: 600 }) });
  check('打开返回 ok', open1.ok === true, JSON.stringify(open1));
  const id1 = open1.viewId;
  check('back 对当前视图生效', manager.back({ viewId: id1 }) === true && events.includes('back'));
  check('reload 对当前视图生效', manager.reload({ viewId: id1 }) === true && events.includes('reload'));
  check('迟到/伪造 viewId 的 back 被拒绝', manager.back({ viewId: id1 + 99 }) === false);
  check('伪造 viewId 的 layout 被拒绝', manager.layout({ viewId: id1 + 99, bounds: saneBounds({ x: 0, y: 0, width: 10, height: 10 }) }) === false);
  check('伪造 viewId 的 close 被拒绝', manager.close({ viewId: id1 + 99 }) === false && manager._internals.active() !== null);
  check('系统浏览器打开当前地址', manager.openExternal({ viewId: id1 }).ok === true && events.includes('external'));

  // 打开第二个视图：旧 id 全部失效
  const open2 = manager.open({ url: 'https://example.org/', title: 'Example2', bounds: saneBounds({ x: 0, y: 40, width: 400, height: 600 }) });
  check('打开第二个视图成功', open2.ok === true && open2.viewId !== id1);
  check('旧视图 id 的 close 被拒绝', manager.close({ viewId: id1 }) === false);
  check('当前视图 id 的 back 生效', manager.back({ viewId: open2.viewId }) === true);
  manager.close({ viewId: open2.viewId });
  check('关闭后活动视图为空', manager._internals.active() === null);
  manager.dispose();

  // ---- 后端结构化出处收集 ----
  const sources = [];
  extractWebSources('web_search', {
    ok: true,
    results: [
      { title: 'AI 新闻', url: 'https://news.example.com/a' },
      { title: '重复', url: 'https://news.example.com/a' },
      { title: '私网', url: 'http://127.0.0.1/x' },
      { title: '非网页', url: 'file:///C:/x' },
    ],
  }, sources);
  check('出处只收公开 http(s) 且去重', sources.length === 1 && sources[0].title === 'AI 新闻', JSON.stringify(sources));
  const fetched = [];
  extractWebSources('web_fetch', { ok: true, url: 'https://docs.example.org/b', title: '文档' }, fetched);
  check('web_fetch 出处收集', fetched.length === 1 && fetched[0].url === 'https://docs.example.org/b', JSON.stringify(fetched));
  const noCred = [];
  extractWebSources('web_search', { ok: true, results: [{ title: 'x', url: 'https://u:p@example.com/' }] }, noCred);
  check('出处拒绝带凭据 URL', noCred.length === 0);

  console.log(`结果：${passed} 通过，${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
}

main();
