/**
 * Self-contained responsive HTML pages and native DSH Web UI overlay script:
 * - `/setup`: First-time Administrator initialization
 * - `/login` & `/register`: Multi-user login + Invite-Code signup
 * - `/admin`: Full-featured Administrator Management Console
 * - `/dsh-server/overlay.js`: Lightweight overlay injected into native DSH 0.4.0 Web SPA
 */

const SHARED_CSS = `
:root {
  --bg: #0b0f17;
  --panel: #121826;
  --panel-2: #182133;
  --border: #263248;
  --text: #e6edf7;
  --muted: #93a4be;
  --primary: #4f8cff;
  --primary-hover: #3b7bff;
  --danger: #ef4444;
  --ok: #22c55e;
  --warn: #f59e0b;
  --radius: 12px;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  background: radial-gradient(circle at top right, #162238 0%, var(--bg) 55%);
  color: var(--text);
  min-height: 100vh;
}
a { color: var(--primary); text-decoration: none; }
a:hover { text-decoration: underline; }
button, input, select {
  font: inherit;
  color: var(--text);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 16px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--panel-2);
  cursor: pointer;
  font-weight: 500;
  transition: all .15s ease;
}
.btn:hover { border-color: #3d5175; background: #1e2a42; }
.btn-primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.btn-primary:hover { background: var(--primary-hover); }
.btn-danger { background: rgba(239,68,68,.14); border-color: rgba(239,68,68,.4); color: #fca5a5; }
.btn-danger:hover { background: rgba(239,68,68,.24); }
.btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 7px; }
.input {
  width: 100%;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: #0d1320;
  outline: none;
}
.input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(79,140,255,.18); }
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.badge-admin { background: rgba(79,140,255,.18); color: #93c5fd; border: 1px solid rgba(79,140,255,.35); }
.badge-user { background: rgba(148,163,184,.16); color: #cbd5e1; border: 1px solid rgba(148,163,184,.3); }
.badge-active { background: rgba(34,197,94,.16); color: #86efac; }
.badge-disabled { background: rgba(239,68,68,.16); color: #fca5a5; }
.card {
  background: rgba(18, 24, 38, 0.92);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px;
  backdrop-filter: blur(12px);
}
.err { color: #fca5a5; font-size: 13px; margin-top: 10px; min-height: 18px; }
.ok { color: #86efac; font-size: 13px; margin-top: 10px; }
`

const POST_AUTH_REDIRECT_JS = `
async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url, ctrl ? Object.assign({}, init, { signal: ctrl.signal }) : init);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function completeAuthRedirect(data, errEl, statusEl) {
  if (statusEl) {
    statusEl.className = 'ok';
    statusEl.textContent = '登录成功，正在进入工作台…';
  }
  try {
    const check = await fetchWithTimeout('/api/dsh-server/me', { credentials: 'include', cache: 'no-store' }, 5000);
    if (check.ok) {
      try { sessionStorage.removeItem('dsh_server_fallback_token'); } catch {}
      location.replace('/');
      return;
    }
  } catch {}
  if (data && data.sessionToken) {
    try { sessionStorage.setItem('dsh_server_fallback_token', data.sessionToken); } catch {}
    location.replace('/?dsh_session=' + encodeURIComponent(data.sessionToken));
    return;
  }
  if (errEl) {
    errEl.className = 'err';
    errEl.textContent = '浏览器阻止了登录 Cookie，请尝试在新窗口打开后重新登录';
  }
}
`

/**
 * Early `<head>` script that stays completely inert when standard HttpOnly session
 * cookies work, and seamlessly bridges `Authorization: Bearer` + WebSocket `?dsh_session=`
 * ONLY when a strict cross-site iframe blocks third-party cookies.
 */
export function renderAuthFallbackHeadScript(): string {
  return `(function(){
  try {
    var u = new URL(location.href);
    var q = u.searchParams.get('dsh_session');
    if (q) {
      sessionStorage.setItem('dsh_server_fallback_token', q);
      u.searchParams.delete('dsh_session');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
    var tok = sessionStorage.getItem('dsh_server_fallback_token');
    if (!tok) return;
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        var reqUrl = typeof input === 'string' ? new URL(input, location.href)
          : (input instanceof URL ? input : new URL(input.url, location.href));
        if (reqUrl.origin === location.origin) {
          var nextInit = init ? Object.assign({}, init) : {};
          var h = new Headers(nextInit.headers || (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined));
          if (!h.has('authorization')) h.set('authorization', 'Bearer ' + tok);
          nextInit.headers = h;
          nextInit.credentials = nextInit.credentials || 'include';
          return origFetch(input, nextInit);
        }
      } catch {}
      return origFetch(input, init);
    };
    var OrigWS = window.WebSocket;
    if (OrigWS) {
      var WrappedWS = function(url, protocols) {
        try {
          var wu = new URL(String(url), location.href);
          if (wu.host === location.host && !wu.searchParams.has('dsh_session')) {
            wu.searchParams.set('dsh_session', tok);
            url = wu.toString();
          }
        } catch {}
        return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      };
      WrappedWS.prototype = OrigWS.prototype;
      WrappedWS.CONNECTING = OrigWS.CONNECTING;
      WrappedWS.OPEN = OrigWS.OPEN;
      WrappedWS.CLOSING = OrigWS.CLOSING;
      WrappedWS.CLOSED = OrigWS.CLOSED;
      window.WebSocket = WrappedWS;
    }
    document.addEventListener('click', function(ev) {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (href === '/logout') {
        try { sessionStorage.removeItem('dsh_server_fallback_token'); } catch {}
        ev.preventDefault();
        location.href = '/logout?dsh_session=' + encodeURIComponent(tok);
        return;
      }
      if (href === '/' || href === '/admin' || href === '/keys' || href === '/account' || href === '/studio') {
        ev.preventDefault();
        location.href = href + '?dsh_session=' + encodeURIComponent(tok);
      }
    }, true);
  } catch {}
})();`
}

export function renderSetupPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>DSH Server 初始化管理员</title>
  <style>
    ${SHARED_CSS}
    body { display: grid; place-items: center; padding: 24px; }
    .box { width: 100%; max-width: 440px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .sub { color: var(--muted); font-size: 13px; margin-bottom: 20px; line-height: 1.5; }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
  </style>
</head>
<body>
  <div class="card box">
    <h1>DSH Server 首次初始化</h1>
    <div class="sub">基于 DeepSeek Harness 0.4.0 多用户服务端 · 请创建首个管理员账号</div>
    <form id="f">
      <div class="field"><label>管理员用户名</label><input class="input" name="username" required minlength="2" maxlength="32" placeholder="admin" /></div>
      <div class="field"><label>显示名称</label><input class="input" name="displayName" placeholder="System Admin" /></div>
      <div class="field"><label>密码（至少 6 位）</label><input class="input" type="password" name="password" required minlength="6" /></div>
      <button class="btn btn-primary" style="width:100%" type="submit">创建管理员并进入 DSH</button>
      <div class="err" id="err"></div>
    </form>
  </div>
  <script>
    ${POST_AUTH_REDIRECT_JS}
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const btn = form.querySelector('button[type="submit"]');
      const err = document.getElementById('err');
      err.className = 'err';
      err.textContent = '';
      if (btn) { btn.disabled = true; btn.textContent = '正在初始化…'; }
      try {
        const fd = new FormData(form);
        const res = await fetchWithTimeout('/api/dsh-server/auth/setup', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: fd.get('username'),
            displayName: fd.get('displayName'),
            password: fd.get('password'),
          }),
        }, 20000);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          err.textContent = data.error || ('初始化失败 (HTTP ' + res.status + ')');
          if (btn) { btn.disabled = false; btn.textContent = '创建管理员并进入 DSH'; }
          return;
        }
        await completeAuthRedirect(data, err, err);
      } catch (ex) {
        err.textContent = '网络请求失败或超时，请稍后重试（' + (ex && ex.message ? ex.message : String(ex)) + '）';
        if (btn) { btn.disabled = false; btn.textContent = '创建管理员并进入 DSH'; }
      }
    });
  </script>
</body>
</html>`
}

export function renderLoginPage(opts: { allowOpenSignup: boolean; defaultTab?: 'login' | 'register'; inviteCode?: string }): string {
  const defaultTab = opts.defaultTab ?? 'login'
  const inviteVal = (opts.inviteCode ?? '').replace(/[^A-Za-z0-9-]/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>登录 · DSH Server</title>
  <style>
    ${SHARED_CSS}
    body { display: grid; place-items: center; padding: 24px; }
    .box { width: 100%; max-width: 440px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .sub { color: var(--muted); font-size: 13px; margin-bottom: 18px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 18px; }
    .tab { flex: 1; padding: 9px; border-radius: 9px; border: 1px solid var(--border); background: transparent; cursor: pointer; font-weight: 600; color: var(--muted); }
    .tab.active { background: var(--panel-2); color: var(--text); border-color: var(--primary); }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
    .hide { display: none; }
    .btn[disabled] { opacity: 0.65; cursor: wait; }
  </style>
</head>
<body>
  <div class="card box">
    <h1>DSH Server</h1>
    <div class="sub">DeepSeek Harness 0.4.0 多用户沙箱工作台</div>
    <div class="tabs">
      <button class="tab ${defaultTab === 'login' ? 'active' : ''}" id="t-login" type="button">账号登录</button>
      <button class="tab ${defaultTab === 'register' ? 'active' : ''}" id="t-reg" type="button">${opts.allowOpenSignup ? '新用户注册' : '邀请码注册'}</button>
    </div>

    <form id="f-login" class="${defaultTab === 'login' ? '' : 'hide'}">
      <div class="field"><label>用户名</label><input class="input" name="username" required autocomplete="username" /></div>
      <div class="field"><label>密码</label><input class="input" type="password" name="password" required autocomplete="current-password" /></div>
      <button class="btn btn-primary" style="width:100%" type="submit">登录</button>
      <div class="err" id="err-login"></div>
    </form>

    <form id="f-reg" class="${defaultTab === 'register' ? '' : 'hide'}">
      <div class="field"><label>邀请码${opts.allowOpenSignup ? '（选填）' : '（必填）'}</label><input class="input" name="inviteCode" value="${inviteVal}" ${opts.allowOpenSignup ? '' : 'required'} placeholder="DSH-XXXX-XXXX-XXXX" /></div>
      <div class="field"><label>用户名（小写字母/数字）</label><input class="input" name="username" required minlength="2" maxlength="32" /></div>
      <div class="field"><label>显示名称</label><input class="input" name="displayName" placeholder="选填" /></div>
      <div class="field"><label>密码（至少 6 位）</label><input class="input" type="password" name="password" required minlength="6" /></div>
      <button class="btn btn-primary" style="width:100%" type="submit">注册并进入工作台</button>
      <div class="err" id="err-reg"></div>
    </form>
  </div>
  <script>
    ${POST_AUTH_REDIRECT_JS}
    const tLogin = document.getElementById('t-login');
    const tReg = document.getElementById('t-reg');
    const fLogin = document.getElementById('f-login');
    const fReg = document.getElementById('f-reg');
    function show(tab) {
      tLogin.classList.toggle('active', tab === 'login');
      tReg.classList.toggle('active', tab === 'register');
      fLogin.classList.toggle('hide', tab !== 'login');
      fReg.classList.toggle('hide', tab !== 'register');
    }
    tLogin.onclick = () => show('login');
    tReg.onclick = () => show('register');

    fLogin.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = fLogin.querySelector('button[type="submit"]');
      const err = document.getElementById('err-login');
      err.className = 'err';
      err.textContent = '';
      if (btn) { btn.disabled = true; btn.textContent = '正在登录…'; }
      try {
        const fd = new FormData(fLogin);
        const res = await fetchWithTimeout('/api/dsh-server/auth/login', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: String(fd.get('username') || '').trim(), password: fd.get('password') }),
        }, 20000);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          err.textContent = data.error || ('登录失败 (HTTP ' + res.status + ')');
          if (btn) { btn.disabled = false; btn.textContent = '登录'; }
          return;
        }
        await completeAuthRedirect(data, err, err);
      } catch (ex) {
        err.textContent = '网络请求失败或超时，请刷新后重试（' + (ex && ex.message ? ex.message : String(ex)) + '）';
        if (btn) { btn.disabled = false; btn.textContent = '登录'; }
      }
    });

    fReg.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = fReg.querySelector('button[type="submit"]');
      const err = document.getElementById('err-reg');
      err.className = 'err';
      err.textContent = '';
      if (btn) { btn.disabled = true; btn.textContent = '正在注册…'; }
      try {
        const fd = new FormData(fReg);
        const res = await fetchWithTimeout('/api/dsh-server/auth/register', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            inviteCode: String(fd.get('inviteCode') || '').trim(),
            username: String(fd.get('username') || '').trim(),
            displayName: fd.get('displayName'),
            password: fd.get('password'),
          }),
        }, 20000);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          err.textContent = data.error || ('注册失败 (HTTP ' + res.status + ')');
          if (btn) { btn.disabled = false; btn.textContent = '注册并进入工作台'; }
          return;
        }
        await completeAuthRedirect(data, err, err);
      } catch (ex) {
        err.textContent = '网络请求失败或超时，请刷新后重试（' + (ex && ex.message ? ex.message : String(ex)) + '）';
        if (btn) { btn.disabled = false; btn.textContent = '注册并进入工作台'; }
      }
    });
  </script>
</body>
</html>`
}

export function renderAdminPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>DSH Server 管理后台</title>
  <script>${renderAuthFallbackHeadScript()}</script>
  <style>
    ${SHARED_CSS}
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 24px; border-bottom: 1px solid var(--border);
      background: rgba(11,15,23,.9); position: sticky; top: 0; z-index: 10; backdrop-filter: blur(10px);
    }
    .brand { font-size: 17px; font-weight: 700; display: flex; align-items: center; gap: 10px; }
    .nav { display: flex; gap: 8px; flex-wrap: wrap; }
    .wrap { max-width: 1240px; margin: 0 auto; padding: 24px; }
    .grid4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px 18px; }
    .kpi .k { font-size: 12px; color: var(--muted); }
    .kpi .v { font-size: 26px; font-weight: 700; margin-top: 6px; }
    .kpi .s { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .section { margin-bottom: 24px; }
    .section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; gap: 12px; flex-wrap: wrap; }
    .section-head h2 { margin: 0; font-size: 17px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .inline-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .inline-form .input { width: auto; min-width: 130px; padding: 7px 10px; font-size: 13px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 18px; border-bottom: 1px solid var(--border); padding-bottom: 12px; }
    .tab-btn { padding: 8px 14px; border-radius: 8px; border: 1px solid transparent; background: transparent; cursor: pointer; color: var(--muted); font-weight: 600; }
    .tab-btn.active { background: var(--panel-2); color: var(--text); border-color: var(--primary); }
    .hide { display: none; }
    .modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: none; place-items: center; z-index: 50; padding: 16px; }
    .modal-bg.open { display: grid; }
    .modal { width: 100%; max-width: 520px; }
    .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .form-grid label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
    code { background: #0d1320; padding: 2px 6px; border-radius: 5px; font-size: 12px; border: 1px solid var(--border); }
    .mon-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin-bottom: 16px; }
    .mon-card { background: #0d1320; border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .mon-card .k { font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; }
    .mon-card .v { font-size: 22px; font-weight: 700; margin-top: 6px; }
    .mon-card .s { font-size: 12px; color: var(--muted); margin-top: 6px; line-height: 1.5; }
    .bar-bg { height: 7px; border-radius: 999px; background: #162033; overflow: hidden; margin-top: 8px; }
    .bar-fill { height: 100%; background: var(--primary); transition: width .25s ease; }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.danger { background: var(--danger); }
    .chart-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .chart-box { background: #0d1320; border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .chart-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .chart-head h3 { margin: 0; font-size: 14px; font-weight: 600; }
    .chart-meta { font-size: 11.5px; color: var(--muted); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .legend-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px; vertical-align: middle; }
    .alert-ok { background: rgba(34,197,94,.12); border: 1px solid rgba(34,197,94,.3); color: #86efac; padding: 10px 14px; border-radius: 10px; font-size: 13px; margin-bottom: 14px; }
    .alert-warn { background: rgba(245,158,11,.14); border: 1px solid rgba(245,158,11,.35); color: #fde68a; padding: 10px 14px; border-radius: 10px; font-size: 13px; margin-bottom: 10px; }
    .alert-crit { background: rgba(239,68,68,.16); border: 1px solid rgba(239,68,68,.4); color: #fca5a5; padding: 10px 14px; border-radius: 10px; font-size: 13px; margin-bottom: 10px; }
    .range-btn.active { background: var(--primary); color: #fff; border-color: var(--primary); }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span>DSH Server 管理后台</span>
      <span class="badge badge-admin">DSH 0.4.0 · PostgreSQL</span>
    </div>
    <div class="nav">
      <a class="btn btn-sm" href="/">返回 DSH 工作台</a>
      <button class="btn btn-sm" id="btn-refresh">刷新数据</button>
      <a class="btn btn-sm btn-danger" href="/logout">退出登录</a>
    </div>
  </header>

  <main class="wrap">
    <div class="grid4" id="kpis"></div>

    <div class="tabs">
      <button class="tab-btn active" data-tab="users">用户与配额</button>
      <button class="tab-btn" data-tab="monitor">服务器监控</button>
      <button class="tab-btn" data-tab="live">实时活跃会话与沙箱</button>
      <button class="tab-btn" data-tab="keys">平台模型与密钥</button>
      <button class="tab-btn" data-tab="invites">邀请码管理</button>
      <button class="tab-btn" data-tab="limits">并发与安全策略</button>
      <button class="tab-btn" data-tab="audit">审计日志</button>
    </div>

    <section class="card section" id="tab-users">
      <div class="section-head">
        <h2>用户与配额管理</h2>
        <form class="inline-form" id="f-create-user">
          <input class="input" name="username" placeholder="用户名" required />
          <input class="input" name="displayName" placeholder="显示名" />
          <input class="input" name="password" type="password" placeholder="初始密码" required minlength="6" />
          <select class="input" name="role"><option value="user">普通用户</option><option value="admin">管理员</option></select>
          <button class="btn btn-primary btn-sm" type="submit">+ 新建用户</button>
        </form>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr>
              <th>用户</th><th>角色</th><th>状态</th><th>实时活跃 / 历史会话</th><th>今日用量</th><th>并发配额 (会话/子树/总Agent)</th><th>沙箱授权 / 密钥策略</th><th>操作</th>
            </tr>
          </thead>
          <tbody id="tb-users"></tbody>
        </table>
      </div>
    </section>

    <section class="card section hide" id="tab-monitor">
      <div class="section-head">
        <div>
          <h2>服务器硬件与工程运行监控（仅管理员可见 · 7 天 PostgreSQL 时序留存）</h2>
          <div id="mon-host-meta" style="font-size:12px;color:var(--muted);margin-top:4px">加载主机信息...</div>
        </div>
        <div class="inline-form">
          <button class="btn btn-sm range-btn" data-range="1h">1 小时</button>
          <button class="btn btn-sm range-btn active" data-range="6h">6 小时</button>
          <button class="btn btn-sm range-btn" data-range="24h">24 小时</button>
          <button class="btn btn-sm range-btn" data-range="7d">7 天</button>
          <button class="btn btn-sm" id="btn-sample-now">立即采样</button>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);cursor:pointer">
            <input type="checkbox" id="chk-mon-auto" checked /> 15s 自动刷新
          </label>
        </div>
      </div>

      <div id="mon-alerts"></div>
      <div class="mon-grid" id="mon-kpis"></div>

      <div class="chart-grid">
        <div class="chart-box">
          <div class="chart-head">
            <h3>历史 CPU 利用率 (%) 与 1m 负载</h3>
            <div class="chart-meta" id="chart-cpu-meta"></div>
          </div>
          <div id="chart-cpu"></div>
        </div>

        <div class="chart-box">
          <div class="chart-head">
            <h3>历史内存占用（整机 % 与 Node.js RSS MB）</h3>
            <div class="chart-meta" id="chart-mem-meta"></div>
          </div>
          <div id="chart-mem"></div>
        </div>

        <div class="chart-box">
          <div class="chart-head">
            <h3>Event Loop 延迟 p99 (ms) 与活跃并发（Agent / WS）</h3>
            <div class="chart-meta" id="chart-loop-meta"></div>
          </div>
          <div id="chart-loop"></div>
        </div>
      </div>

      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>PostgreSQL / 工程状态项</th><th>当前数值</th><th>说明</th></tr>
          </thead>
          <tbody id="tb-mon-tables"></tbody>
        </table>
      </div>
    </section>

    <section class="card section hide" id="tab-live">
      <div class="section-head">
        <h2>实时活跃会话 / Subagent 与沙箱队列</h2>
        <div id="live-queue" style="font-size:13px;color:var(--muted)"></div>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>Session / Subagent ID</th><th>类型</th><th>所属用户</th><th>父会话</th><th>开始时间</th><th>已运行</th><th>操作</th></tr>
          </thead>
          <tbody id="tb-live"></tbody>
        </table>
      </div>
    </section>

    <section class="card section hide" id="tab-keys">
      <div class="section-head" style="flex-direction:column;align-items:stretch">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <h2>平台共享模型与密钥中心（AES-256-GCM 加密 · 严格多租户隔离）</h2>
        </div>
        <div style="background:rgba(79,140,255,.1);border:1px solid rgba(79,140,255,.28);border-radius:10px;padding:10px 14px;font-size:12.5px;color:#cbd5e1;line-height:1.6">
          <b>隔离说明：</b>宿主机原生 <code>.credentials.yaml</code> 与管理员个人密钥<b>绝不会</b>暴露给普通用户。普通用户在工作台只能看到「自己在 <code>/keys</code> 添加的个人 BYOK 密钥」以及「下方已启用且在开放白名单内的平台共享密钥」（同时受用户配额中的「允许使用平台共享 Key」开关控制）。
        </div>
        <form class="inline-form" id="f-create-pkey">
          <select class="input" name="provider">
            <option value="deepseek">DeepSeek</option>
            <option value="anthropic">Anthropic Claude</option>
            <option value="gemini">Google Gemini</option>
            <option value="openai">OpenAI</option>
            <option value="openai-compatible">OpenAI 兼容</option>
          </select>
          <input class="input" name="label" placeholder="名称（如 团队DeepSeek）" required />
          <input class="input" name="apiKey" type="password" placeholder="API Key (sk-...)" required minlength="8" />
          <input class="input" name="defaultModel" placeholder="默认模型（如 deepseek-flash）" />
          <input class="input" name="allowedModels" placeholder="开放模型白名单（逗号分隔，留空=全部）" style="min-width:240px" />
          <input class="input" name="baseUrl" placeholder="Base URL（选填）" />
          <button class="btn btn-sm" type="button" id="btn-test-new-pkey">测试连通 & 拉取模型</button>
          <button class="btn btn-primary btn-sm" type="submit">+ 添加平台密钥</button>
        </form>
        <div id="pkey-test-out" style="font-size:12.5px;color:var(--muted);min-height:18px"></div>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>供应商</th><th>名称</th><th>掩码</th><th>默认模型</th><th>开放模型白名单</th><th>Base URL</th><th>状态</th><th>操作</th></tr>
          </thead>
          <tbody id="tb-pkeys"></tbody>
        </table>
      </div>
    </section>

    <section class="card section hide" id="tab-invites">
      <div class="section-head">
        <h2>邀请码管理</h2>
        <form class="inline-form" id="f-create-invite">
          <select class="input" name="role"><option value="user">普通用户</option><option value="admin">管理员</option></select>
          <input class="input" name="maxUses" type="number" min="1" value="5" style="width:90px" title="最大使用次数" />
          <input class="input" name="expiresHours" type="number" min="1" value="168" style="width:100px" title="有效期(小时)" />
          <input class="input" name="note" placeholder="备注（如：研发团队）" />
          <button class="btn btn-primary btn-sm" type="submit">+ 生成邀请码</button>
        </form>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>邀请码</th><th>角色</th><th>已用 / 上限</th><th>过期时间</th><th>备注</th><th>状态</th><th>操作</th></tr>
          </thead>
          <tbody id="tb-invites"></tbody>
        </table>
      </div>
    </section>

    <section class="card section hide" id="tab-limits">
      <div class="section-head"><h2>全局并发池 & Cordis 安全边界</h2></div>
      <form id="f-limits" class="form-grid" style="max-width:680px">
        <div><label>全局最大活跃 Agent（Session + Subagent 总和）</label><input class="input" type="number" min="1" name="maxActiveAgents" id="lim-agents" /></div>
        <div><label>全局最大 WebSocket 连接数</label><input class="input" type="number" min="1" name="maxWsConnections" id="lim-ws" /></div>
        <div><label>单用户最大 WebSocket 连接数</label><input class="input" type="number" min="1" name="maxWsPerUser" id="lim-uws" /></div>
        <div><label>开放无邀请码自主注册</label><select class="input" name="allowOpenSignup" id="lim-signup"><option value="false">关闭（仅邀请码）</option><option value="true">开启</option></select></div>
        <div style="grid-column:1/-1;margin-top:6px"><button class="btn btn-primary" type="submit">保存全局策略</button><span id="lim-msg" class="ok" style="margin-left:12px"></span></div>
      </form>
      <div style="margin-top:20px;color:var(--muted);font-size:13px;line-height:1.7">
        <div><b>已生效的安全不变量：</b></div>
        <div>• 已关闭单机 DeepSeek 账号登录与宿主机原生 Models 配置入口，统一由 DSH Server 账号 + 个人 BYOK / 平台共享密钥体系驱动。</div>
        <div>• 普通用户已锁定所有 Cordis 插件管理、插件市场、动态 Cordis 执行、全局 Credentials 与全局 Settings 修改接口，并在前端 <code>__DSH_BOOT__</code> 自动裁剪管理面板插件。</div>
        <div>• 已封禁宿主机 <code>danger-full-access</code>，仅开放 <code>read-only</code>、<code>workspace-write</code> 与 <code>workspace-auto</code>（沙箱内完全授权）；<code>directoryPicker</code> 严格囚禁在个人沙箱目录内。</div>
        <div>• WebSocket <code>/api/remote.mux</code>、<code>workspace.follow</code> 与 <code>$events</code> 流已按用户逐帧隔离，BYOK 密钥运行时动态注入 LLM 并在流式回调中实时核算 Token 写入 PostgreSQL。</div>
      </div>
    </section>

    <section class="card section hide" id="tab-audit">
      <div class="section-head"><h2>安全与操作审计日志</h2></div>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>目标</th><th>详情</th></tr></thead>
          <tbody id="tb-audit"></tbody>
        </table>
      </div>
    </section>
  </main>

  <div class="modal-bg" id="quota-modal">
    <div class="card modal">
      <h2 style="margin:0 0 14px;font-size:17px">调整用户配额：<span id="qm-name"></span></h2>
      <form id="f-quota" class="form-grid">
        <input type="hidden" name="userId" id="qm-uid" />
        <div><label>最大活跃 Session</label><input class="input" type="number" min="1" name="maxActiveSessions" id="qm-sessions" /></div>
        <div><label>单树最大 Subagent</label><input class="input" type="number" min="0" name="maxSubagentsPerTree" id="qm-subagents" /></div>
        <div><label>单用户总活跃 Agent</label><input class="input" type="number" min="1" name="maxTotalActiveAgents" id="qm-total" /></div>
        <div><label>每日请求上限</label><input class="input" type="number" min="1" name="dailyRequestLimit" id="qm-reqs" /></div>
        <div><label>每日 Token 上限</label><input class="input" type="number" min="1000" name="dailyTokenLimit" id="qm-tokens" /></div>
        <div><label>工作区配额 (MB)</label><input class="input" type="number" min="64" name="workspaceQuotaMb" id="qm-disk" /></div>
        <div><label>允许「沙箱内完全授权」</label><select class="input" name="allowSandboxAuto" id="qm-auto"><option value="true">允许</option><option value="false">禁止</option></select></div>
        <div><label>允许沙箱出网</label><select class="input" name="allowSandboxNetwork" id="qm-net"><option value="false">禁止（推荐）</option><option value="true">允许</option></select></div>
        <div><label>允许自带模型 Key (BYOK)</label><select class="input" name="allowByok" id="qm-byok"><option value="true">允许</option><option value="false">禁止</option></select></div>
        <div><label>允许使用平台共享 Key</label><select class="input" name="allowPlatformKeys" id="qm-plat"><option value="true">允许</option><option value="false">禁止</option></select></div>
        <div style="grid-column:1/-1;display:flex;justify-content:flex-end;gap:8px;margin-top:8px">
          <button class="btn" type="button" id="qm-cancel">取消</button>
          <button class="btn btn-primary" type="submit">保存配额</button>
        </div>
      </form>
    </div>
  </div>

  <script>
    const tabs = ['users', 'monitor', 'live', 'keys', 'invites', 'limits', 'audit'];
    let activeTab = 'users';
    let monitorRange = '6h';
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.onclick = () => {
        const target = btn.dataset.tab;
        activeTab = target;
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
        tabs.forEach(t => document.getElementById('tab-' + t).classList.toggle('hide', t !== target));
        if (target === 'monitor') {
          loadMonitor().catch(err => console.error('loadMonitor failed', err));
        }
      };
    });

    async function api(url, opts) {
      const res = await fetch(url, { headers: { 'content-type': 'application/json' }, ...opts });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    }

    function parseModelList(raw) {
      return String(raw || '').split(/[,\\s]+/).map(s => s.trim()).filter(Boolean);
    }

    let usersCache = [];
    let pkeysCache = [];

    async function refreshAll() {
      const [ov, users, liveOps, pkeys, invites, audit] = await Promise.all([
        api('/api/dsh-server/admin/overview'),
        api('/api/dsh-server/admin/users'),
        api('/api/dsh-server/admin/live'),
        api('/api/dsh-server/admin/platform-keys'),
        api('/api/dsh-server/admin/invites'),
        api('/api/dsh-server/admin/audit?limit=80'),
      ]);
      usersCache = users.users || [];
      pkeysCache = pkeys.keys || [];

      const l = ov.live;
      const s = ov.stats;
      const sq = liveOps.sandboxQueue || { running: 0, queued: 0, limits: { maxConcurrentGlobal: 16 } };
      document.getElementById('kpis').innerHTML = [
        { k: '用户总数 / 启用', v: s.totalUsers + ' / ' + s.activeUsers, s: '在线登录态: ' + s.activeAuthSessions },
        { k: '实时活跃 Agent（全局上限）', v: l.totalActiveAgents + ' / ' + l.globalLimits.maxActiveAgents, s: '根会话 ' + l.activeRootSessions + ' · 子代理 ' + l.activeSubagents },
        { k: 'WebSocket 实时连接 / 沙箱队列', v: l.activeWsConnections + ' / ' + l.globalLimits.maxWsConnections, s: '沙箱执行中 ' + sq.running + '/' + sq.limits.maxConcurrentGlobal + ' · 排队 ' + sq.queued },
        { k: '服务端内存 (RSS / Heap)', v: l.memoryMb.rss + ' MB', s: 'Heap ' + l.memoryMb.heapUsed + ' MB · 今日请求 ' + s.todayRequests },
      ].map(x => '<div class="kpi"><div class="k">' + esc(x.k) + '</div><div class="v">' + esc(x.v) + '</div><div class="s">' + esc(x.s) + '</div></div>').join('');

      document.getElementById('lim-agents').value = l.globalLimits.maxActiveAgents;
      document.getElementById('lim-ws').value = l.globalLimits.maxWsConnections;
      document.getElementById('lim-uws').value = l.globalLimits.maxWsPerUser;
      document.getElementById('lim-signup').value = String(Boolean(ov.allowOpenSignup));

      document.getElementById('tb-users').innerHTML = usersCache.map(u => {
        const q = u.quota;
        const la = u.liveActive || { rootSessions: 0, subagents: 0, totalAgents: 0, ws: 0 };
        return '<tr>' +
          '<td><b>' + esc(u.username) + '</b><div style="color:var(--muted);font-size:12px">' + esc(u.displayName) + '</div></td>' +
          '<td><span class="badge ' + (u.role === 'admin' ? 'badge-admin' : 'badge-user') + '">' + esc(u.role) + '</span></td>' +
          '<td><span class="badge ' + (u.status === 'active' ? 'badge-active' : 'badge-disabled') + '">' + (u.status === 'active' ? '启用' : '已禁用') + '</span></td>' +
          '<td><div>活跃 <code>' + la.rootSessions + '/' + q.maxActiveSessions + '</code> · WS <code>' + la.ws + '</code></div><div style="color:var(--muted);font-size:12px">历史 ' + (u.ownedSessions ?? 0) + ' 会话 · ' + (u.activeAuthSessions ?? 0) + ' 登录态</div></td>' +
          '<td>' + (u.todayRequests ?? 0) + ' 次 · ' + (u.todayTokens ?? 0) + ' tok</td>' +
          '<td><code>' + q.maxActiveSessions + ' / ' + q.maxSubagentsPerTree + ' / ' + q.maxTotalActiveAgents + '</code></td>' +
          '<td>' +
            (q.allowSandboxAuto ? '<span class="badge badge-active">沙箱Auto</span> ' : '<span class="badge badge-disabled">禁Auto</span> ') +
            (q.allowByok ? '<span class="badge badge-admin">BYOK</span> ' : '') +
            (q.allowPlatformKeys ? '<span class="badge badge-active">平台Key</span>' : '<span class="badge badge-disabled">禁平台Key</span>') +
          '</td>' +
          '<td class="row-actions">' +
            '<button class="btn btn-sm" onclick="openQuota(\\'' + esc(u.id) + '\\')">配额</button>' +
            '<button class="btn btn-sm" onclick="releaseUserSessions(\\'' + esc(u.id) + '\\',\\'' + esc(u.username) + '\\')">释放会话槽</button>' +
            '<button class="btn btn-sm" onclick="toggleStatus(\\'' + esc(u.id) + '\\',\\'' + (u.status === 'active' ? 'disabled' : 'active') + '\\')">' + (u.status === 'active' ? '禁用' : '启用') + '</button>' +
            '<button class="btn btn-sm" onclick="toggleRole(\\'' + esc(u.id) + '\\',\\'' + (u.role === 'admin' ? 'user' : 'admin') + '\\')">改角色</button>' +
            '<button class="btn btn-sm" onclick="resetPw(\\'' + esc(u.id) + '\\')">改密</button>' +
            '<button class="btn btn-sm" onclick="kickUser(\\'' + esc(u.id) + '\\',\\'' + esc(u.username) + '\\')">踢下线</button>' +
            '<button class="btn btn-sm btn-danger" onclick="deleteUser(\\'' + esc(u.id) + '\\',\\'' + esc(u.username) + '\\')">删除</button>' +
          '</td></tr>';
      }).join('');

      document.getElementById('live-queue').innerHTML =
        '沙箱并发执行: <code>' + sq.running + ' / ' + sq.limits.maxConcurrentGlobal + '</code> · 排队等待: <code>' + sq.queued + '</code> · 单用户上限: <code>' + sq.limits.maxConcurrentPerUser + '</code>';
      document.getElementById('tb-live').innerHTML = (liveOps.sessions || []).map(sess =>
        '<tr>' +
          '<td><code>' + esc(sess.sessionId) + '</code></td>' +
          '<td><span class="badge ' + (sess.kind === 'root' ? 'badge-admin' : 'badge-user') + '">' + esc(sess.kind) + '</span></td>' +
          '<td>' + esc(sess.username || sess.userId) + '</td>' +
          '<td><code>' + esc(sess.rootSessionId || '-') + '</code></td>' +
          '<td>' + new Date(sess.startedAt).toLocaleString() + '</td>' +
          '<td>' + sess.elapsedSec + 's</td>' +
          '<td><button class="btn btn-sm btn-danger" onclick="terminateSession(\\'' + esc(sess.sessionId) + '\\')">强制终止</button></td>' +
        '</tr>'
      ).join('') || '<tr><td colspan="7" style="color:var(--muted)">当前没有运行中的活跃会话或 Subagent。</td></tr>';

      document.getElementById('tb-pkeys').innerHTML = pkeysCache.map(k => {
        const allowList = Array.isArray(k.allowedModels) && k.allowedModels.length > 0
          ? k.allowedModels.map(m => '<code>' + esc(m) + '</code>').join(' ')
          : '<span style="color:var(--muted)">全部模型</span>';
        return '<tr>' +
          '<td><span class="badge badge-admin">' + esc(k.provider) + '</span></td>' +
          '<td><b>' + esc(k.label) + '</b>' + (k.isDefault ? ' <span class="badge badge-active">默认</span>' : '') + '</td>' +
          '<td><code>' + esc(k.keyHint) + '</code></td>' +
          '<td><code>' + esc(k.defaultModel || '-') + '</code></td>' +
          '<td style="max-width:220px;line-height:1.7">' + allowList + '</td>' +
          '<td style="color:var(--muted);font-size:12px">' + esc(k.baseUrl || '-') + '</td>' +
          '<td><span class="badge ' + (k.enabled ? 'badge-active' : 'badge-disabled') + '">' + (k.enabled ? '启用' : '停用') + '</span></td>' +
          '<td class="row-actions">' +
            '<button class="btn btn-sm" onclick="testSavedPKey(\\'' + esc(k.id) + '\\',\\'' + esc(k.label) + '\\')">测试连通</button>' +
            '<button class="btn btn-sm" onclick="editPKeyModels(\\'' + esc(k.id) + '\\')">开放模型</button>' +
            '<button class="btn btn-sm" onclick="togglePKey(\\'' + esc(k.id) + '\\',' + (!k.enabled) + ')">' + (k.enabled ? '停用' : '启用') + '</button>' +
            '<button class="btn btn-sm btn-danger" onclick="delPKey(\\'' + esc(k.id) + '\\')">删除</button>' +
          '</td></tr>';
      }).join('') || '<tr><td colspan="8" style="color:var(--muted)">尚未配置平台共享密钥。普通用户仅能使用在「我的模型密钥 (/keys)」中配置的个人 BYOK 密钥。</td></tr>';

      document.getElementById('tb-invites').innerHTML = (invites.invites || []).map(inv => {
        const regUrl = location.origin + '/register?code=' + encodeURIComponent(inv.code);
        return '<tr>' +
          '<td><code>' + esc(inv.code) + '</code></td>' +
          '<td><span class="badge ' + (inv.role === 'admin' ? 'badge-admin' : 'badge-user') + '">' + esc(inv.role) + '</span></td>' +
          '<td>' + inv.usedCount + ' / ' + inv.maxUses + '</td>' +
          '<td>' + (inv.expiresAt ? new Date(inv.expiresAt).toLocaleString() : '永不过期') + '</td>' +
          '<td>' + esc(inv.note) + '</td>' +
          '<td><span class="badge ' + (inv.disabled ? 'badge-disabled' : 'badge-active') + '">' + (inv.disabled ? '已停用' : '有效') + '</span></td>' +
          '<td class="row-actions">' +
            '<button class="btn btn-sm" onclick="navigator.clipboard.writeText(\\'' + esc(regUrl) + '\\')">复制链接</button>' +
            '<button class="btn btn-sm btn-danger" onclick="delInvite(\\'' + esc(inv.code) + '\\')">删除</button>' +
          '</td></tr>';
      }).join('');

      document.getElementById('tb-audit').innerHTML = (audit.logs || []).map(a =>
        '<tr><td>' + new Date(a.createdAt).toLocaleString() + '</td><td>' + esc(a.actorUsername || a.actorUserId || 'system') + '</td><td><code>' + esc(a.action) + '</code></td><td>' + esc(a.targetType + ':' + a.targetId) + '</td><td style="color:var(--muted);max-width:340px;overflow:hidden;text-overflow:ellipsis">' + esc(JSON.stringify(a.details)) + '</td></tr>'
      ).join('');
    }

    window.openQuota = (uid) => {
      const u = usersCache.find(x => x.id === uid);
      if (!u) return;
      document.getElementById('qm-uid').value = u.id;
      document.getElementById('qm-name').textContent = u.username;
      document.getElementById('qm-sessions').value = u.quota.maxActiveSessions;
      document.getElementById('qm-subagents').value = u.quota.maxSubagentsPerTree;
      document.getElementById('qm-total').value = u.quota.maxTotalActiveAgents;
      document.getElementById('qm-reqs').value = u.quota.dailyRequestLimit;
      document.getElementById('qm-tokens').value = u.quota.dailyTokenLimit;
      document.getElementById('qm-disk').value = u.quota.workspaceQuotaMb;
      document.getElementById('qm-auto').value = String(Boolean(u.quota.allowSandboxAuto));
      document.getElementById('qm-net').value = String(Boolean(u.quota.allowSandboxNetwork));
      document.getElementById('qm-byok').value = String(Boolean(u.quota.allowByok));
      document.getElementById('qm-plat').value = String(Boolean(u.quota.allowPlatformKeys));
      document.getElementById('quota-modal').classList.add('open');
    };
    document.getElementById('qm-cancel').onclick = () => document.getElementById('quota-modal').classList.remove('open');
    document.getElementById('f-quota').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const uid = fd.get('userId');
      await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid) + '/quota', {
        method: 'PATCH',
        body: JSON.stringify({
          maxActiveSessions: Number(fd.get('maxActiveSessions')),
          maxSubagentsPerTree: Number(fd.get('maxSubagentsPerTree')),
          maxTotalActiveAgents: Number(fd.get('maxTotalActiveAgents')),
          dailyRequestLimit: Number(fd.get('dailyRequestLimit')),
          dailyTokenLimit: Number(fd.get('dailyTokenLimit')),
          workspaceQuotaMb: Number(fd.get('workspaceQuotaMb')),
          allowSandboxAuto: fd.get('allowSandboxAuto') === 'true',
          allowSandboxNetwork: fd.get('allowSandboxNetwork') === 'true',
          allowByok: fd.get('allowByok') === 'true',
          allowPlatformKeys: fd.get('allowPlatformKeys') === 'true',
        }),
      });
      document.getElementById('quota-modal').classList.remove('open');
      await refreshAll();
    };

    window.releaseUserSessions = async (uid, username) => {
      const res = await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid) + '/release-sessions', { method: 'POST' });
      alert('已释放用户 ' + username + ' 的活跃会话并发槽（共释放 ' + (res.released || 0) + ' 个）');
      await refreshAll();
    };
    window.toggleStatus = async (uid, status) => {
      await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid), { method: 'PATCH', body: JSON.stringify({ status }) });
      await refreshAll();
    };
    window.toggleRole = async (uid, role) => {
      await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid), { method: 'PATCH', body: JSON.stringify({ role }) });
      await refreshAll();
    };
    window.resetPw = async (uid) => {
      const pw = prompt('请输入新密码（至少 6 位）：');
      if (!pw || pw.length < 6) return;
      await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid), { method: 'PATCH', body: JSON.stringify({ password: pw }) });
      alert('密码已更新，该用户需重新登录');
      await refreshAll();
    };
    window.kickUser = async (uid, username) => {
      if (!confirm('确认强制踢下线用户 ' + username + '？其所有登录态、WebSocket 连接与活跃会话配额将被立即释放。')) return;
      const res = await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid) + '/kick', { method: 'POST' });
      alert('已踢下线 ' + username + '（关闭 ' + (res.closedSockets || 0) + ' 个实时连接）');
      await refreshAll();
    };
    window.deleteUser = async (uid, username) => {
      const action = prompt('删除用户 ' + username + ' 时如何处理其工作区目录？请输入 archive（归档，推荐）、purge（彻底删除）或 keep（保留原位）：', 'archive');
      if (!action) return;
      const clean = ['archive', 'purge', 'keep'].includes(action.trim()) ? action.trim() : 'archive';
      await api('/api/dsh-server/admin/users/' + encodeURIComponent(uid) + '?workspaceAction=' + encodeURIComponent(clean), { method: 'DELETE' });
      alert('用户 ' + username + ' 已删除（工作区处理: ' + clean + '）');
      await refreshAll();
    };
    window.terminateSession = async (sid) => {
      if (!confirm('确认强制终止会话 ' + sid + ' 并释放其并发占用？')) return;
      await api('/api/dsh-server/admin/sessions/' + encodeURIComponent(sid) + '/terminate', { method: 'POST' });
      await refreshAll();
    };
    window.delInvite = async (code) => {
      await api('/api/dsh-server/admin/invites/' + encodeURIComponent(code), { method: 'DELETE' });
      await refreshAll();
    };
    function renderKeyTestResult(el, label, r) {
      if (r.ok) {
        const ids = (r.models || []).slice(0, 12).map(m => '<code>' + esc(m.id) + '</code>').join(' ');
        const more = (r.models || []).length > 12 ? ' 等共 ' + r.models.length + ' 个' : '';
        el.innerHTML = '<span class="ok">✓ [' + esc(label) + '] 连通成功（' + r.latencyMs + 'ms）</span>' +
          (ids ? ' · 发现模型：' + ids + more : ' · 接口可用');
      } else {
        el.innerHTML = '<span class="err">✗ [' + esc(label) + '] 连通失败（' + (r.latencyMs || 0) + 'ms）：' + esc(r.error || '未知错误') + '</span>';
      }
    }
    window.testSavedPKey = async (id, label) => {
      const out = document.getElementById('pkey-test-out');
      out.textContent = '正在测试平台密钥「' + label + '」连通性...';
      try {
        const r = await api('/api/dsh-server/admin/platform-keys/test', { method: 'POST', body: JSON.stringify({ keyId: id }) });
        renderKeyTestResult(out, label, r);
      } catch (err) {
        out.innerHTML = '<span class="err">测试异常：' + esc(err.message) + '</span>';
      }
    };
    window.editPKeyModels = async (id) => {
      const k = pkeysCache.find(x => x.id === id);
      if (!k) return;
      const cur = Array.isArray(k.allowedModels) ? k.allowedModels.join(', ') : '';
      const next = prompt('请输入允许向普通用户开放的模型 ID 白名单（逗号分隔，留空表示开放该渠道全部模型）：', cur);
      if (next === null) return;
      await api('/api/dsh-server/admin/platform-keys/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify({ allowedModels: parseModelList(next) }),
      });
      await refreshAll();
    };
    window.togglePKey = async (id, enabled) => {
      await api('/api/dsh-server/admin/platform-keys/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refreshAll();
    };
    window.delPKey = async (id) => {
      await api('/api/dsh-server/admin/platform-keys/' + encodeURIComponent(id), { method: 'DELETE' });
      await refreshAll();
    };

    document.getElementById('btn-test-new-pkey').onclick = async () => {
      const out = document.getElementById('pkey-test-out');
      const fd = new FormData(document.getElementById('f-create-pkey'));
      const apiKey = String(fd.get('apiKey') || '').trim();
      if (!apiKey) { out.innerHTML = '<span class="err">请先填入 API Key 再测试</span>'; return; }
      out.textContent = '正在测试密钥连通性并拉取可用模型...';
      try {
        const r = await api('/api/dsh-server/admin/platform-keys/test', {
          method: 'POST',
          body: JSON.stringify({
            provider: fd.get('provider'),
            apiKey,
            baseUrl: fd.get('baseUrl'),
          }),
        });
        renderKeyTestResult(out, String(fd.get('label') || fd.get('provider')), r);
      } catch (err) {
        out.innerHTML = '<span class="err">测试失败：' + esc(err.message) + '</span>';
      }
    };

    document.getElementById('f-create-user').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await api('/api/dsh-server/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username: fd.get('username'),
          displayName: fd.get('displayName'),
          password: fd.get('password'),
          role: fd.get('role'),
        }),
      });
      e.target.reset();
      await refreshAll();
    };

    document.getElementById('f-create-pkey').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await api('/api/dsh-server/admin/platform-keys', {
        method: 'POST',
        body: JSON.stringify({
          provider: fd.get('provider'),
          label: fd.get('label'),
          apiKey: fd.get('apiKey'),
          defaultModel: fd.get('defaultModel'),
          allowedModels: parseModelList(fd.get('allowedModels')),
          baseUrl: fd.get('baseUrl'),
          isDefault: true,
        }),
      });
      e.target.reset();
      await refreshAll();
    };

    document.getElementById('f-create-invite').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await api('/api/dsh-server/admin/invites', {
        method: 'POST',
        body: JSON.stringify({
          role: fd.get('role'),
          maxUses: Number(fd.get('maxUses')),
          expiresHours: Number(fd.get('expiresHours')),
          note: fd.get('note'),
        }),
      });
      e.target.reset();
      await refreshAll();
    };

    document.getElementById('f-limits').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await api('/api/dsh-server/admin/limits', {
        method: 'PATCH',
        body: JSON.stringify({
          maxActiveAgents: Number(fd.get('maxActiveAgents')),
          maxWsConnections: Number(fd.get('maxWsConnections')),
          maxWsPerUser: Number(fd.get('maxWsPerUser')),
          allowOpenSignup: fd.get('allowOpenSignup') === 'true',
        }),
      });
      document.getElementById('lim-msg').textContent = '已保存并实时生效';
      setTimeout(() => (document.getElementById('lim-msg').textContent = ''), 2500);
      await refreshAll();
    };

    function fmtUptime(sec) {
      sec = Math.max(0, Math.floor(Number(sec || 0)));
      const d = Math.floor(sec / 86400);
      const h = Math.floor((sec % 86400) / 3600);
      const m = Math.floor((sec % 3600) / 60);
      return (d > 0 ? d + '天 ' : '') + h + '小时 ' + m + '分';
    }

    function fmtAxisTime(iso, range) {
      const dt = new Date(iso);
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      if (range === '7d') {
        return String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0') + ' ' + hh + ':' + mm;
      }
      return hh + ':' + mm;
    }

    function barClass(pct) {
      if (pct >= 85) return 'bar-fill danger';
      if (pct >= 70) return 'bar-fill warn';
      return 'bar-fill';
    }

    function renderSvgChart(containerId, points, seriesList, opts) {
      const el = document.getElementById(containerId);
      if (!el) return;
      if (!points || points.length === 0) {
        el.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:30px 0;text-align:center">暂无历史采样点</div>';
        return;
      }
      const W = 520;
      const H = 175;
      const padL = 42;
      const padR = 12;
      const padT = 12;
      const padB = 26;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const unit = (opts && opts.unit) || '';
      const fixedMax = opts && opts.maxY ? opts.maxY : null;
      let maxVal = fixedMax || 1;
      if (!fixedMax) {
        for (const s of seriesList) {
          for (const p of points) {
            const v = Number(s.get(p) || 0);
            if (v > maxVal) maxVal = v;
          }
        }
        maxVal = maxVal <= 1 ? 1 : Math.ceil(maxVal * 1.15);
      }

      const xOf = (idx) => points.length <= 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
      const yOf = (val) => {
        const clamped = Math.max(0, Math.min(maxVal, Number(val || 0)));
        return padT + plotH - (clamped / maxVal) * plotH;
      };

      const gridLines = [0, 0.25, 0.5, 0.75, 1].map(frac => {
        const y = (padT + plotH * (1 - frac)).toFixed(1);
        const label = Math.round(maxVal * frac * 10) / 10;
        return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="rgba(148,163,184,.14)" stroke-dasharray="3,3" />' +
          '<text x="' + (padL - 6) + '" y="' + (Number(y) + 3.5).toFixed(1) + '" text-anchor="end" fill="#64748b" font-size="10">' + label + unit + '</text>';
      }).join('');

      const xTicks = [];
      if (points.length === 1) {
        xTicks.push({ idx: 0, x: padL + plotW / 2 });
      } else {
        const tickIdx = [0, Math.floor((points.length - 1) / 2), points.length - 1];
        for (const i of tickIdx) xTicks.push({ idx: i, x: xOf(i) });
      }
      const xAxisHtml = xTicks.map(t =>
        '<text x="' + t.x.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + (t.idx === 0 ? 'start' : t.idx === points.length - 1 ? 'end' : 'middle') + '" fill="#64748b" font-size="10">' + esc(fmtAxisTime(points[t.idx].sampledAt, monitorRange)) + '</text>'
      ).join('');

      const seriesSvg = seriesList.map((s, si) => {
        const coords = points.map((p, idx) => [xOf(idx), yOf(s.get(p))]);
        if (coords.length === 1) {
          const c = coords[0];
          return '<circle cx="' + c[0].toFixed(1) + '" cy="' + c[1].toFixed(1) + '" r="4" fill="' + s.color + '" />';
        }
        const pathD = coords.map((c, idx) => (idx === 0 ? 'M' : 'L') + c[0].toFixed(1) + ',' + c[1].toFixed(1)).join(' ');
        const areaD = pathD + ' L' + coords[coords.length - 1][0].toFixed(1) + ',' + (padT + plotH).toFixed(1) + ' L' + coords[0][0].toFixed(1) + ',' + (padT + plotH).toFixed(1) + ' Z';
        const last = coords[coords.length - 1];
        const fill = si === 0 ? '<path d="' + areaD + '" fill="' + s.color + '" fill-opacity="0.14" />' : '';
        return fill +
          '<path d="' + pathD + '" fill="none" stroke="' + s.color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />' +
          '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.2" fill="' + s.color + '" />';
      }).join('');

      el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' +
        gridLines + seriesSvg + xAxisHtml + '</svg>';
    }

    async function loadMonitor() {
      const m = await api('/api/dsh-server/admin/metrics?range=' + encodeURIComponent(monitorRange));
      const h = m.host;
      const c = m.current;
      const s = m.summary;
      const tb = m.tables;

      document.getElementById('mon-host-meta').innerHTML =
        '主机 <code>' + esc(h.hostname) + '</code> · ' + esc(h.cpuCores) + ' vCPU (' + esc(h.cpuModel) + ') · ' +
        esc(h.platform) + ' · Node <code>' + esc(h.nodeVersion) + '</code> · 系统运行 ' + esc(fmtUptime(h.hostUptimeSec)) +
        ' · 进程运行 ' + esc(fmtUptime(h.processUptimeSec)) + ' · 样本数 <code>' + s.sampleCount + '</code>';

      const alerts = m.alerts || [];
      document.getElementById('mon-alerts').innerHTML = alerts.length === 0
        ? '<div class="alert-ok">✓ 硬件与工程状态健康：CPU、内存、磁盘、Event Loop 延迟与审计写入速率均处于安全水位。</div>'
        : alerts.map(a =>
            '<div class="' + (a.severity === 'critical' ? 'alert-crit' : 'alert-warn') + '"><b>' +
              (a.severity === 'critical' ? '🚨 ' : '⚠ ') + esc(a.title) + '</b> — ' + esc(a.detail) +
            '</div>'
          ).join('');

      document.getElementById('mon-kpis').innerHTML = [
        {
          k: 'CPU 利用率 (' + h.cpuCores + ' vCPU)',
          tag: '均 ' + s.cpuAvg + '% · 峰 ' + s.cpuPeak + '%',
          v: c.hostCpuPct + '%',
          pct: c.hostCpuPct,
          s: 'Load Avg (1/5/15m): <code>' + c.load1m + ' / ' + c.load5m + ' / ' + c.load15m + '</code>',
        },
        {
          k: '整机内存 & Node 进程',
          tag: '峰 ' + s.memPeakPct + '% · RSS峰 ' + s.rssPeakMb + 'MB',
          v: c.memPct + '%',
          pct: c.memPct,
          s: '整机 ' + c.memUsedMb + ' / ' + c.memTotalMb + ' MB（可用 ' + c.memAvailableMb + ' MB）<br/>Node RSS <code>' + c.nodeRssMb + ' MB</code> · Heap <code>' + c.nodeHeapUsedMb + '/' + c.nodeHeapTotalMb + ' MB</code>' + (c.swapUsedMb > 0 ? ' · Swap ' + c.swapUsedMb + ' MB' : ''),
        },
        {
          k: '磁盘空间 (' + esc(h.dshHome) + ')',
          tag: '剩 ' + c.diskAvailGb + ' GB',
          v: c.diskPct + '%',
          pct: c.diskPct,
          s: '已用 <code>' + c.diskUsedGb + ' GB</code> / 总容量 <code>' + c.diskTotalGb + ' GB</code>',
        },
        {
          k: 'Event Loop & PostgreSQL',
          tag: 'Loop峰 ' + s.loopP99PeakMs + 'ms',
          v: 'p99 ' + c.eventLoopP99Ms + 'ms',
          pct: Math.min(100, (c.eventLoopP99Ms / 200) * 100),
          s: 'Event Loop p50 <code>' + c.eventLoopP50Ms + 'ms</code> · PG 连接 <code>' + c.pgActiveConns + '/' + c.pgTotalConns + '</code> · DB <code>' + c.pgDbSizeMb + ' MB</code>',
        },
      ].map(card =>
        '<div class="mon-card">' +
          '<div class="k"><span>' + card.k + '</span><span style="font-size:11px">' + esc(card.tag) + '</span></div>' +
          '<div class="v">' + esc(card.v) + '</div>' +
          '<div class="bar-bg"><div class="' + barClass(card.pct) + '" style="width:' + Math.min(100, Math.max(0, card.pct)) + '%"></div></div>' +
          '<div class="s">' + card.s + '</div>' +
        '</div>'
      ).join('');

      const hist = m.history || [];
      document.getElementById('chart-cpu-meta').innerHTML =
        '<span><span class="legend-dot" style="background:#4f8cff"></span>CPU % (峰 ' + s.cpuPeak + '%)</span>' +
        '<span><span class="legend-dot" style="background:#f59e0b"></span>Load 1m × ' + Math.round(100 / Math.max(1, h.cpuCores)) + '%</span>';
      renderSvgChart('chart-cpu', hist, [
        { color: '#4f8cff', get: p => p.hostCpuPct },
        { color: '#f59e0b', get: p => Math.min(100, (p.load1m / Math.max(1, h.cpuCores)) * 100) },
      ], { maxY: 100, unit: '%' });

      document.getElementById('chart-mem-meta').innerHTML =
        '<span><span class="legend-dot" style="background:#22c55e"></span>整机内存 % (峰 ' + s.memPeakPct + '%)</span>' +
        '<span><span class="legend-dot" style="background:#a78bfa"></span>Node RSS / 整机 % (峰 ' + s.rssPeakMb + 'MB)</span>';
      renderSvgChart('chart-mem', hist, [
        { color: '#22c55e', get: p => p.memPct },
        { color: '#a78bfa', get: p => p.memTotalMb > 0 ? Math.min(100, (p.nodeRssMb / p.memTotalMb) * 100) : 0 },
      ], { maxY: 100, unit: '%' });

      document.getElementById('chart-loop-meta').innerHTML =
        '<span><span class="legend-dot" style="background:#f97316"></span>Event Loop p99 ms (峰 ' + s.loopP99PeakMs + 'ms)</span>' +
        '<span><span class="legend-dot" style="background:#38bdf8"></span>活跃 WS (峰 ' + s.wsPeak + ')</span>' +
        '<span><span class="legend-dot" style="background:#ec4899"></span>活跃 Agent (峰 ' + s.agentsPeak + ')</span>';
      renderSvgChart('chart-loop', hist, [
        { color: '#f97316', get: p => p.eventLoopP99Ms },
        { color: '#38bdf8', get: p => p.activeWs },
        { color: '#ec4899', get: p => p.activeAgents },
      ], { unit: '' });

      document.getElementById('tb-mon-tables').innerHTML = [
        ['PostgreSQL 数据库体积', c.pgDbSizeMb + ' MB', '活跃查询连接 ' + c.pgActiveConns + ' / 总连接 ' + c.pgTotalConns],
        ['会话持久化 (session_meta / session_events)', tb.sessions + ' 会话 · ' + tb.sessionEvents + ' 事件', '每批事件实时落盘，容器重启零丢数据'],
        ['用户与模型密钥 (users / provider_keys)', tb.users + ' 用户 · ' + tb.providerKeys + ' 密钥', 'AES-256-GCM 独立加密存储'],
        ['用量计费流水 (usage_logs)', tb.usageLogs + ' 条', 'LLM 流式回调实时写入真实 Token 消耗'],
        ['审计日志 (audit_logs)', tb.auditLogs + ' 条（近 5 分钟 ' + tb.auditLast5m + ' 条）', '已开启同类拒绝 60s 频控去重，防止轮询写爆磁盘'],
        ['监控时序留存 (server_metrics_samples)', tb.metricsSamples + ' 采样点', '每 30 秒采样一次，自动保留 7 天滚动清理'],
      ].map(r => '<tr><td><b>' + esc(r[0]) + '</b></td><td><code>' + esc(r[1]) + '</code></td><td style="color:var(--muted)">' + esc(r[2]) + '</td></tr>').join('');
    }

    document.querySelectorAll('.range-btn').forEach(btn => {
      btn.onclick = () => {
        monitorRange = btn.dataset.range || '6h';
        document.querySelectorAll('.range-btn').forEach(b => b.classList.toggle('active', b === btn));
        loadMonitor().catch(err => alert('加载监控数据失败：' + err.message));
      };
    });

    document.getElementById('btn-sample-now').onclick = async () => {
      const btn = document.getElementById('btn-sample-now');
      btn.disabled = true;
      btn.textContent = '采样中...';
      try {
        await api('/api/dsh-server/admin/metrics/sample', { method: 'POST' });
        await loadMonitor();
      } catch (err) {
        alert('采样失败：' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '立即采样';
      }
    };

    setInterval(() => {
      if (activeTab === 'monitor' && document.getElementById('chk-mon-auto').checked) {
        loadMonitor().catch(() => {});
      }
    }, 15000);

    document.getElementById('btn-refresh').onclick = () => {
      refreshAll();
      if (activeTab === 'monitor') loadMonitor().catch(() => {});
    };
    refreshAll().catch(err => alert('加载管理后台失败：' + err.message));
  </script>
</body>
</html>`
}

/**
 * Per-user BYOK API Key management console (`/keys`):
 * Allows each user to configure their own DeepSeek / Claude / Gemini / OpenAI keys
 * (AES-256-GCM encrypted at rest, strictly isolated per user).
 */
export function renderUserKeysPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>我的模型密钥 · DSH Server</title>
  <script>${renderAuthFallbackHeadScript()}</script>
  <style>
    ${SHARED_CSS}
    .topbar { display:flex; align-items:center; justify-content:space-between; padding:14px 24px; border-bottom:1px solid var(--border); background:rgba(11,15,23,.9); }
    .wrap { max-width:980px; margin:0 auto; padding:24px; }
    .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
    label { display:block; font-size:12px; color:var(--muted); margin-bottom:5px; }
    table { width:100%; border-collapse:collapse; font-size:13px; margin-top:14px; }
    th,td { text-align:left; padding:10px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-size:12px; }
    code { background:#0d1320; padding:2px 6px; border-radius:5px; font-size:12px; border:1px solid var(--border); }
  </style>
</head>
<body>
  <header class="topbar">
    <div style="font-weight:700;font-size:16px">我的模型密钥管理 (BYOK)</div>
    <div style="display:flex;gap:8px">
      <a class="btn btn-sm" href="/">返回 DSH 工作台</a>
      <a class="btn btn-sm btn-danger" href="/logout">退出</a>
    </div>
  </header>
  <main class="wrap">
    <div class="card" style="margin-bottom:20px">
      <h2 style="margin:0 0 8px;font-size:16px">添加个人模型 API Key（DeepSeek / Claude / Gemini / OpenAI）</h2>
      <div style="color:var(--muted);font-size:12px;margin-bottom:14px">
        你的密钥使用 AES-256-GCM 独立加密存储，仅绑定你本人账号使用；其他用户、管理员及沙箱代码均无法读取明文。调用模型时优先使用你自己的 Key，未配置时自动回退到管理员授权的平台共享渠道。
      </div>
      <form id="f-add" class="grid2">
        <div>
          <label>模型供应商</label>
          <select class="input" name="provider" id="sel-prov">
            <option value="deepseek">DeepSeek (deepseek-flash / deepseek-v4-pro / deepseek-chat)</option>
            <option value="anthropic">Anthropic Claude (claude-sonnet-4 / opus)</option>
            <option value="gemini">Google Gemini (gemini-2.5-pro / flash)</option>
            <option value="openai">OpenAI (gpt-4.1 / o4-mini)</option>
            <option value="openai-compatible">自定义 OpenAI 兼容接口</option>
          </select>
        </div>
        <div><label>备注名称</label><input class="input" name="label" placeholder="如：我的 DeepSeek / 个人 Claude" required /></div>
        <div><label>API Key（加密存储）</label><input class="input" name="apiKey" type="password" placeholder="sk-... / AIza..." required minlength="8" /></div>
        <div><label>默认模型（选填）</label><input class="input" name="defaultModel" id="inp-def-model" placeholder="留空使用供应商推荐模型" /></div>
        <div><label>自定义 Base URL（选填）</label><input class="input" name="baseUrl" placeholder="留空使用官方 API 地址" /></div>
        <div style="display:flex;align-items:flex-end;gap:8px">
          <button class="btn" type="button" id="btn-test-key" style="flex:1">测试连通 & 拉取模型</button>
          <button class="btn btn-primary" type="submit" style="flex:1">保存加密密钥</button>
        </div>
      </form>
      <div id="key-test-out" style="font-size:12.5px;color:var(--muted);margin-top:10px;line-height:1.7"></div>
      <div class="err" id="err"></div>
    </div>

    <div class="card" style="margin-bottom:20px">
      <h2 style="margin:0 0 6px;font-size:16px">我已保存的密钥</h2>
      <table>
        <thead><tr><th>供应商</th><th>名称</th><th>掩码</th><th>默认模型</th><th>状态</th><th>操作</th></tr></thead>
        <tbody id="tb-my"></tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin:0 0 6px;font-size:16px">平台管理员已开放的共享渠道（无需自备 Key）</h2>
      <div id="plat-list" style="color:var(--muted);font-size:13px;margin-top:8px;line-height:1.8"></div>
    </div>
  </main>
  <script>
    function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
    function renderTestOut(label, r) {
      const out = document.getElementById('key-test-out');
      if (r.ok) {
        const pills = (r.models || []).slice(0, 12).map(m =>
          '<button type="button" class="btn btn-sm" style="margin:2px 4px 2px 0;padding:2px 8px;font-size:11.5px" onclick="pickModel(\\'' + esc(m.id) + '\\')">' + esc(m.id) + '</button>'
        ).join('');
        const more = (r.models || []).length > 12 ? ' 等共 ' + r.models.length + ' 个' : '';
        out.innerHTML = '<span class="ok">✓ [' + esc(label) + '] 连通成功（' + r.latencyMs + 'ms）</span>' +
          (pills ? '<div style="margin-top:4px">可用模型（点击填入默认模型）：' + pills + more + '</div>' : ' · 接口认证通过');
      } else {
        out.innerHTML = '<span class="err">✗ [' + esc(label) + '] 连通失败（' + (r.latencyMs || 0) + 'ms）：' + esc(r.error || '认证或网络错误') + '</span>';
      }
    }
    window.pickModel = (id) => { document.getElementById('inp-def-model').value = id; };
    async function load(){
      const res = await fetch('/api/dsh-server/keys');
      const data = await res.json();
      if(!res.ok){ document.getElementById('err').textContent = data.error || '加载失败'; return; }
      document.getElementById('tb-my').innerHTML = (data.userKeys||[]).map(k =>
        '<tr>' +
          '<td><span class="badge badge-admin">' + esc(k.provider) + '</span></td>' +
          '<td><b>' + esc(k.label) + '</b>' + (k.isDefault ? ' <span class="badge badge-active">默认</span>' : '') + '</td>' +
          '<td><code>' + esc(k.keyHint) + '</code></td>' +
          '<td><code>' + esc(k.defaultModel || '-') + '</code></td>' +
          '<td><span class="badge ' + (k.enabled ? 'badge-active' : 'badge-disabled') + '">' + (k.enabled ? '启用' : '停用') + '</span></td>' +
          '<td style="display:flex;gap:6px;flex-wrap:wrap">' +
            '<button class="btn btn-sm" onclick="testSaved(\\'' + esc(k.id) + '\\',\\'' + esc(k.label) + '\\')">测试连通</button>' +
            '<button class="btn btn-sm" onclick="setDef(\\'' + esc(k.id) + '\\')">设为默认</button>' +
            '<button class="btn btn-sm" onclick="toggle(\\'' + esc(k.id) + '\\',' + (!k.enabled) + ')">' + (k.enabled ? '停用' : '启用') + '</button>' +
            '<button class="btn btn-sm btn-danger" onclick="del(\\'' + esc(k.id) + '\\')">删除</button>' +
          '</td></tr>'
      ).join('') || '<tr><td colspan="6" style="color:var(--muted)">暂未添加个人密钥。</td></tr>';

      const plats = data.platformProviders || [];
      document.getElementById('plat-list').innerHTML = plats.length
        ? plats.map(p => {
            const allow = Array.isArray(p.allowedModels) && p.allowedModels.length > 0
              ? ' · 开放模型: ' + p.allowedModels.join(', ')
              : ' · 开放全部模型';
            return '<div style="margin-bottom:6px"><span class="badge badge-active">' + esc(p.provider) + '</span> <b>' + esc(p.label) + '</b>' + esc(allow) + '</div>';
          }).join('')
        : '当前管理员未向普通用户开放平台共享渠道，请先在上方添加你的个人 API Key。';
    }
    window.testSaved = async (id, label) => {
      const out = document.getElementById('key-test-out');
      out.textContent = '正在测试密钥「' + label + '」连通性...';
      const res = await fetch('/api/dsh-server/keys/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyId: id }),
      });
      const r = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
      renderTestOut(label, r);
    };
    window.setDef = async (id) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'PATCH', headers:{'content-type':'application/json'}, body: JSON.stringify({ isDefault: true }) }); await load(); };
    window.toggle = async (id, enabled) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'PATCH', headers:{'content-type':'application/json'}, body: JSON.stringify({ enabled }) }); await load(); };
    window.del = async (id) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'DELETE' }); await load(); };
    document.getElementById('btn-test-key').onclick = async () => {
      const err = document.getElementById('err'); err.textContent = '';
      const out = document.getElementById('key-test-out');
      const fd = new FormData(document.getElementById('f-add'));
      const apiKey = String(fd.get('apiKey') || '').trim();
      if (!apiKey) { out.innerHTML = '<span class="err">请先填入 API Key 再测试</span>'; return; }
      out.textContent = '正在测试密钥连通性并拉取可用模型...';
      const res = await fetch('/api/dsh-server/keys/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: fd.get('provider'),
          apiKey,
          baseUrl: fd.get('baseUrl'),
        }),
      });
      const r = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
      renderTestOut(String(fd.get('label') || fd.get('provider')), r);
    };
    document.getElementById('f-add').onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById('err'); err.textContent = '';
      const fd = new FormData(e.target);
      const res = await fetch('/api/dsh-server/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: fd.get('provider'),
          label: fd.get('label'),
          apiKey: fd.get('apiKey'),
          defaultModel: fd.get('defaultModel'),
          baseUrl: fd.get('baseUrl'),
          isDefault: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '保存失败'; return; }
      e.target.reset();
      await load();
    };
    load();
  </script>
</body>
</html>`
}

/**
 * Self-service User Account & Usage Console (`/account`):
 * - Real today + 7-day token/request/sandbox usage breakdown from PostgreSQL
 * - Live workspace disk quota bar (`workspaceBytes / workspaceQuotaMb`)
 * - Self-service password change (auto-revokes all other logged-in devices)
 */
export function renderUserAccountPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>我的账号与用量 · DSH Server</title>
  <script>${renderAuthFallbackHeadScript()}</script>
  <style>
    ${SHARED_CSS}
    .topbar { display:flex; align-items:center; justify-content:space-between; padding:14px 24px; border-bottom:1px solid var(--border); background:rgba(11,15,23,.9); }
    .wrap { max-width:980px; margin:0 auto; padding:24px; }
    .grid4 { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; margin-bottom:20px; }
    .kpi { background:var(--panel); border:1px solid var(--border); border-radius:var(--radius); padding:16px 18px; }
    .kpi .k { font-size:12px; color:var(--muted); }
    .kpi .v { font-size:22px; font-weight:700; margin-top:6px; }
    .kpi .s { font-size:12px; color:var(--muted); margin-top:4px; }
    .bar-bg { height:8px; border-radius:999px; background:#0d1320; border:1px solid var(--border); overflow:hidden; margin-top:8px; }
    .bar-fill { height:100%; background:var(--primary); transition:width .25s ease; }
    .bar-fill.warn { background:var(--warn); }
    .bar-fill.danger { background:var(--danger); }
    .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
    label { display:block; font-size:12px; color:var(--muted); margin-bottom:5px; }
    table { width:100%; border-collapse:collapse; font-size:13px; margin-top:10px; }
    th,td { text-align:left; padding:10px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-size:12px; }
    code { background:#0d1320; padding:2px 6px; border-radius:5px; font-size:12px; border:1px solid var(--border); }
  </style>
</head>
<body>
  <header class="topbar">
    <div style="font-weight:700;font-size:16px">我的账号与资源用量</div>
    <div style="display:flex;gap:8px">
      <a class="btn btn-sm" href="/">返回 DSH 工作台</a>
      <a class="btn btn-sm" href="/keys">模型密钥</a>
      <a class="btn btn-sm btn-danger" href="/logout">退出</a>
    </div>
  </header>
  <main class="wrap">
    <div class="grid4" id="acct-kpis"></div>

    <div class="card" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <h2 style="margin:0;font-size:16px">专属沙箱工作区磁盘配额</h2>
        <span id="disk-label" style="font-size:13px;color:var(--muted)">计算中...</span>
      </div>
      <div class="bar-bg"><div class="bar-fill" id="disk-bar" style="width:0%"></div></div>
      <div style="color:var(--muted);font-size:12px;margin-top:8px" id="sandbox-path"></div>
    </div>

    <div class="card" style="margin-bottom:20px">
      <h2 style="margin:0 0 6px;font-size:16px">近 7 天真实调用与 Token 消耗明细</h2>
      <table>
        <thead><tr><th>日期 (UTC)</th><th>请求次数</th><th>输入 Token</th><th>输出 Token</th><th>总 Token</th><th>沙箱执行</th></tr></thead>
        <tbody id="tb-usage"></tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:16px">修改登录密码</h2>
      <div style="color:var(--muted);font-size:12px;margin-bottom:14px">修改密码后当前浏览器保持登录，其他设备上的历史会话将立即吊销下线。</div>
      <form id="f-pw" class="grid2" style="max-width:640px">
        <div><label>当前密码</label><input class="input" type="password" name="currentPassword" required autocomplete="current-password" /></div>
        <div><label>新密码（至少 6 位）</label><input class="input" type="password" name="newPassword" required minlength="6" autocomplete="new-password" /></div>
        <div><label>确认新密码</label><input class="input" type="password" name="confirmPassword" required minlength="6" autocomplete="new-password" /></div>
        <div style="display:flex;align-items:flex-end"><button class="btn btn-primary" style="width:100%" type="submit">更新密码</button></div>
      </form>
      <div class="err" id="pw-err"></div>
      <div class="ok" id="pw-ok"></div>
    </div>
  </main>
  <script>
    function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
    function fmtMb(bytes){ return (Number(bytes || 0) / (1024 * 1024)).toFixed(2); }
    async function load() {
      const [meRes, uRes] = await Promise.all([
        fetch('/api/dsh-server/me'),
        fetch('/api/dsh-server/account/usage?days=7'),
      ]);
      const me = await meRes.json();
      const u = await uRes.json();
      if (!meRes.ok || !uRes.ok) { location.href = '/login'; return; }

      const q = me.quota || {};
      const today = (u.usage && u.usage.today) || { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, sandboxExecs: 0 };
      const active = me.activeCounts || { rootSessions: 0, subagents: 0, totalAgents: 0, ws: 0 };
      document.getElementById('acct-kpis').innerHTML = [
        { k: '账号身份', v: me.user.displayName || me.user.username, s: '@' + me.user.username + ' · ' + me.user.role },
        { k: '今日请求数 / 日限额', v: today.requests + ' / ' + q.dailyRequestLimit, s: '沙箱执行 ' + today.sandboxExecs + ' 次' },
        { k: '今日真实 Token / 日限额', v: today.totalTokens + ' / ' + q.dailyTokenLimit, s: '输入 ' + today.promptTokens + ' · 输出 ' + today.completionTokens },
        { k: '当前活跃 Agent / 上限', v: active.totalAgents + ' / ' + q.maxTotalActiveAgents, s: '会话 ' + active.rootSessions + '/' + q.maxActiveSessions + ' · WS ' + active.ws },
      ].map(x => '<div class="kpi"><div class="k">' + esc(x.k) + '</div><div class="v">' + esc(x.v) + '</div><div class="s">' + esc(x.s) + '</div></div>').join('');

      const usedMb = Number(u.workspaceBytes || 0) / (1024 * 1024);
      const capMb = Number(u.workspaceQuotaMb || q.workspaceQuotaMb || 2048);
      const pct = Math.min(100, capMb > 0 ? Math.round((usedMb / capMb) * 1000) / 10 : 0);
      const bar = document.getElementById('disk-bar');
      bar.style.width = pct + '%';
      bar.className = 'bar-fill' + (pct >= 90 ? ' danger' : pct >= 70 ? ' warn' : '');
      document.getElementById('disk-label').textContent = fmtMb(u.workspaceBytes) + ' MB / ' + capMb + ' MB (' + pct + '%)';
      document.getElementById('sandbox-path').innerHTML = '沙箱目录：<code>' + esc(me.user.sandboxRoot) + '</code> · 沙箱完全授权：' + (q.allowSandboxAuto ? '已允许 (workspace-auto)' : '未开启');

      const daily = (u.usage && u.usage.daily) || [];
      document.getElementById('tb-usage').innerHTML = daily.map(d =>
        '<tr><td><code>' + esc(d.date) + '</code></td><td>' + d.requests + '</td><td>' + d.promptTokens + '</td><td>' + d.completionTokens + '</td><td><b>' + d.totalTokens + '</b></td><td>' + d.sandboxExecs + '</td></tr>'
      ).join('') || '<tr><td colspan="6" style="color:var(--muted)">近 7 天暂无调用记录。</td></tr>';
    }

    document.getElementById('f-pw').onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById('pw-err');
      const ok = document.getElementById('pw-ok');
      err.textContent = ''; ok.textContent = '';
      const fd = new FormData(e.target);
      const cur = String(fd.get('currentPassword') || '');
      const next = String(fd.get('newPassword') || '');
      const conf = String(fd.get('confirmPassword') || '');
      if (next !== conf) { err.textContent = '两次输入的新密码不一致'; return; }
      const res = await fetch('/api/dsh-server/account/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: cur, newPassword: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '密码修改失败'; return; }
      e.target.reset();
      ok.textContent = '密码已更新，其他设备会话已自动下线。';
    };

    load();
  </script>
</body>
</html>`
}

/**
 * Lightweight client script injected into the native DSH 0.4.0 Web UI via
 * `webserver/index-inject`. Shows user/role/sandbox badge, Account (`/account`),
 * Model Keys (`/keys`), Admin Console link (for admins), Quota popup, and Logout action.
 */
export function renderUserOverlayScript(): string {
  return `(function () {
  if (window.__DSH_SERVER_OVERLAY_MOUNTED__) return;
  window.__DSH_SERVER_OVERLAY_MOUNTED__ = true;
  var info = window.__DSH_SERVER__;
  if (!info || !info.user) return;

  var style = document.createElement('style');
  style.textContent = [
    '#dsh-srv-bar{position:fixed;right:14px;bottom:14px;z-index:99999;display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:999px;background:rgba(15,23,42,.92);color:#e2e8f0;border:1px solid rgba(148,163,184,.28);font:12px/1.2 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);backdrop-filter:blur(8px)}',
    '#dsh-srv-bar a,#dsh-srv-bar button{color:#e2e8f0;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:4px 9px;font-size:12px;cursor:pointer;text-decoration:none}',
    '#dsh-srv-bar a:hover,#dsh-srv-bar button:hover{background:rgba(79,140,255,.28)}',
    '#dsh-srv-bar .role{padding:2px 7px;border-radius:999px;font-weight:600;background:rgba(79,140,255,.22);color:#93c5fd}'
  ].join('');
  document.head.appendChild(style);

  var bar = document.createElement('div');
  bar.id = 'dsh-srv-bar';
  var nameEl = document.createElement('span');
  nameEl.textContent = info.user.displayName || info.user.username;
  var roleEl = document.createElement('span');
  roleEl.className = 'role';
  roleEl.textContent = info.isAdmin ? 'Admin' : 'Sandbox';
  bar.appendChild(nameEl);
  bar.appendChild(roleEl);

  var studioLink = document.createElement('a');
  studioLink.href = '/studio';
  studioLink.textContent = '工作台定制';
  bar.appendChild(studioLink);

  if (info.safeMode || location.search.indexOf('safe_mode=1') !== -1) {
    var safeBadge = document.createElement('span');
    safeBadge.className = 'role';
    safeBadge.style.background = 'rgba(245,158,11,.24)';
    safeBadge.style.color = '#fcd34d';
    safeBadge.textContent = '安全模式';
    bar.appendChild(safeBadge);
  }

  var acctLink = document.createElement('a');
  acctLink.href = '/account';
  acctLink.textContent = '账号';
  bar.appendChild(acctLink);

  var keysLink = document.createElement('a');
  keysLink.href = '/keys';
  keysLink.textContent = '模型密钥';
  bar.appendChild(keysLink);

  if (info.isAdmin) {
    var adminLink = document.createElement('a');
    adminLink.href = '/admin';
    adminLink.textContent = '管理后台';
    bar.appendChild(adminLink);
  }

  var infoBtn = document.createElement('button');
  infoBtn.type = 'button';
  infoBtn.textContent = '配额';
  infoBtn.onclick = function () {
    var q = info.quota || {};
    alert(
      '用户: ' + info.user.username + ' (' + info.user.role + ')\\n' +
      '专属沙箱目录: ' + info.user.sandboxRoot + '\\n' +
      '并发上限: ' + q.maxActiveSessions + ' 活跃会话 / 每树 ' + q.maxSubagentsPerTree + ' 子代理 / 总计 ' + q.maxTotalActiveAgents + ' Agent\\n' +
      '日限额: ' + q.dailyRequestLimit + ' 请求 / ' + q.dailyTokenLimit + ' Tokens\\n' +
      '工作区磁盘配额: ' + q.workspaceQuotaMb + ' MB\\n' +
      '沙箱内完全授权: ' + (q.allowSandboxAuto ? '已允许 (workspace-auto)' : '未开启') + '\\n' +
      '自带模型 Key (BYOK): ' + (q.allowByok ? '已允许' : '未开启')
    );
  };
  bar.appendChild(infoBtn);

  var logoutLink = document.createElement('a');
  logoutLink.href = '/logout';
  logoutLink.textContent = '退出';
  bar.appendChild(logoutLink);

  document.body.appendChild(bar);

  if (!info.isAdmin && typeof fetch === 'function') {
    fetch('/api/dsh-server/me', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (me) {
        if (!me || !Array.isArray(me.effectiveProviders)) return;
        if (me.effectiveProviders.length === 0) {
          keysLink.textContent = '模型密钥 · 待配置';
          keysLink.style.background = 'rgba(245,158,11,.26)';
          keysLink.style.borderColor = 'rgba(245,158,11,.55)';
          keysLink.style.color = '#fde68a';
          keysLink.title = '当前账号尚无可用模型密钥，请先添加个人 BYOK Key 或联系管理员开放平台共享密钥';
        }
      })
      .catch(function () {});
  }
})();`
}

/**
 * Per-user Frontend Customization Studio (`/studio`):
 * - Tab 1: Declarative theme, wallpaper/gradient, custom brand name, CSS variables,
 *          per-user feature toggles (OpenUI, right-sidebar iframe browser, user theme),
 *          plus JSON profile export/import & Safe Mode entry.
 * - Tab 2: Personal Frontend Cordis Plugins — create/edit/compile/toggle/delete browser-side
 *          TSX/JSX Cordis plugins that mount exclusively into the current user's DSH SPA slots
 *          (`sidebar.footer.action`, `sidebar.right.pane.tab`, `conversation.hero.frame`, etc.).
 */
export function renderUserStudioPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>工作台定制与前端插件 · DSH Server</title>
  <script>${renderAuthFallbackHeadScript()}</script>
  <style>
    ${SHARED_CSS}
    .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 60px; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
    .topbar h1 { margin: 0; font-size: 22px; }
    .nav-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .tabs { display: flex; gap: 8px; margin-bottom: 18px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .tab-btn { padding: 8px 16px; border-radius: 9px; border: 1px solid transparent; background: transparent; color: var(--muted); cursor: pointer; font-weight: 600; }
    .tab-btn.active { background: var(--panel-2); color: var(--text); border-color: var(--primary); }
    .pane { display: none; }
    .pane.active { display: block; }
    .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
    textarea.input { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12.5px; line-height: 1.5; resize: vertical; }
    .toggle-row { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border-radius: 10px; border: 1px solid var(--border); background: #0d1320; margin-bottom: 10px; cursor: pointer; }
    .toggle-row input { margin-top: 3px; width: 16px; height: 16px; }
    .toggle-title { font-weight: 600; font-size: 13.5px; color: var(--text); }
    .toggle-desc { font-size: 12px; color: var(--muted); margin-top: 2px; line-height: 1.45; }
    .preset-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
    .tpl-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .tpl-card { padding: 14px; border-radius: 10px; border: 1px solid var(--border); background: #0d1320; display: flex; flex-direction: column; justify-content: space-between; gap: 10px; }
    .tpl-card h4 { margin: 0 0 4px; font-size: 14px; }
    .tpl-card p { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .slot-chip { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; background: rgba(79,140,255,.15); color: #93c5fd; margin-right: 4px; margin-top: 4px; font-family: ui-monospace, monospace; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: middle; }
    th { color: var(--muted); font-weight: 500; }
    .note-box { padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(79,140,255,.32); background: rgba(79,140,255,.08); font-size: 12.5px; color: #cbd5e1; line-height: 1.55; margin-bottom: 16px; }
    .row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <h1>工作台定制与个人前端插件</h1>
        <div style="color:var(--muted);font-size:13px;margin-top:4px" id="studio-sub">正在加载当前用户前端配置…</div>
      </div>
      <div class="nav-actions">
        <a class="btn btn-primary" href="/">返回 DSH 工作台</a>
        <a class="btn" href="/?safe_mode=1" title="跳过所有个人前端插件与自定义主题，用于急救排错">安全模式进入</a>
        <a class="btn" href="/keys">模型密钥</a>
        <a class="btn" href="/account">账号与用量</a>
        <a class="btn" href="/logout">退出</a>
      </div>
    </div>

    <div class="note-box">
      <b>前端全开放 · 后端强隔离：</b>这里保存的主题、功能开关与个人前端 Cordis 插件仅绑定到<b>你的个人账号</b>，由服务端 <code>Per-User Boot Composer</code> 在你打开工作台时实时拼装到专属 <code>__DSH_BOOT__</code> 中，不同用户可同时拥有完全不同的界面与插槽组件，互不干扰。若自定义插件异常，随时可点上方「安全模式进入」(<code>/?safe_mode=1</code>) 一键跳过。
    </div>

    <div class="tabs">
      <button class="tab-btn active" data-tab="profile">外观主题与功能开关</button>
      <button class="tab-btn" data-tab="plugins">我的前端 Cordis 插件 (<span id="plugin-count">0</span>)</button>
    </div>

    <!-- Tab 1: Profile & Feature Toggles -->
    <div class="pane active" id="pane-profile">
      <form id="f-profile">
        <div class="grid2">
          <div class="card">
            <h3 style="margin:0 0 12px">专属功能开关</h3>
            <label class="toggle-row">
              <input type="checkbox" name="feat_openui" checked />
              <div>
                <div class="toggle-title">OpenUI 生成式 UI 渲染器</div>
                <div class="toggle-desc">启用后，AI 输出的 <code>\`\`\`openui</code> 代码块或调用 <code>render_openui</code> 工具时，自动在聊天中渲染交互式卡片、指标、表格与图表。</div>
              </div>
            </label>
            <label class="toggle-row">
              <input type="checkbox" name="feat_sidebarBrowser" checked />
              <div>
                <div class="toggle-title">右侧边栏内置沙箱浏览器 (iframe)</div>
                <div class="toggle-desc">启用官方 <code>ui-sidebar-browser</code> 插件，在右侧边栏打开网页、文档或在线看板（纯浏览器沙箱隔离）。</div>
              </div>
            </label>
            <label class="toggle-row">
              <input type="checkbox" name="feat_userTheme" checked />
              <div>
                <div class="toggle-title">个性化主题与背景注入</div>
                <div class="toggle-desc">挂载 <code>@dsh-server/feature-user-theme</code>，将右侧配置的主色、壁纸/渐变、CSS 变量与品牌名注入到你的工作台。</div>
              </div>
            </label>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
              <button class="btn btn-primary" type="submit">保存配置</button>
              <button class="btn" type="button" id="btn-export">导出 JSON</button>
              <button class="btn" type="button" id="btn-import">导入 JSON</button>
              <button class="btn btn-danger" type="button" id="btn-reset">恢复默认</button>
            </div>
            <div class="err" id="profile-err"></div>
            <div class="ok" id="profile-ok"></div>
          </div>

          <div class="card">
            <h3 style="margin:0 0 12px">界面外观与壁纸</h3>
            <div class="field">
              <label>左上角工作台品牌名（挂载至 <code>sidebar.brand.name</code>，留空保持默认）</label>
              <input class="input" name="brandName" maxlength="40" placeholder="例如：My AI Studio" />
            </div>
            <div class="field">
              <label>主题强调色 (Hex / RGB)</label>
              <div style="display:flex;gap:8px;align-items:center">
                <input type="color" id="accent-picker" value="#4f8cff" style="width:44px;height:38px;border:1px solid var(--border);border-radius:8px;background:#0d1320;cursor:pointer" />
                <input class="input" name="accentColor" placeholder="#4f8cff" />
              </div>
            </div>
            <div class="field">
              <label>背景壁纸 URL（仅支持 https/http）或 CSS 渐变</label>
              <input class="input" name="backgroundImage" placeholder="https://... 或 linear-gradient(135deg, #1e1b4b, #0f172a)" />
              <div class="preset-row">
                <button type="button" class="btn btn-sm" data-bg="linear-gradient(135deg, #1e1b4b 0%, #0f172a 55%, #064e3b 100%)">深空极光</button>
                <button type="button" class="btn btn-sm" data-bg="radial-gradient(circle at 20% 20%, #312e81 0%, #0b1120 65%)">星云紫蓝</button>
                <button type="button" class="btn btn-sm" data-bg="linear-gradient(120deg, #431407 0%, #0f172a 60%, #1e293b 100%)">琥珀暮色</button>
                <button type="button" class="btn btn-sm" data-bg="">清除背景</button>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
              <div class="field">
                <label>背景透明度 (0.05 – 0.95)</label>
                <input class="input" type="number" step="0.05" min="0.05" max="0.95" name="backgroundOpacity" value="0.22" />
              </div>
              <div class="field">
                <label>背景模糊像素 (0 – 32 px)</label>
                <input class="input" type="number" min="0" max="32" name="blurPx" value="0" />
              </div>
            </div>
            <div class="field">
              <label>自定义 CSS 变量 JSON（键必须以 <code>--</code> 开头）</label>
              <textarea class="input" name="customCssVars" rows="3" placeholder='{"--dsh-custom-radius": "14px"}'>{}</textarea>
            </div>
          </div>
        </div>
      </form>
    </div>

    <!-- Tab 2: Personal Frontend Cordis Plugins -->
    <div class="pane" id="pane-plugins">
      <div class="card" style="margin-bottom:16px">
        <h3 style="margin:0 0 10px">一键 starter 模板（点击即可一键安装或载入编辑器）</h3>
        <div class="tpl-grid" id="tpl-grid"></div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <h3 style="margin:0">已安装的个人前端插件</h3>
          <button class="btn btn-sm btn-primary" type="button" id="btn-new-plugin">+ 新建空白插件</button>
        </div>
        <table>
          <thead>
            <tr><th>插件名称</th><th>Slug</th><th>挂载插槽</th><th>隔离模式</th><th>版本 / 状态</th><th>操作</th></tr>
          </thead>
          <tbody id="plugin-tbody"></tbody>
        </table>
      </div>

      <div class="card" id="editor-card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
          <h3 style="margin:0" id="editor-title">新建前端 Cordis 插件</h3>
          <span style="font-size:12px;color:var(--muted)">编译白名单：<code>react</code> 及 DSH 客户端 UI 包（禁止导入 Node / 宿主机模块）</span>
        </div>
        <form id="f-plugin">
          <input type="hidden" name="pluginId" value="" />
          <div class="grid2">
            <div class="field">
              <label>插件显示名称</label>
              <input class="input" name="name" required maxlength="80" placeholder="例如：左侧边栏快捷卡片" />
            </div>
            <div class="field">
              <label>插件标识 (slug，小写字母/数字/短横线，创建后固定)</label>
              <input class="input" name="slug" required maxlength="40" placeholder="left-sidebar-card" />
            </div>
          </div>
          <div class="grid2">
            <div class="field">
              <label>描述（可选）</label>
              <input class="input" name="description" maxlength="300" placeholder="说明插件挂载的位置与用途" />
            </div>
            <div class="field">
              <label>隔离模式</label>
              <select class="input" name="isolationMode">
                <option value="none">none（默认主文档，支持全部 UI 插槽与共享 React）</option>
                <option value="style">style（样式作用域隔离）</option>
                <option value="script">script（独立 Script Realm iframe）</option>
                <option value="scriptandstyle">scriptandstyle（脚本 + 样式双隔离）</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label>目标插槽（逗号分隔，仅用于展示标签）</label>
            <input class="input" name="targetSlots" placeholder="sidebar.footer.action" />
          </div>
          <div class="field">
            <label>插件参数配置 JSON（会作为第二个参数 <code>config</code> 传入 <code>apply(ctx, config)</code>）</label>
            <textarea class="input" name="configJson" rows="3">{}</textarea>
          </div>
          <div class="field">
            <label>TypeScript / TSX 源码（导出 <code>export const inject = ['slots']</code> 与 <code>export function apply(ctx, config)</code>）</label>
            <textarea class="input" name="sourceCode" rows="16" required></textarea>
          </div>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-primary" type="submit" id="btn-save-plugin">编译并保存插件</button>
            <label style="display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer">
              <input type="checkbox" name="enabled" checked /> 保存后立即启用
            </label>
          </div>
          <div class="err" id="plugin-err"></div>
          <div class="ok" id="plugin-ok"></div>
        </form>
      </div>
    </div>
  </div>

  <script>
    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    let currentProfile = null;
    let templates = [];
    let plugins = [];

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('pane-' + btn.dataset.tab).classList.add('active');
      };
    });

    const fProfile = document.getElementById('f-profile');
    const accentPicker = document.getElementById('accent-picker');
    accentPicker.oninput = () => { fProfile.accentColor.value = accentPicker.value; };
    fProfile.accentColor.oninput = () => {
      if (/^#[0-9a-fA-F]{6}$/.test(fProfile.accentColor.value.trim())) {
        accentPicker.value = fProfile.accentColor.value.trim();
      }
    };
    document.querySelectorAll('[data-bg]').forEach((b) => {
      b.onclick = () => { fProfile.backgroundImage.value = b.dataset.bg; };
    });

    function fillProfileForm(p) {
      currentProfile = p;
      fProfile.feat_openui.checked = p.features.openui !== false;
      fProfile.feat_sidebarBrowser.checked = p.features.sidebarBrowser !== false;
      fProfile.feat_userTheme.checked = p.features.userTheme !== false;
      fProfile.brandName.value = p.theme.brandName || '';
      fProfile.accentColor.value = p.theme.accentColor || '';
      if (/^#[0-9a-fA-F]{6}$/.test(p.theme.accentColor || '')) accentPicker.value = p.theme.accentColor;
      fProfile.backgroundImage.value = p.theme.backgroundImage || '';
      fProfile.backgroundOpacity.value = p.theme.backgroundOpacity ?? 0.22;
      fProfile.blurPx.value = p.theme.blurPx ?? 0;
      fProfile.customCssVars.value = JSON.stringify(p.theme.customCssVars || {}, null, 2);
    }

    function readProfileForm() {
      let cssVars = {};
      const rawVars = (fProfile.customCssVars.value || '{}').trim();
      if (rawVars) {
        cssVars = JSON.parse(rawVars);
        if (!cssVars || typeof cssVars !== 'object' || Array.isArray(cssVars)) {
          throw new Error('自定义 CSS 变量必须是 JSON 对象');
        }
      }
      return {
        features: {
          openui: fProfile.feat_openui.checked,
          sidebarBrowser: fProfile.feat_sidebarBrowser.checked,
          userTheme: fProfile.feat_userTheme.checked,
        },
        theme: {
          brandName: fProfile.brandName.value.trim(),
          accentColor: fProfile.accentColor.value.trim(),
          backgroundImage: fProfile.backgroundImage.value.trim(),
          backgroundOpacity: Number(fProfile.backgroundOpacity.value || 0.22),
          blurPx: Number(fProfile.blurPx.value || 0),
          customCssVars: cssVars,
        },
        slotPreferences: (currentProfile && currentProfile.slotPreferences) || {},
      };
    }

    fProfile.onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById('profile-err');
      const ok = document.getElementById('profile-ok');
      err.textContent = ''; ok.textContent = '';
      try {
        const payload = readProfileForm();
        const res = await fetch('/api/dsh-server/frontend/profile', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { err.textContent = data.error || '保存失败'; return; }
        fillProfileForm(data.profile);
        ok.textContent = '前端配置已保存到 PostgreSQL！返回或刷新 DSH 工作台即可看到最新效果。';
      } catch (ex) {
        err.textContent = ex.message || String(ex);
      }
    };

    document.getElementById('btn-export').onclick = () => {
      const data = JSON.stringify(currentProfile || {}, null, 2);
      const blob = new Blob([data], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'dsh-frontend-profile.json';
      a.click();
      URL.revokeObjectURL(url);
    };

    document.getElementById('btn-import').onclick = async () => {
      const raw = prompt('粘贴之前导出的 JSON 配置：');
      if (!raw) return;
      const err = document.getElementById('profile-err');
      const ok = document.getElementById('profile-ok');
      err.textContent = ''; ok.textContent = '';
      try {
        const parsed = JSON.parse(raw);
        const res = await fetch('/api/dsh-server/frontend/profile', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(parsed),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { err.textContent = data.error || '导入失败'; return; }
        fillProfileForm(data.profile);
        ok.textContent = '配置已导入并保存！';
      } catch (ex) {
        err.textContent = 'JSON 解析失败：' + (ex.message || String(ex));
      }
    };

    document.getElementById('btn-reset').onclick = async () => {
      if (!confirm('确认恢复默认主题与功能开关吗？')) return;
      const res = await fetch('/api/dsh-server/frontend/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.profile) {
        fillProfileForm(data.profile);
        document.getElementById('profile-ok').textContent = '已恢复默认配置。';
      }
    };

    // ── Plugins Editor ──
    const fPlugin = document.getElementById('f-plugin');
    function resetPluginEditor() {
      fPlugin.pluginId.value = '';
      fPlugin.name.value = '';
      fPlugin.slug.value = '';
      fPlugin.slug.readOnly = false;
      fPlugin.description.value = '';
      fPlugin.isolationMode.value = 'none';
      fPlugin.targetSlots.value = 'sidebar.footer.action';
      fPlugin.configJson.value = '{}';
      fPlugin.sourceCode.value = templates[0] ? templates[0].sourceCode : '';
      fPlugin.enabled.checked = true;
      document.getElementById('editor-title').textContent = '新建前端 Cordis 插件';
      document.getElementById('plugin-err').textContent = '';
      document.getElementById('plugin-ok').textContent = '';
    }

    function loadPluginIntoEditor(p) {
      fPlugin.pluginId.value = p.id;
      fPlugin.name.value = p.name;
      fPlugin.slug.value = p.slug;
      fPlugin.slug.readOnly = true;
      fPlugin.description.value = p.description || '';
      fPlugin.isolationMode.value = p.isolationMode || 'none';
      fPlugin.targetSlots.value = (p.targetSlots || []).join(', ');
      fPlugin.configJson.value = JSON.stringify(p.config || {}, null, 2);
      fPlugin.sourceCode.value = p.sourceCode || '';
      fPlugin.enabled.checked = Boolean(p.enabled);
      document.getElementById('editor-title').textContent = '编辑插件：' + p.name;
      document.getElementById('plugin-err').textContent = '';
      document.getElementById('plugin-ok').textContent = '';
      document.getElementById('editor-card').scrollIntoView({ behavior: 'smooth' });
    }

    function loadTemplateIntoEditor(tpl) {
      fPlugin.pluginId.value = '';
      fPlugin.name.value = tpl.name;
      fPlugin.slug.value = tpl.slug;
      fPlugin.slug.readOnly = false;
      fPlugin.description.value = tpl.description;
      fPlugin.isolationMode.value = 'none';
      fPlugin.targetSlots.value = (tpl.targetSlots || []).join(', ');
      fPlugin.configJson.value = JSON.stringify(tpl.defaultConfig || {}, null, 2);
      fPlugin.sourceCode.value = tpl.sourceCode;
      fPlugin.enabled.checked = true;
      document.getElementById('editor-title').textContent = '从模板新建：' + tpl.name;
      document.getElementById('plugin-err').textContent = '';
      document.getElementById('plugin-ok').textContent = '';
      document.getElementById('editor-card').scrollIntoView({ behavior: 'smooth' });
    }

    async function quickInstallTemplate(tpl) {
      const err = document.getElementById('plugin-err');
      const ok = document.getElementById('plugin-ok');
      err.textContent = ''; ok.textContent = '';
      const existing = plugins.find((p) => p.slug === tpl.slug);
      const url = existing
        ? '/api/dsh-server/frontend/plugins/' + encodeURIComponent(existing.id)
        : '/api/dsh-server/frontend/plugins';
      const method = existing ? 'PATCH' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: tpl.slug,
          name: tpl.name,
          description: tpl.description,
          targetSlots: tpl.targetSlots,
          config: tpl.defaultConfig,
          sourceCode: tpl.sourceCode,
          isolationMode: 'none',
          enabled: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '安装失败'; return; }
      ok.textContent = '已编译并启用「' + tpl.name + '」(rev=' + data.plugin.compiledRev + ')！返回工作台即可生效。';
      await loadPlugins();
    }

    function renderTemplates() {
      const grid = document.getElementById('tpl-grid');
      grid.innerHTML = '';
      templates.forEach((tpl) => {
        const card = document.createElement('div');
        card.className = 'tpl-card';
        card.innerHTML =
          '<div>' +
            '<h4>' + esc(tpl.name) + '</h4>' +
            '<p>' + esc(tpl.description) + '</p>' +
            '<div>' + (tpl.targetSlots || []).map((s) => '<span class="slot-chip">' + esc(s) + '</span>').join('') + '</div>' +
          '</div>' +
          '<div class="row-actions">' +
            '<button type="button" class="btn btn-sm btn-primary" data-install="' + esc(tpl.slug) + '">一键安装并启用</button>' +
            '<button type="button" class="btn btn-sm" data-load="' + esc(tpl.slug) + '">载入编辑器</button>' +
          '</div>';
        card.querySelector('[data-install]').onclick = () => quickInstallTemplate(tpl);
        card.querySelector('[data-load]').onclick = () => loadTemplateIntoEditor(tpl);
        grid.appendChild(card);
      });
    }

    function renderPluginsTable() {
      document.getElementById('plugin-count').textContent = String(plugins.length);
      const tbody = document.getElementById('plugin-tbody');
      if (plugins.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="color:var(--muted)">暂未安装个人前端插件。可点击上方模板一键安装，或在下方编写自定义 TSX 插件。</td></tr>';
        return;
      }
      tbody.innerHTML = '';
      plugins.forEach((p) => {
        const tr = document.createElement('tr');
        tr.innerHTML =
          '<td><b>' + esc(p.name) + '</b><div style="font-size:11.5px;color:var(--muted)">' + esc(p.description) + '</div></td>' +
          '<td><code>' + esc(p.slug) + '</code></td>' +
          '<td>' + (p.targetSlots || []).map((s) => '<span class="slot-chip">' + esc(s) + '</span>').join('') + '</td>' +
          '<td><code>' + esc(p.isolationMode) + '</code></td>' +
          '<td><span class="badge ' + (p.enabled ? 'badge-active' : 'badge-disabled') + '">' + (p.enabled ? '已启用' : '已停用') + '</span> <code style="font-size:11px">' + esc(p.compiledRev) + '</code></td>' +
          '<td class="row-actions"></td>';
        const actions = tr.querySelector('.row-actions');

        const editBtn = document.createElement('button');
        editBtn.className = 'btn btn-sm';
        editBtn.textContent = '编辑';
        editBtn.onclick = () => loadPluginIntoEditor(p);
        actions.appendChild(editBtn);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'btn btn-sm';
        toggleBtn.textContent = p.enabled ? '停用' : '启用';
        toggleBtn.onclick = async () => {
          await fetch('/api/dsh-server/frontend/plugins/' + encodeURIComponent(p.id), {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: !p.enabled }),
          });
          await loadPlugins();
        };
        actions.appendChild(toggleBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-sm btn-danger';
        delBtn.textContent = '删除';
        delBtn.onclick = async () => {
          if (!confirm('确认删除前端插件「' + p.name + '」？')) return;
          await fetch('/api/dsh-server/frontend/plugins/' + encodeURIComponent(p.id), { method: 'DELETE' });
          await loadPlugins();
        };
        actions.appendChild(delBtn);

        tbody.appendChild(tr);
      });
    }

    document.getElementById('btn-new-plugin').onclick = resetPluginEditor;

    fPlugin.onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById('plugin-err');
      const ok = document.getElementById('plugin-ok');
      err.textContent = ''; ok.textContent = '';
      try {
        const cfgText = (fPlugin.configJson.value || '{}').trim();
        const cfg = cfgText ? JSON.parse(cfgText) : {};
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
          throw new Error('插件配置必须是 JSON 对象');
        }
        const slots = fPlugin.targetSlots.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const pluginId = fPlugin.pluginId.value.trim();
        const isEdit = Boolean(pluginId);
        const res = await fetch(
          isEdit ? '/api/dsh-server/frontend/plugins/' + encodeURIComponent(pluginId) : '/api/dsh-server/frontend/plugins',
          {
            method: isEdit ? 'PATCH' : 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              slug: fPlugin.slug.value.trim(),
              name: fPlugin.name.value.trim(),
              description: fPlugin.description.value.trim(),
              targetSlots: slots,
              isolationMode: fPlugin.isolationMode.value,
              config: cfg,
              sourceCode: fPlugin.sourceCode.value,
              enabled: fPlugin.enabled.checked,
            }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { err.textContent = data.error || '编译保存失败'; return; }
        ok.textContent = '编译成功 (rev=' + data.plugin.compiledRev + ', ' + (data.compiledBytes || 0) + ' B)！返回或刷新 DSH 工作台立即生效。';
        await loadPlugins();
        loadPluginIntoEditor(data.plugin);
      } catch (ex) {
        err.textContent = ex.message || String(ex);
      }
    };

    async function loadPlugins() {
      const res = await fetch('/api/dsh-server/frontend/plugins');
      if (res.ok) {
        const data = await res.json();
        plugins = data.plugins || [];
        renderPluginsTable();
      }
    }

    async function init() {
      const [meRes, profRes, tplRes] = await Promise.all([
        fetch('/api/dsh-server/me'),
        fetch('/api/dsh-server/frontend/profile'),
        fetch('/api/dsh-server/frontend/templates'),
      ]);
      if (meRes.status === 401) { location.href = '/login'; return; }
      const me = await meRes.json();
      document.getElementById('studio-sub').textContent =
        '当前用户：' + me.user.username + ' (' + (me.isAdmin ? 'Admin' : '普通沙箱用户') + ') · 修改实时生效于专属工作台';
      if (profRes.ok) {
        const pData = await profRes.json();
        fillProfileForm(pData.profile);
      }
      if (tplRes.ok) {
        const tData = await tplRes.json();
        templates = tData.templates || [];
        renderTemplates();
      }
      await loadPlugins();
      if (!fPlugin.sourceCode.value && templates[0]) {
        fPlugin.sourceCode.value = templates[0].sourceCode;
      }
    }

    init();
  </script>
</body>
</html>`
}

