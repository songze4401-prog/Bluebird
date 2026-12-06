'use strict';

/**
 * P3 运维控制台（单页、零依赖）。
 *
 * 只做「人能看懂地验证 API」：填写 Token、上传视频、看任务、读时间线、追问、勾选深度重采样。
 * 页面本身不含任何数据；所有数据请求都带 Bearer Token，Token 只存 sessionStorage。
 * 不在页面里内联任何服务端密钥或文件路径。
 */

function renderConsoleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>视频分析控制台</title>
<style>
  :root { color-scheme: light dark; --fg:#1c1c1e; --bg:#f5f5f7; --card:#fff; --muted:#6b7280; --line:#d1d5db; --accent:#2563eb; --danger:#b91c1c; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e5e7eb; --bg:#111827; --card:#1f2937; --muted:#9ca3af; --line:#374151; --accent:#60a5fa; --danger:#f87171; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:20px; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  h1 { font-size:18px; margin:0 0 12px; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:12px; }
  input[type=password], input[type=text], input[type=file] { padding:8px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--fg); }
  input[type=text] { min-width:320px; }
  button { padding:8px 12px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--fg); cursor:pointer; }
  button.primary { border-color:var(--accent); color:var(--accent); }
  button:disabled { opacity:.5; cursor:not-allowed; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; margin-bottom:14px; }
  .muted { color:var(--muted); }
  .danger { color:var(--danger); }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); font-size:13px; }
  tr[data-id] { cursor:pointer; }
  tr[data-id]:hover { background:rgba(127,127,127,.08); }
  ul { margin:0; padding-left:18px; }
  li { margin:4px 0; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  #ask-answer { white-space:pre-wrap; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; border:1px solid var(--line); font-size:12px; }
</style>
</head>
<body>
<h1>视频分析控制台</h1>

<div class="card">
  <div class="row">
    <strong>访问令牌</strong>
    <input id="token" type="password" placeholder="BLUEBIRD_API_TOKEN" autocomplete="off" />
    <button id="save-token" class="primary">保存</button>
    <span id="token-state" class="muted"></span>
  </div>
  <div class="row">
    <input id="file" type="file" accept="video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-msvideo,video/x-flv,video/mp2t,video/*" />
    <button id="upload" class="primary">上传并分析</button>
    <span id="upload-state" class="muted"></span>
  </div>
  <div class="row muted">本页只调用 /video 接口；令牌仅保存在浏览器 sessionStorage，关闭标签页即清除。</div>
</div>

<div class="card">
  <div class="row"><strong>任务列表</strong><button id="refresh">刷新</button><span id="list-state" class="muted"></span></div>
  <table>
    <thead><tr><th>ID</th><th>状态</th><th>阶段</th><th>上传</th><th>结果</th><th>原件</th><th>错误</th></tr></thead>
    <tbody id="jobs"></tbody>
  </table>
</div>

<div class="card">
  <div class="row"><strong>详情</strong><span id="detail-id" class="muted">未选择任务</span></div>
  <div id="detail" class="muted">点击任务行查看时间线与追问。</div>
  <div id="timeline-wrap" hidden>
    <h3 style="font-size:15px;margin:12px 0 6px;">画面时间线</h3>
    <div id="timeline"></div>
  </div>
  <div id="ask-wrap" hidden>
    <h3 style="font-size:15px;margin:12px 0 6px;">追问</h3>
    <div class="row">
      <input id="question" type="text" placeholder="例如：谁拿起了杯子？" />
      <label><input id="deep" type="checkbox" /> 深度重采样</label>
      <button id="ask" class="primary">提问</button>
      <span id="ask-state" class="muted"></span>
    </div>
    <div id="ask-result"></div>
  </div>
</div>

<script>
(function () {
  var state = { jobs: [], selected: null, timer: null };
  var $ = function (id) { return document.getElementById(id); };

  function token() { return sessionStorage.getItem('videoConsoleToken') || ''; }
  function setMsg(id, text, isError) {
    var node = $(id);
    node.textContent = text || '';
    node.className = isError ? 'danger' : 'muted';
  }

  async function api(path, options) {
    options = options || {};
    var headers = options.headers || {};
    var t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    var res = await fetch(path, { method: options.method || 'GET', headers: headers, body: options.body });
    var text = await res.text();
    var body = null;
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = { raw: text }; }
    if (!res.ok) {
      var err = new Error((body && (body.error || body.code)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }

  function el(tag, props, children) {
    var node = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (key) {
      if (key === 'text') node.textContent = props[key];
      else if (key === 'className') node.className = props[key];
      else node.setAttribute(key, props[key]);
    });
    (children || []).forEach(function (child) { if (child) node.appendChild(child); });
    return node;
  }

  function renderJobs() {
    var tbody = $('jobs');
    tbody.textContent = '';
    state.jobs.forEach(function (job) {
      var tr = el('tr', { 'data-id': job.id });
      tr.appendChild(el('td', { text: job.id.slice(0, 8) }));
      tr.appendChild(el('td', {}, [el('span', { className: 'pill', text: job.status })]));
      tr.appendChild(el('td', { text: job.stage || '' }));
      tr.appendChild(el('td', { text: (job.upload && job.upload.container) || '' }));
      tr.appendChild(el('td', { text: job.result ? (job.result.partial ? 'partial' : String(job.result.timelineCount) + ' 条') : '' }));
      tr.appendChild(el('td', { text: job.sourceAvailable ? '可深度追问' : '—' }));
      tr.appendChild(el('td', { text: job.error ? job.error.code : '' }));
      tr.addEventListener('click', function () { selectJob(job.id); });
      tbody.appendChild(tr);
    });
    setMsg('list-state', state.jobs.length ? '' : '暂无任务');
  }

  async function refreshJobs() {
    try {
      var data = await api('/video/jobs?limit=30');
      state.jobs = data.jobs || [];
      renderJobs();
    } catch (error) {
      setMsg('list-state', '列表读取失败：' + error.message, true);
    }
  }

  async function selectJob(id) {
    state.selected = id;
    $('detail-id').textContent = '任务 ' + id;
    $('timeline-wrap').hidden = false;
    $('ask-wrap').hidden = false;
    $('timeline').textContent = '加载中…';
    $('ask-result').textContent = '';
    setMsg('detail', '');
    try {
      var result = await api('/video/jobs/' + encodeURIComponent(id));
      var job = result.job;
      var detail = [
        '状态：' + job.status + '（阶段 ' + job.stage + '）',
        '时长：' + ((job.meta && job.meta.durationSec) || '?') + ' 秒',
        '原件：' + (job.sourceAvailable ? '保留中' : '不可用'),
        job.error ? '错误：' + job.error.code + ' ' + job.error.message : ''
      ].filter(Boolean).join(' · ');
      $('detail').textContent = detail;
      $('detail').className = '';

      if (job.status !== 'done') { $('timeline').textContent = '任务尚未完成，暂无时间线。'; return; }
      var tl = await api('/video/jobs/' + encodeURIComponent(id) + '/timeline');
      var list = el('ul');
      (tl.timeline || []).forEach(function (item) {
        list.appendChild(el('li', {}, [
          el('code', { text: item.start.toFixed(1) + '-' + item.end.toFixed(1) + 's' }),
          document.createTextNode(' ' + item.text)
        ]));
      });
      $('timeline').textContent = '';
      $('timeline').appendChild(list);
      if (tl.partial) $('timeline').appendChild(el('p', { className: 'muted', text: '注意：部分批次失败，时间线不完整（失败 ' + tl.failureCount + ' 段）。' }));
    } catch (error) {
      $('timeline').textContent = '';
      setMsg('detail', '详情读取失败：' + error.message, true);
    }
  }

  $('save-token').addEventListener('click', function () {
    sessionStorage.setItem('videoConsoleToken', $('token').value.trim());
    setMsg('token-state', '已保存到当前标签页');
    refreshJobs();
  });

  $('refresh').addEventListener('click', refreshJobs);

  $('upload').addEventListener('click', async function () {
    var file = $('file').files && $('file').files[0];
    if (!file) { setMsg('upload-state', '请选择视频文件', true); return; }
    $('upload').disabled = true;
    setMsg('upload-state', '上传中：' + file.name);
    try {
      var buffer = await file.arrayBuffer();
      var job = await api('/video/jobs?name=' + encodeURIComponent(file.name), {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: buffer
      });
      setMsg('upload-state', '已入队：' + job.job.id.slice(0, 8));
      await refreshJobs();
      selectJob(job.job.id);
    } catch (error) {
      setMsg('upload-state', '上传失败：' + error.message + (error.body && error.body.code ? '（' + error.body.code + '）' : ''), true);
    } finally {
      $('upload').disabled = false;
    }
  });

  $('ask').addEventListener('click', async function () {
    if (!state.selected) return;
    var question = $('question').value.trim();
    if (!question) { setMsg('ask-state', '请输入问题', true); return; }
    $('ask').disabled = true;
    setMsg('ask-state', '提问中…');
    $('ask-result').textContent = '';
    try {
      var data = await api('/video/jobs/' + encodeURIComponent(state.selected) + '/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: question, deep: $('deep').checked })
      });
      var ask = data.ask;
      var box = el('div');
      box.appendChild(el('p', { text: ask.answer }));
      var meta = '引用：' + (ask.citations.length ? ask.citations.map(function (c) { return c.start.toFixed(1) + '-' + c.end.toFixed(1) + 's'; }).join('，') : '无');
      meta += ' · 已核实：' + (ask.verified ? '是' : '否');
      if (ask.deep) meta += ' · 深度：' + (ask.deep.used ? '已使用' : '未使用（' + ask.deep.reason + '）');
      box.appendChild(el('p', { className: 'muted', text: meta }));
      $('ask-result').appendChild(box);
      setMsg('ask-state', '');
    } catch (error) {
      setMsg('ask-state', '提问失败：' + error.message + (error.body && error.body.code ? '（' + error.body.code + '）' : ''), true);
    } finally {
      $('ask').disabled = false;
    }
  });

  $('token').value = token();
  if (token()) setMsg('token-state', '已加载当前标签页令牌');
  refreshJobs();
  state.timer = setInterval(function () {
    if (document.hidden) return;
    refreshJobs();
    if (state.selected) {
      var job = state.jobs.filter(function (item) { return item.id === state.selected; })[0];
      if (job && ['queued', 'probing', 'extracting', 'analyzing', 'indexing'].indexOf(job.status) >= 0) selectJob(state.selected);
    }
  }, 3000);
})();
</script>
</body>
</html>`;
}

module.exports = { renderConsoleHtml };
