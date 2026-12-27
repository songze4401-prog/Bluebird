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
const net = require('node:net');
const { Duplex } = require('node:stream');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-web-preview-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_API_TOKEN = 'web-preview-test-token';

const {
  validateWebUrl,
  domainOf,
  saneBounds,
  createWebPreviewManager,
} = require('../desktop/web-preview');
const { createPublicSocksProxy, isNonPublicAddress } = require('../desktop/public-socks-proxy');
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

function readSocketBytes(socket, size) {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error('socket_read_timeout')), 3000);
    const onData = chunk => {
      received = Buffer.concat([received, chunk]);
      if (received.length < size) return;
      const result = received.subarray(0, size);
      const remainder = received.subarray(size);
      finish(null, result, remainder);
    };
    const onError = error => finish(error);
    function finish(error, result, remainder = Buffer.alloc(0)) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      if (error) reject(error);
      else {
        if (remainder.length) socket.unshift(remainder);
        resolve(result);
      }
    }
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

async function socksConnect(proxy, hostname, port) {
  const socket = net.connect({ host: '127.0.0.1', port: proxy.port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
  const method = await readSocketBytes(socket, 2);
  if (method[0] !== 0x05 || method[1] !== 0x00) throw new Error('socks_no_auth_rejected');
  const host = Buffer.from(hostname, 'ascii');
  const request = Buffer.alloc(7 + host.length);
  request.set([0x05, 0x01, 0x00, 0x03, host.length], 0);
  host.copy(request, 5);
  request.writeUInt16BE(port, 5 + host.length);
  socket.write(request);
  const response = await readSocketBytes(socket, 10);
  return { socket, replyCode: response[1] };
}

function fakeConnectedSocket() {
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) { callback(); },
  });
  process.nextTick(() => socket.emit('connect'));
  return socket;
}

async function testPublicSocksProxy() {
  check('拒绝 IPv4-mapped、IPv6 文档与 NAT64 特殊地址',
    isNonPublicAddress('::ffff:7f00:1') &&
    isNonPublicAddress('203.0.113.9') &&
    isNonPublicAddress('3fff::1') &&
    isNonPublicAddress('64:ff9b::7f00:1') &&
    isNonPublicAddress('64:ff9b:1::7f00:1'));
  check('允许公开 IPv4 地址', !isNonPublicAddress('1.1.1.1'));

  let privateConnections = 0;
  const privateServer = net.createServer(() => { privateConnections += 1; });
  await new Promise(resolve => privateServer.listen(0, '127.0.0.1', resolve));
  const privatePort = privateServer.address().port;
  let forbiddenConnectCalls = 0;
  const privateProxy = await createPublicSocksProxy({
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connect: () => { forbiddenConnectCalls += 1; throw new Error('must_not_connect'); },
  });
  try {
    const result = await socksConnect(privateProxy, 'pixel.example.test', privatePort);
    check('子资源域名解析到 loopback 时 SOCKS 代理拒绝连接', result.replyCode !== 0);
    result.socket.destroy();
    check('私网 DNS 答案未触达本机服务', forbiddenConnectCalls === 0 && privateConnections === 0);
  } finally {
    privateProxy.close();
    await new Promise(resolve => privateServer.close(resolve));
  }

  let lookupCount = 0;
  const connectedHosts = [];
  const rebindingProxy = await createPublicSocksProxy({
    lookup: async () => {
      lookupCount += 1;
      return [{ address: lookupCount === 1 ? '1.1.1.1' : '127.0.0.1', family: 4 }];
    },
    connect: options => { connectedHosts.push(options.host); return fakeConnectedSocket(); },
  });
  try {
    const first = await socksConnect(rebindingProxy, 'rebinding.example.test', 443);
    first.socket.destroy();
    const second = await socksConnect(rebindingProxy, 'rebinding.example.test', 443);
    second.socket.destroy();
    check('DNS rebinding 的首次连接固定到本次已校验 IP', first.replyCode === 0 && connectedHosts[0] === '1.1.1.1');
    check('下一次 DNS 改为私网时重新解析并拒绝', second.replyCode !== 0 && lookupCount === 2 && connectedHosts.length === 1);
  } finally {
    rebindingProxy.close();
  }

  let dnsFailureConnectCalls = 0;
  const dnsFailureProxy = await createPublicSocksProxy({
    lookup: async () => { throw new Error('dns_unavailable'); },
    connect: () => { dnsFailureConnectCalls += 1; return fakeConnectedSocket(); },
  });
  try {
    const failed = await socksConnect(dnsFailureProxy, 'dns-failure.example.test', 443);
    failed.socket.destroy();
    check('DNS 解析失败时 fail closed 且不创建目标连接', failed.replyCode !== 0 && dnsFailureConnectCalls === 0);
  } finally {
    dnsFailureProxy.close();
  }

  let mixedConnectCalls = 0;
  const mixedProxy = await createPublicSocksProxy({
    lookup: async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '192.168.1.2', family: 4 },
    ],
    connect: () => { mixedConnectCalls += 1; return fakeConnectedSocket(); },
  });
  try {
    const mixed = await socksConnect(mixedProxy, 'mixed.example.test', 443);
    mixed.socket.destroy();
    check('混合公网与私网 DNS 答案整体拒绝', mixed.replyCode !== 0 && mixedConnectCalls === 0);
  } finally {
    mixedProxy.close();
  }
}

async function main() {
  await testPublicSocksProxy();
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
    loadURL: () => { events.push('load'); },
    goBack: () => { events.push('back'); },
    reload: () => { events.push('reload'); },
    close: () => {},
  };
  const fakeView = {
    webContents: fakeContents,
    setBounds: () => {},
    setVisible: () => {},
  };
  const proxyConfigs = [];
  const requestFilters = [];
  let failProxySetup = false;
  const fakeElectron = {
    WebContentsView: class { constructor() { return fakeView; } },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        setProxy: async config => {
          proxyConfigs.push(config);
          events.push('proxy');
          if (failProxySetup) throw new Error('proxy_setup_failed');
        },
        on: () => {},
        webRequest: { onBeforeRequest: filter => requestFilters.push(filter), onBeforeRedirect: () => {} },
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
    startSocksProxy: async () => ({ port: 45678, close: () => events.push('proxy-close') }),
  });

  const open1 = await manager.open({ url: 'https://example.com/', title: 'Example', bounds: saneBounds({ x: 0, y: 40, width: 400, height: 600 }) });
  check('打开返回 ok', open1.ok === true, JSON.stringify(open1));
  check('所有 URL scheme 都安装安全过滤并设置强制 SOCKS 代理', requestFilters[0]?.urls?.includes('<all_urls>') === true && proxyConfigs[0]?.proxyRules === 'socks5://127.0.0.1:45678' && proxyConfigs[0]?.proxyBypassRules === '<-loopback>');
  check('代理配置成功后才加载页面', events.indexOf('proxy') >= 0 && events.indexOf('load') > events.indexOf('proxy'));
  const id1 = open1.viewId;
  check('back 对当前视图生效', manager.back({ viewId: id1 }) === true && events.includes('back'));
  check('reload 对当前视图生效', manager.reload({ viewId: id1 }) === true && events.includes('reload'));
  check('迟到/伪造 viewId 的 back 被拒绝', manager.back({ viewId: id1 + 99 }) === false);
  check('伪造 viewId 的 layout 被拒绝', manager.layout({ viewId: id1 + 99, bounds: saneBounds({ x: 0, y: 0, width: 10, height: 10 }) }) === false);
  check('伪造 viewId 的 close 被拒绝', manager.close({ viewId: id1 + 99 }) === false && manager._internals.active() !== null);
  check('系统浏览器打开当前地址', manager.openExternal({ viewId: id1 }).ok === true && events.includes('external'));

  // 打开第二个视图：旧 id 全部失效
  const open2 = await manager.open({ url: 'https://example.org/', title: 'Example2', bounds: saneBounds({ x: 0, y: 40, width: 400, height: 600 }) });
  check('打开第二个视图成功', open2.ok === true && open2.viewId !== id1);
  check('旧视图 id 的 close 被拒绝', manager.close({ viewId: id1 }) === false);
  check('当前视图 id 的 back 生效', manager.back({ viewId: open2.viewId }) === true);
  manager.close({ viewId: open2.viewId });
  check('关闭后活动视图为空', manager._internals.active() === null);
  const loadsBeforeFailure = events.filter(event => event === 'load').length;
  failProxySetup = true;
  const failedOpen = await manager.open({ url: 'https://example.net/', title: 'Example3', bounds: saneBounds({ x: 0, y: 40, width: 400, height: 600 }) });
  check('代理配置失败时不加载页面并销毁视图', !failedOpen.ok && manager._internals.active() === null && events.filter(event => event === 'load').length === loadsBeforeFailure);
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

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
