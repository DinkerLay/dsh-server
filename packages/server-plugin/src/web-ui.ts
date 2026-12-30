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
async function completeAuthRedirect(data, errEl) {
  try {
    const check = await fetch('/api/dsh-server/me', { credentials: 'include' });
    if (check.ok) {
      try { sessionStorage.removeItem('dsh_server_fallback_token'); } catch {}
      location.href = '/';
      return;
    }
  } catch {}
  if (data && data.sessionToken) {
    try { sessionStorage.setItem('dsh_server_fallback_token', data.sessionToken); } catch {}
    location.href = '/?dsh_session=' + encodeURIComponent(data.sessionToken);
    return;
  }
  if (errEl) errEl.textContent = '浏览器阻止了登录 Cookie，请尝试在新窗口打开后重新登录';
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
      if (href === '/' || href === '/admin' || href === '/keys' || href === '/account') {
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
      const err = document.getElementById('err');
      err.textContent = '';
      const fd = new FormData(e.target);
      const res = await fetch('/api/dsh-server/auth/setup', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: fd.get('username'),
          displayName: fd.get('displayName'),
          password: fd.get('password'),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '初始化失败'; return; }
      await completeAuthRedirect(data, err);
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
      const err = document.getElementById('err-login');
      err.textContent = '';
      const fd = new FormData(fLogin);
      const res = await fetch('/api/dsh-server/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: fd.get('username'), password: fd.get('password') }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '登录失败'; return; }
      await completeAuthRedirect(data, err);
    });

    fReg.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = document.getElementById('err-reg');
      err.textContent = '';
      const fd = new FormData(fReg);
      const res = await fetch('/api/dsh-server/auth/register', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          inviteCode: fd.get('inviteCode'),
          username: fd.get('username'),
          displayName: fd.get('displayName'),
          password: fd.get('password'),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { err.textContent = data.error || '注册失败'; return; }
      await completeAuthRedirect(data, err);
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
      <button class="tab-btn" data-tab="live">实时活跃会话与沙箱</button>
      <button class="tab-btn" data-tab="keys">平台模型密钥</button>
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
              <th>用户</th><th>角色</th><th>状态</th><th>会话 / 在线</th><th>今日用量</th><th>并发配额 (会话/子树/总Agent)</th><th>沙箱完全授权 / BYOK</th><th>操作</th>
            </tr>
          </thead>
          <tbody id="tb-users"></tbody>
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
      <div class="section-head">
        <h2>平台共享模型密钥（AES-256-GCM 加密存储 · 普通用户不可见明文）</h2>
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
          <input class="input" name="defaultModel" placeholder="默认模型（选填）" />
          <input class="input" name="baseUrl" placeholder="Base URL（选填）" />
          <button class="btn btn-primary btn-sm" type="submit">+ 添加平台密钥</button>
        </form>
      </div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>供应商</th><th>名称</th><th>掩码</th><th>默认模型</th><th>Base URL</th><th>状态</th><th>操作</th></tr>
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
        <div>• 普通用户已锁定所有 Cordis 插件管理、插件市场、动态 Cordis 执行、全局 Credentials 与全局 Settings 修改接口，并在前端 <code>__DSH_BOOT__</code> 自动裁剪管理面板插件。</div>
        <div>• 已封禁宿主机 <code>danger-full-access</code>，仅开放 <code>read-only</code>、<code>workspace-write</code> 与 <code>workspace-auto</code>（沙箱内完全授权）；<code>web_fetch</code> 已启用双层 SSRF 内网/元数据防护。</div>
        <div>• WebSocket <code>/api/remote.mux</code> 与 <code>$events</code> 流已按用户逐帧隔离，BYOK 密钥运行时动态注入 LLM 并在流式回调中实时核算 Token 写入 PostgreSQL。</div>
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
    const tabs = ['users', 'live', 'keys', 'invites', 'limits', 'audit'];
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.onclick = () => {
        const target = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
        tabs.forEach(t => document.getElementById('tab-' + t).classList.toggle('hide', t !== target));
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

    let usersCache = [];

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
        return '<tr>' +
          '<td><b>' + esc(u.username) + '</b><div style="color:var(--muted);font-size:12px">' + esc(u.displayName) + '</div></td>' +
          '<td><span class="badge ' + (u.role === 'admin' ? 'badge-admin' : 'badge-user') + '">' + esc(u.role) + '</span></td>' +
          '<td><span class="badge ' + (u.status === 'active' ? 'badge-active' : 'badge-disabled') + '">' + (u.status === 'active' ? '启用' : '已禁用') + '</span></td>' +
          '<td>' + (u.ownedSessions ?? 0) + ' 会话 · ' + (u.activeAuthSessions ?? 0) + ' 在线</td>' +
          '<td>' + (u.todayRequests ?? 0) + ' 次 · ' + (u.todayTokens ?? 0) + ' tok</td>' +
          '<td><code>' + q.maxActiveSessions + ' / ' + q.maxSubagentsPerTree + ' / ' + q.maxTotalActiveAgents + '</code></td>' +
          '<td>' + (q.allowSandboxAuto ? '<span class="badge badge-active">沙箱Auto</span>' : '<span class="badge badge-disabled">禁Auto</span>') + ' ' + (q.allowByok ? '<span class="badge badge-admin">BYOK</span>' : '') + '</td>' +
          '<td class="row-actions">' +
            '<button class="btn btn-sm" onclick="openQuota(\\'' + esc(u.id) + '\\')">配额</button>' +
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

      document.getElementById('tb-pkeys').innerHTML = (pkeys.keys || []).map(k =>
        '<tr>' +
          '<td><span class="badge badge-admin">' + esc(k.provider) + '</span></td>' +
          '<td><b>' + esc(k.label) + '</b>' + (k.isDefault ? ' <span class="badge badge-active">默认</span>' : '') + '</td>' +
          '<td><code>' + esc(k.keyHint) + '</code></td>' +
          '<td><code>' + esc(k.defaultModel || '-') + '</code></td>' +
          '<td style="color:var(--muted);font-size:12px">' + esc(k.baseUrl || '-') + '</td>' +
          '<td><span class="badge ' + (k.enabled ? 'badge-active' : 'badge-disabled') + '">' + (k.enabled ? '启用' : '停用') + '</span></td>' +
          '<td class="row-actions">' +
            '<button class="btn btn-sm" onclick="togglePKey(\\'' + esc(k.id) + '\\',' + (!k.enabled) + ')">' + (k.enabled ? '停用' : '启用') + '</button>' +
            '<button class="btn btn-sm btn-danger" onclick="delPKey(\\'' + esc(k.id) + '\\')">删除</button>' +
          '</td></tr>'
      ).join('') || '<tr><td colspan="7" style="color:var(--muted)">尚未配置平台共享密钥，用户仍可在「我的模型密钥」页配置个人 DeepSeek / Claude / Gemini Key。</td></tr>';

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
    window.togglePKey = async (id, enabled) => {
      await api('/api/dsh-server/admin/platform-keys/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ enabled }) });
      await refreshAll();
    };
    window.delPKey = async (id) => {
      await api('/api/dsh-server/admin/platform-keys/' + encodeURIComponent(id), { method: 'DELETE' });
      await refreshAll();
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

    document.getElementById('btn-refresh').onclick = () => refreshAll();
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
            <option value="deepseek">DeepSeek (deepseek-chat / deepseek-reasoner)</option>
            <option value="anthropic">Anthropic Claude (claude-sonnet-4 / opus)</option>
            <option value="gemini">Google Gemini (gemini-2.5-pro / flash)</option>
            <option value="openai">OpenAI (gpt-4.1 / o4-mini)</option>
            <option value="openai-compatible">自定义 OpenAI 兼容接口</option>
          </select>
        </div>
        <div><label>备注名称</label><input class="input" name="label" placeholder="如：我的 DeepSeek / 个人 Claude" required /></div>
        <div><label>API Key（加密存储）</label><input class="input" name="apiKey" type="password" placeholder="sk-... / AIza..." required minlength="8" /></div>
        <div><label>默认模型（选填）</label><input class="input" name="defaultModel" placeholder="留空使用供应商推荐模型" /></div>
        <div><label>自定义 Base URL（选填）</label><input class="input" name="baseUrl" placeholder="留空使用官方 API 地址" /></div>
        <div style="display:flex;align-items:flex-end"><button class="btn btn-primary" style="width:100%" type="submit">保存加密密钥</button></div>
      </form>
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
      <div id="plat-list" style="color:var(--muted);font-size:13px;margin-top:8px"></div>
    </div>
  </main>
  <script>
    function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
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
          '<td style="display:flex;gap:6px">' +
            '<button class="btn btn-sm" onclick="setDef(\\'' + esc(k.id) + '\\')">设为默认</button>' +
            '<button class="btn btn-sm" onclick="toggle(\\'' + esc(k.id) + '\\',' + (!k.enabled) + ')">' + (k.enabled ? '停用' : '启用') + '</button>' +
            '<button class="btn btn-sm btn-danger" onclick="del(\\'' + esc(k.id) + '\\')">删除</button>' +
          '</td></tr>'
      ).join('') || '<tr><td colspan="6" style="color:var(--muted)">暂未添加个人密钥。</td></tr>';

      const plats = data.platformProviders || [];
      document.getElementById('plat-list').innerHTML = plats.length
        ? plats.map(p => '<span class="badge badge-active" style="margin-right:8px">' + esc(p.provider) + ' · ' + esc(p.defaultModel || p.label) + '</span>').join('')
        : '当前管理员未配置平台共享渠道，请添加你的个人 API Key。';
    }
    window.setDef = async (id) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'PATCH', headers:{'content-type':'application/json'}, body: JSON.stringify({ isDefault: true }) }); await load(); };
    window.toggle = async (id, enabled) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'PATCH', headers:{'content-type':'application/json'}, body: JSON.stringify({ enabled }) }); await load(); };
    window.del = async (id) => { await fetch('/api/dsh-server/keys/' + encodeURIComponent(id), { method:'DELETE' }); await load(); };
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
})();`
}
