import type { UserRecord } from '@dsh-server/storage-pg'

export function renderOpsLoginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>管理员登录 · DSH Cluster Control Plane</title>
<script>
  try {
    const saved = localStorage.getItem('dsh_ops_theme');
    if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
  } catch {}
</script>
<style>
  :root, [data-theme="light"]{
    --bg:linear-gradient(160deg,#eef4ff 0%,#f8fafc 48%,#f1f5f9 100%);
    --card:#ffffff;--border:#dbe3ee;--text:#0f172a;--muted:#475569;
    --input-bg:#f8fafc;--accent:#2563eb;--accent-grad:linear-gradient(135deg,#2563eb,#4f46e5);
    --badge-bg:rgba(37,99,235,.09);--badge-bd:rgba(37,99,235,.26);--badge-fg:#1d4ed8;
    --err:#dc2626;--link:#2563eb;--shadow:0 18px 48px rgba(15,23,42,.08);
  }
  [data-theme="dark"]{
    --bg:radial-gradient(circle at top,#1e1b4b,#090d18 58%);
    --card:#101729;--border:#233152;--text:#e6edf7;--muted:#94a3b8;
    --input-bg:#0a1020;--accent:#7c3aed;--accent-grad:linear-gradient(135deg,#7c3aed,#4f46e5);
    --badge-bg:rgba(124,58,237,.18);--badge-bd:rgba(139,92,246,.4);--badge-fg:#ddd6fe;
    --err:#fca5a5;--link:#93c5fd;--shadow:0 24px 60px rgba(0,0,0,.5);
  }
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,"Noto Sans CJK SC",sans-serif;padding:20px}
  .card{width:100%;max-width:416px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;box-shadow:var(--shadow)}
  .top-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:700;background:var(--badge-bg);color:var(--badge-fg);border:1px solid var(--badge-bd)}
  .theme-btn{border:1px solid var(--border);background:var(--input-bg);color:var(--muted);border-radius:8px;padding:4px 8px;font-size:11.5px;font-weight:600;cursor:pointer}
  .theme-btn:hover{border-color:var(--accent);color:var(--text)}
  h1{margin:14px 0 6px;font-size:21px;letter-spacing:-0.02em}
  p{margin:0 0 18px;font-size:12.5px;color:var(--muted);line-height:1.55}
  label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:5px}
  input{width:100%;padding:9px 12px;border-radius:9px;border:1px solid var(--border);background:var(--input-bg);color:var(--text);font-size:14px;margin-bottom:13px}
  input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.16)}
  button[type="submit"]{width:100%;padding:10.5px;border-radius:9px;border:0;background:var(--accent-grad);color:#fff;font-size:14px;font-weight:700;cursor:pointer;box-shadow:0 6px 16px rgba(37,99,235,.22)}
  button[type="submit"]:hover{filter:brightness(1.06)}
  .err{color:var(--err);font-size:12.5px;margin-top:10px;min-height:18px;font-weight:500}
  .foot{margin-top:14px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;font-size:12px;color:var(--muted)}
  .foot a{color:var(--link);text-decoration:none;font-weight:600}
  .foot a:hover{text-decoration:underline}
</style>
</head>
<body>
  <div class="card">
    <div class="top-row">
      <span class="badge">ADMIN CONTROL PLANE · 独立运维入口</span>
      <button type="button" class="theme-btn" id="loginThemeBtn">🌙 暗色</button>
    </div>
    <h1>管理员登录</h1>
    <p>完全独立于 DSH Worker 运行。登录后直接进入高密度集群监控与管理大盘；即使全部业务 Worker 离线仍可正常排查。</p>
    <form id="f">
      <label for="u">管理员账号</label>
      <input id="u" name="username" autocomplete="username" value="admin" required />
      <label for="p">密码</label>
      <input id="p" name="password" type="password" autocomplete="current-password" required autofocus />
      <button type="submit" id="btnSubmit">登录集群管理台</button>
      <div class="err" id="err"></div>
    </form>
    <div class="foot">
      <span>普通用户？</span>
      <a href="/login">前往用户工作台登录 →</a>
    </div>
  </div>
  <script>
    const syncLoginThemeBtn = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      document.getElementById('loginThemeBtn').textContent = dark ? '☀️ 亮色' : '🌙 暗色';
    };
    syncLoginThemeBtn();
    document.getElementById('loginThemeBtn').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('dsh_ops_theme', next); } catch {}
      syncLoginThemeBtn();
    });
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('err');
      const btn = document.getElementById('btnSubmit');
      errEl.textContent = '';
      btn.disabled = true;
      btn.textContent = '正在验证…';
      try {
        const res = await fetch('/api/ops/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: document.getElementById('u').value.trim(),
            password: document.getElementById('p').value
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errEl.textContent = data.error || '管理员账号或密码错误';
          btn.disabled = false;
          btn.textContent = '登录集群管理台';
          return;
        }
        location.replace('/ops');
      } catch (ex) {
        errEl.textContent = '网络请求失败，请重试';
        btn.disabled = false;
        btn.textContent = '登录集群管理台';
      }
    });
  </script>
</body>
</html>`
}

export function renderControlPlaneHtml(admin: UserRecord): string {
  const safeName = admin.displayName.replace(/[<>&"]/g, '')
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DSH Control Plane · 集群监控与管理大盘</title>
<script>
  try {
    const saved = localStorage.getItem('dsh_ops_theme');
    if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
  } catch {}
</script>
<style>
  :root, [data-theme="light"]{
    --bg:#f1f5f9;--surface:#ffffff;--surface2:#f8fafc;--surface3:#e2e8f0;
    --border:#dbe3ee;--border-soft:#e8eef6;--topbar-bg:rgba(255,255,255,.92);
    --seg-bg:#e9eff7;--seg-active-bg:#2563eb;--seg-active-fg:#ffffff;
    --input-bg:#ffffff;--chip-bg:#f8fafc;--hover-row:rgba(37,99,235,.045);
    --text:#1e293b;--heading:#0f172a;--muted:#475569;--dim:#64748b;--link:#2563eb;
    --accent:#2563eb;--violet:#7c3aed;--ok:#059669;--warn:#d97706;--crit:#dc2626;--cyan:#0891b2;
    --card-shadow:0 1px 2px rgba(15,23,42,.05);
    --pill-ok-fg:#047857;--pill-ok-bg:rgba(16,185,129,.12);--pill-ok-bd:rgba(16,185,129,.34);
    --pill-warn-fg:#b45309;--pill-warn-bg:rgba(245,158,11,.13);--pill-warn-bd:rgba(245,158,11,.36);
    --pill-crit-fg:#b91c1c;--pill-crit-bg:rgba(239,68,68,.11);--pill-crit-bd:rgba(239,68,68,.35);
    --pill-info-fg:#1d4ed8;--pill-info-bg:rgba(37,99,235,.10);--pill-info-bd:rgba(37,99,235,.30);
    --pill-violet-fg:#6d28d9;--pill-violet-bg:rgba(124,58,237,.10);--pill-violet-bd:rgba(124,58,237,.30);
    --btn-danger-bg:rgba(239,68,68,.09);--btn-danger-bd:rgba(220,38,38,.32);--btn-danger-fg:#b91c1c;
    --btn-warn-bg:rgba(245,158,11,.12);--btn-warn-bd:rgba(217,119,6,.36);--btn-warn-fg:#92400e;
    --alert-warn-bg:#fffbeb;--alert-warn-bd:#f59e0b;--alert-warn-fg:#92400e;
    --alert-crit-bg:#fef2f2;--alert-crit-bd:#ef4444;--alert-crit-fg:#991b1b;
    --vip-bg:rgba(124,58,237,.055);--vip-bd:rgba(124,58,237,.28);--vip-fg:#5b21b6;
    --toast-bg:#0f172a;--toast-bd:#2563eb;--toast-fg:#f8fafc;
    --toast-err-bg:#991b1b;--toast-err-bd:#ef4444;--toast-err-fg:#fff;
    --chart-grid:#e2e8f0;--chart-axis:#64748b;
    --scroll-track:transparent;--scroll-thumb:rgba(100,116,139,.30);--scroll-thumb-hover:rgba(71,85,105,.52);
  }
  [data-theme="dark"]{
    --bg:#070b14;--surface:#0e1526;--surface2:#141e35;--surface3:#1a2744;
    --border:#1f2e4d;--border-soft:rgba(31,46,77,.72);--topbar-bg:rgba(11,17,32,.95);
    --seg-bg:#0a1020;--seg-active-bg:#3b82f6;--seg-active-fg:#ffffff;
    --input-bg:#091020;--chip-bg:#0a1122;--hover-row:rgba(59,130,246,.06);
    --text:#e6edf7;--heading:#f8fafc;--muted:#8fa2c0;--dim:#64748b;--link:#93c5fd;
    --accent:#3b82f6;--violet:#8b5cf6;--ok:#10b981;--warn:#f59e0b;--crit:#ef4444;--cyan:#06b6d4;
    --card-shadow:none;
    --pill-ok-fg:#34d399;--pill-ok-bg:rgba(16,185,129,.12);--pill-ok-bd:rgba(16,185,129,.38);
    --pill-warn-fg:#fbbf24;--pill-warn-bg:rgba(245,158,11,.12);--pill-warn-bd:rgba(245,158,11,.38);
    --pill-crit-fg:#fb7185;--pill-crit-bg:rgba(239,68,68,.14);--pill-crit-bd:rgba(239,68,68,.42);
    --pill-info-fg:#60a5fa;--pill-info-bg:rgba(59,130,246,.12);--pill-info-bd:rgba(59,130,246,.38);
    --pill-violet-fg:#c4b5fd;--pill-violet-bg:rgba(139,92,246,.14);--pill-violet-bd:rgba(139,92,246,.42);
    --btn-danger-bg:rgba(239,68,68,.14);--btn-danger-bd:rgba(239,68,68,.45);--btn-danger-fg:#fca5a5;
    --btn-warn-bg:rgba(245,158,11,.14);--btn-warn-bd:rgba(245,158,11,.45);--btn-warn-fg:#fcd34d;
    --alert-warn-bg:rgba(245,158,11,.12);--alert-warn-bd:rgba(245,158,11,.42);--alert-warn-fg:#fcd34d;
    --alert-crit-bg:rgba(239,68,68,.14);--alert-crit-bd:rgba(239,68,68,.45);--alert-crit-fg:#fca5a5;
    --vip-bg:rgba(139,92,246,.08);--vip-bd:rgba(139,92,246,.42);--vip-fg:#c4b5fd;
    --toast-bg:#172554;--toast-bd:#3b82f6;--toast-fg:#eff6ff;
    --toast-err-bg:#450a0a;--toast-err-bd:#ef4444;--toast-err-fg:#fecaca;
    --chart-grid:#1b2945;--chart-axis:#7f93b5;
    --scroll-track:transparent;--scroll-thumb:rgba(148,163,184,.26);--scroll-thumb-hover:rgba(148,163,184,.48);
  }

  /* Unified sleek custom scrollbars across page & all scrollable cards */
  *{box-sizing:border-box;scrollbar-width:thin;scrollbar-color:var(--scroll-thumb) var(--scroll-track)}
  ::-webkit-scrollbar{width:6px;height:6px}
  ::-webkit-scrollbar-track{background:var(--scroll-track);border-radius:999px}
  ::-webkit-scrollbar-thumb{background:var(--scroll-thumb);border-radius:999px;border:1px solid transparent;background-clip:padding-box}
  ::-webkit-scrollbar-thumb:hover{background:var(--scroll-thumb-hover)}
  ::-webkit-scrollbar-corner{background:transparent}

  body{
    margin:0;background:var(--bg);color:var(--text);
    font-family:Inter,system-ui,-apple-system,"Noto Sans CJK SC",sans-serif;
    font-size:12.5px;line-height:1.4;font-variant-numeric:tabular-nums;
    transition:background-color .15s ease,color .15s ease;
  }
  a{color:var(--link);text-decoration:none}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,"Noto Sans Mono CJK SC",monospace;font-size:11.5px}

  /* Slim 46px unified topbar with inline 2-tab switch & theme switcher */
  .topbar{
    position:sticky;top:0;z-index:30;height:46px;
    display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:0 14px;background:var(--topbar-bg);backdrop-filter:blur(10px);
    border-bottom:1px solid var(--border);
  }
  .top-left,.top-right{display:flex;align-items:center;gap:8px;min-width:0}
  .brand{display:flex;align-items:center;gap:7px;font-weight:800;font-size:13.5px;color:var(--heading);white-space:nowrap}
  .dot{width:8px;height:8px;border-radius:999px;background:var(--ok);box-shadow:0 0 8px rgba(16,185,129,.55)}
  .dot.warn{background:var(--warn);box-shadow:0 0 8px rgba(245,158,11,.6)}
  .dot.crit{background:var(--crit);box-shadow:0 0 8px rgba(239,68,68,.7)}

  .seg{display:inline-flex;background:var(--seg-bg);border:1px solid var(--border);border-radius:8px;padding:2px;gap:2px}
  .seg button{
    border:0;background:transparent;color:var(--muted);padding:4px 10px;border-radius:6px;
    font-size:11.5px;font-weight:700;cursor:pointer;white-space:nowrap;
  }
  .seg button:hover{color:var(--heading)}
  .seg button.active{background:var(--seg-active-bg);color:var(--seg-active-fg)}
  .seg.xs button{padding:2px 7px;font-size:10.5px}

  .pill{display:inline-flex;align-items:center;gap:4px;padding:1.5px 7px;border-radius:999px;font-size:10.5px;font-weight:700;border:1px solid var(--border);background:var(--surface2);color:var(--muted);white-space:nowrap}
  .pill.ok{color:var(--pill-ok-fg);border-color:var(--pill-ok-bd);background:var(--pill-ok-bg)}
  .pill.warn{color:var(--pill-warn-fg);border-color:var(--pill-warn-bd);background:var(--pill-warn-bg)}
  .pill.crit{color:var(--pill-crit-fg);border-color:var(--pill-crit-bd);background:var(--pill-crit-bg)}
  .pill.info{color:var(--pill-info-fg);border-color:var(--pill-info-bd);background:var(--pill-info-bg)}
  .pill.violet{color:var(--pill-violet-fg);border-color:var(--pill-violet-bd);background:var(--pill-violet-bg)}

  .btn{
    padding:4px 9px;border-radius:6px;border:1px solid var(--border);background:var(--surface2);
    color:var(--text);font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap;
  }
  .btn:hover{border-color:var(--accent);background:var(--surface3)}
  .btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
  .btn.primary:hover{filter:brightness(1.06)}
  .btn.danger{background:var(--btn-danger-bg);border-color:var(--btn-danger-bd);color:var(--btn-danger-fg)}
  .btn.warn{background:var(--btn-warn-bg);border-color:var(--btn-warn-bd);color:var(--btn-warn-fg)}
  .btn.xs{padding:2px 6px;font-size:10.5px;border-radius:5px}

  select,input{
    padding:4px 8px;border-radius:6px;border:1px solid var(--border);
    background:var(--input-bg);color:var(--text);font-size:11.5px;
  }
  select:focus,input:focus{outline:none;border-color:var(--accent)}

  /* High-density workspace canvas */
  .wrap{max-width:1680px;margin:0 auto;padding:10px 14px 28px}
  .panel{display:none}
  .panel.active{display:block}

  .alert-bar-wrap{
    position:relative;height:36px;margin-bottom:8px;
  }
  .alert-strip{
    height:36px;min-height:36px;max-height:36px;box-sizing:border-box;
    padding:0 12px;border-radius:8px;font-size:12px;font-weight:600;
    display:flex;align-items:center;gap:10px;flex-wrap:nowrap;overflow:hidden;
  }
  .alert-strip.ok{background:var(--pill-ok-bg);border:1px solid var(--pill-ok-bd);color:var(--pill-ok-fg)}
  .alert-strip.warn{background:var(--alert-warn-bg);border:1px solid var(--alert-warn-bd);color:var(--alert-warn-fg)}
  .alert-strip.crit{background:var(--alert-crit-bg);border:1px solid var(--alert-crit-bd);color:var(--alert-crit-fg)}
  .alert-badge{
    flex-shrink:0;display:inline-flex;align-items:center;gap:5px;
    font-weight:700;white-space:nowrap;
  }
  .alert-track{
    flex:1;min-width:0;display:flex;align-items:center;gap:10px;
    white-space:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;
  }
  .alert-track::-webkit-scrollbar{display:none}
  .alert-toggle{
    flex-shrink:0;background:transparent;border:1px solid currentColor;border-radius:6px;
    color:inherit;font-size:11px;font-weight:700;padding:2px 8px;cursor:pointer;opacity:.88;
    white-space:nowrap;
  }
  .alert-toggle:hover{opacity:1}
  .alert-popover{
    display:none;position:absolute;top:40px;left:0;right:0;z-index:40;
    padding:10px 14px;border-radius:8px;font-size:12px;font-weight:600;line-height:1.55;
    box-shadow:0 12px 28px rgba(15,23,42,.22);max-height:240px;overflow-y:auto;
  }
  .alert-popover.open{display:block}
  .alert-popover.warn{background:var(--alert-warn-bg);border:1px solid var(--alert-warn-bd);color:var(--alert-warn-fg)}
  .alert-popover.crit{background:var(--alert-crit-bg);border:1px solid var(--alert-crit-bd);color:var(--alert-crit-fg)}
  .alert-popover-item{padding:4px 0;border-bottom:1px solid rgba(128,128,128,.18)}
  .alert-popover-item:last-child{border-bottom:none}

  /* Row grids */
  .kpi-strip{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin-bottom:10px}
  .charts-row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:10px}
  .bento-7-5{display:grid;grid-template-columns:1.28fr 1fr;gap:10px;margin-bottom:10px}
  .bento-6-6{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px}
  .sub-6-6{display:grid;grid-template-columns:1.35fr 1fr;gap:10px}
  @media (max-width: 1280px){
    .kpi-strip{grid-template-columns:repeat(3,minmax(0,1fr))}
    .bento-7-5,.bento-6-6,.sub-6-6{grid-template-columns:1fr}
  }
  @media (max-width: 820px){
    .kpi-strip,.charts-row{grid-template-columns:1fr}
  }

  .kpi{
    background:var(--surface);border:1px solid var(--border);border-radius:10px;
    padding:8px 11px;display:flex;flex-direction:column;justify-content:space-between;
    height:68px;min-height:68px;box-sizing:border-box;overflow:hidden;
    box-shadow:var(--card-shadow);
  }
  .kpi-top{display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:11px;color:var(--muted);white-space:nowrap}
  .kpi-val{font-size:18.5px;font-weight:800;letter-spacing:-0.02em;line-height:1.15;margin:2px 0;color:var(--heading);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
  .kpi-sub{font-size:10.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

  .card{
    background:var(--surface);border:1px solid var(--border);border-radius:10px;
    padding:10px 12px;display:flex;flex-direction:column;min-width:0;
    box-shadow:var(--card-shadow);
  }
  .card-hd{
    display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px;
    margin-bottom:7px;padding-bottom:6px;border-bottom:1px solid var(--border-soft);
  }
  .card-title{font-size:12.5px;font-weight:800;color:var(--heading);display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .card-meta{font-size:11px;color:var(--muted);white-space:nowrap}

  /* Active Users 4-tile mini summary strip inside the right-hand card */
  .user-kpi-row{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:7px}
  .user-kpi{
    background:var(--surface2);border:1px solid var(--border);border-radius:8px;
    padding:5px 8px;display:flex;flex-direction:column;gap:1px;min-width:0;
  }
  .user-kpi-lbl{font-size:10px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .user-kpi-val{font-size:15px;font-weight:800;color:var(--heading);line-height:1.15}
  .user-kpi-val.live{color:var(--ok)}
  .user-kpi-val.info{color:var(--accent)}
  .user-kpi-sub{font-size:10px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

  /* Compact tables with sleek custom scrollbars */
  .scroll{overflow-x:auto;max-height:278px;overflow-y:auto;padding-right:2px}
  .scroll.tall{max-height:520px}
  .scroll.users-list{max-height:208px}
  table{width:100%;border-collapse:collapse;font-size:11.5px}
  th,td{text-align:left;padding:4.5px 6px;border-bottom:1px solid var(--border-soft);vertical-align:middle;white-space:nowrap}
  th{color:var(--muted);font-weight:700;font-size:10.5px;text-transform:uppercase;letter-spacing:.02em;position:sticky;top:0;background:var(--surface);z-index:2}
  tr:hover td{background:var(--hover-row)}
  .node-sub{display:block;font-size:10px;color:var(--dim);font-weight:400;line-height:1.15}

  .meter{display:inline-flex;align-items:center;gap:4px;min-width:70px}
  .bar-bg{flex:1;height:5px;background:var(--surface3);border-radius:999px;overflow:hidden;min-width:26px}
  .bar-fill{height:100%;border-radius:999px;background:var(--accent)}
  .bar-fill.ok{background:var(--ok)}
  .bar-fill.warn{background:var(--warn)}
  .bar-fill.crit{background:var(--crit)}

  .probe-strip{display:flex;flex-wrap:wrap;align-content:flex-start;gap:5px;margin-bottom:7px;min-height:24px;max-height:52px;overflow-y:auto}
  .probe-chip{
    display:inline-flex;align-items:center;gap:4px;padding:2.5px 7px;border-radius:7px;
    background:var(--chip-bg);border:1px solid var(--border);font-size:10.5px;color:var(--text);
  }
  .probe-chip.ok{border-color:var(--pill-ok-bd)}
  .probe-chip.fail{border-color:var(--pill-crit-bd);background:var(--pill-crit-bg)}
  .c-ok{color:var(--pill-ok-fg);font-weight:700}
  .c-crit{color:var(--pill-crit-fg);font-weight:700}
  .c-warn{color:var(--pill-warn-fg);font-weight:700}
  .c-info{color:var(--pill-info-fg);font-weight:700}

  svg.chart{width:100%;height:132px;display:block}
  .chart-legend{display:flex;align-items:center;gap:10px;font-size:10.5px;color:var(--muted);margin-bottom:2px;font-weight:600}
  .vip-line{
    margin-top:7px;padding:5px 9px;border-radius:7px;font-size:11px;color:var(--vip-fg);
    background:var(--vip-bg);border:1px dashed var(--vip-bd);
    display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;
  }
  .form-inline{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;align-items:center}
  .form-inline input{min-width:100px;flex:1}
  .row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
  .toast{
    position:fixed;right:16px;bottom:16px;z-index:50;padding:8px 14px;border-radius:8px;
    background:var(--toast-bg);border:1px solid var(--toast-bd);color:var(--toast-fg);font-size:12px;font-weight:600;
    box-shadow:0 12px 30px rgba(15,23,42,.24);display:none;
  }
  .toast.show{display:block}
  .toast.err{background:var(--toast-err-bg);border-color:var(--toast-err-bd);color:var(--toast-err-fg)}
</style>
</head>
<body>
  <header class="topbar">
    <div class="top-left">
      <div class="brand">
        <span id="healthDot" class="dot"></span>
        <span>DSH Control Plane</span>
      </div>
      <div class="seg" role="tablist">
        <button class="active" data-tab="cockpit" role="tab">1. 集群监控大盘</button>
        <button data-tab="governance" role="tab">2. 用户 · 密钥 · 审计</button>
      </div>
      <span id="cpStatusBadge" class="pill ok">Online</span>
    </div>

    <div class="top-right">
      <div id="monControls" class="row">
        <select id="monNodeSelect" title="按节点筛选时序图"><option value="">全部节点</option></select>
        <div class="seg" id="rangeSeg">
          <button class="active" data-range="1h">1h</button>
          <button data-range="6h">6h</button>
          <button data-range="24h">24h</button>
          <button data-range="7d">7d</button>
        </div>
        <button class="btn" id="btnSampleNow" title="立即采集一帧写入 PG">采样</button>
      </div>
      <label class="row" style="font-size:11px;color:var(--muted);cursor:pointer"><input type="checkbox" id="autoRefresh" checked style="margin:0" />10s</label>
      <button class="btn" id="btnRefreshAll">刷新</button>
      <button class="btn" id="btnThemeToggle" title="切换浅色 / 暗色主题">🌙 暗色</button>
      <a class="btn" href="/?workspace=1" title="以管理员身份进入 DSH 对话工作台">工作台</a>
      <span class="pill violet">${safeName}</span>
      <a class="btn" href="/logout?next=/ops/login">退出</a>
    </div>
  </header>

  <main class="wrap">
    <div class="alert-bar-wrap">
      <div id="alertStrip" class="alert-strip ok"><span class="alert-badge">✓ 集群正常</span><div class="alert-track">当前无活动告警</div></div>
      <div id="alertPopover" class="alert-popover"></div>
    </div>

    <!-- ==================== VIEW 1: HIGH-DENSITY OPS COCKPIT ==================== -->
    <section id="tab-cockpit" class="panel active">
      <!-- 6-column ultra-compact KPI strip -->
      <div class="kpi-strip" id="kpiStrip">
        <div class="kpi"><div class="kpi-top"><span>加载中...</span></div><div class="kpi-val">-</div><div class="kpi-sub">正在并行拉取集群指标</div></div>
      </div>

      <!-- 2x3 Core Aggregated Time-Series Charts (ZERO multi-node sawtooth, ZERO Load×25) -->
      <div class="charts-row">
        <div class="card">
          <div class="card-hd">
            <span class="card-title">1. 业务并发：Cordis 实例 · 活跃 Session · WS</span>
            <span class="card-meta mono" id="bizChartMeta">-</span>
          </div>
          <div id="svgBiz"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">2. CPU 水位 (%) &amp; 归一化系统负载</span>
            <span class="card-meta mono" id="cpuChartMeta">-</span>
          </div>
          <div id="svgCpu"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">3. 内存水位 (%) &amp; Worker RSS</span>
            <span class="card-meta mono" id="memChartMeta">-</span>
          </div>
          <div id="svgMem"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">4. 调度延迟 (EL p99) &amp; 在线 Worker 数</span>
            <span class="card-meta mono" id="loopChartMeta">-</span>
          </div>
          <div id="svgLoop"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">5. 沙盒并发 · 排队深度 &amp; 动态槽位</span>
            <span class="card-meta mono" id="sbxChartMeta">-</span>
          </div>
          <div id="svgSbx"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">6. LLM 吞吐 (Req/min · KTok/min) &amp; PG 连接</span>
            <span class="card-meta mono" id="llmChartMeta">-</span>
          </div>
          <div id="svgLlm"></div>
        </div>
      </div>

      <!-- Row 3: Cluster Fleet Table + Active Users Stats/List & Connectivity Probes -->
      <div class="bento-7-5">
        <div class="card">
          <div class="card-hd">
            <span class="card-title">集群节点与实时水位（Gateway / Worker 池 / Sandbox 池 / Control Plane）</span>
            <span class="card-meta mono" id="clusterNodeMeta">-</span>
          </div>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th>节点 ID</th><th>角色</th><th>状态</th>
                  <th>CPU</th><th>内存 / RSS</th><th>EL p99</th>
                  <th>Cordis/WS/Sess/Sbx</th><th>心跳</th><th>操作</th>
                </tr>
              </thead>
              <tbody id="nodesTbody"></tbody>
            </table>
          </div>
          <div class="vip-line" id="vipSlotNote"></div>
        </div>

        <div class="card">
          <div class="card-hd">
            <span class="card-title">活跃用户统计与实时列表 &amp; 连通性探针</span>
            <div class="row">
              <input id="userSearchInput" placeholder="搜用户/节点…" style="width:110px;padding:2.5px 6px;font-size:10.5px" />
              <select id="userWorkerSelect" style="padding:2.5px 5px;font-size:10.5px"><option value="">全部Worker</option></select>
              <div class="seg xs" id="userFilterSeg">
                <button class="active" data-ufilter="all">全部</button>
                <button data-ufilter="running">对话中</button>
                <button data-ufilter="live">在线WS</button>
              </div>
              <span class="card-meta mono" id="routeCountMeta">-</span>
            </div>
          </div>
          <div class="user-kpi-row" id="activeUserKpis"></div>
          <div class="probe-strip" id="probeStrip"></div>
          <div class="scroll users-list">
            <table>
              <thead>
                <tr><th>用户</th><th>状态</th><th>Worker</th><th>WS / Turn</th><th>最近活跃</th><th>操作</th></tr>
              </thead>
              <tbody id="routesTbody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Row 4: 6/6 Split — Sandbox Pool & Execs + Daily Inventory & PG Storage -->
      <div class="bento-6-6">
        <div class="card">
          <div class="card-hd">
            <span class="card-title">独立沙盒执行池（统一镜像 bwrap）&amp; 实时命令流</span>
            <div class="row">
              <div class="seg xs" id="sbxFilterSeg">
                <button class="active" data-sfilter="all">全部</button>
                <button data-sfilter="running">运行中</button>
                <button data-sfilter="infra_err">仅故障</button>
              </div>
              <span class="card-meta mono" id="sbxExecMeta">-</span>
            </div>
          </div>
          <div class="probe-strip" id="sbxNodeStrip"></div>
          <div class="scroll">
            <table>
              <thead>
                <tr><th>Exec</th><th>节点</th><th>用户</th><th>命令</th><th>状态</th><th>耗时</th><th>控制</th></tr>
              </thead>
              <tbody id="sbxExecsTbody"></tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-hd">
            <span class="card-title">日库存趋势（近 14 日）&amp; PostgreSQL 表体积</span>
            <span class="card-meta mono" id="invAttMeta">-</span>
          </div>
          <div class="sub-6-6">
            <div class="scroll">
              <table>
                <thead><tr><th>日期</th><th>用户(+增)</th><th>会话(+增)</th><th>事件(+增)</th><th>Token/Req</th><th>PG/盘</th></tr></thead>
                <tbody id="invTbody"></tbody>
              </table>
            </div>
            <div class="scroll">
              <table>
                <thead><tr><th>PG 数据表</th><th>行数</th><th>占用</th></tr></thead>
                <tbody id="pgTablesTbody"></tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- ==================== VIEW 2: TENANTS, KEYS & AUDIT ==================== -->
    <section id="tab-governance" class="panel">
      <div class="bento-7-5">
        <div class="card">
          <div class="card-hd">
            <span class="card-title">用户账号、角色与配额管理</span>
            <span class="card-meta mono" id="userCountMeta">-</span>
          </div>
          <form id="createUserForm" class="form-inline">
            <input id="nuName" placeholder="用户名" required />
            <input id="nuDisp" placeholder="显示名称" />
            <input id="nuPass" type="password" placeholder="初始密码(≥6位)" required />
            <select id="nuRole"><option value="user">普通用户</option><option value="admin">管理员</option></select>
            <button class="btn primary" type="submit">+ 创建用户</button>
          </form>
          <div class="scroll tall">
            <table>
              <thead><tr><th>用户</th><th>角色</th><th>状态</th><th>并发配额 (Sess/Ag)</th><th>操作</th></tr></thead>
              <tbody id="usersTbody"></tbody>
            </table>
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:10px;min-width:0">
          <div class="card">
            <div class="card-hd">
              <span class="card-title">平台共享模型密钥（AES-256-GCM · 支持 allowedModels 白名单）</span>
              <span class="card-meta mono" id="pkCountMeta">-</span>
            </div>
            <form id="addKeyForm" class="form-inline">
              <select id="pkProv">
                <option value="deepseek">deepseek</option>
                <option value="openai">openai</option>
                <option value="anthropic">anthropic</option>
                <option value="gemini">gemini</option>
                <option value="openai-compatible">openai-compatible</option>
              </select>
              <input id="pkLabel" placeholder="标签" required />
              <input id="pkKey" type="password" placeholder="API Key" required />
              <input id="pkModels" placeholder="模型白名单(逗号分隔,空=不限)" />
              <button class="btn primary" type="submit">+ 添加</button>
            </form>
            <div class="scroll" style="max-height:190px">
              <table>
                <thead><tr><th>Provider</th><th>标签</th><th>掩码</th><th>白名单</th><th>操作</th></tr></thead>
                <tbody id="pkTbody"></tbody>
              </table>
            </div>
          </div>

          <div class="card" style="flex:1">
            <div class="card-hd">
              <span class="card-title">最近集群与安全审计日志</span>
              <span class="card-meta mono" id="auditCountMeta">-</span>
            </div>
            <div class="scroll" style="max-height:290px">
              <table>
                <thead><tr><th>时间</th><th>动作</th><th>目标</th><th>详情</th></tr></thead>
                <tbody id="auditTbody"></tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

<script>
const $ = (id) => document.getElementById(id);
let activeTab = 'cockpit';
let monRange = '1h';
let monNodeId = '';
let userFilter = 'all';
let userSearch = '';
let userWorkerFilter = '';
let sbxFilter = 'all';
let toastTimer = null;
let lastMetricsHistory = null;
let lastActiveUsers = [];
let lastSbxExecs = [];
let alertPopoverOpen = false;

window.toggleAlertPopover = (ev) => {
  if (ev) ev.stopPropagation();
  alertPopoverOpen = !alertPopoverOpen;
  const pop = $('alertPopover');
  if (pop) pop.classList.toggle('open', alertPopoverOpen);
  const btn = $('alertToggleBtn');
  if (btn) btn.textContent = alertPopoverOpen ? '收起 ▴' : '详情 ▾';
};
document.addEventListener('click', (ev) => {
  if (!alertPopoverOpen) return;
  const wrap = ev.target && ev.target.closest ? ev.target.closest('.alert-bar-wrap') : null;
  if (!wrap) {
    alertPopoverOpen = false;
    const pop = $('alertPopover');
    if (pop) pop.classList.remove('open');
    const btn = $('alertToggleBtn');
    if (btn) btn.textContent = '详情 ▾';
  }
});

function notify(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString('zh-CN', { hour12: false });
}
function fmtCompactNum(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + 'M';
  if (v >= 10_000) return (v / 1_000).toFixed(1) + 'K';
  return v.toLocaleString();
}
function barCls(pct) {
  if (pct >= 85) return 'crit';
  if (pct >= 65) return 'warn';
  return 'ok';
}
function statusBadge(st, healthy) {
  if (!healthy || st === 'offline') return '<span class="pill crit">OFF</span>';
  if (st === 'draining') return '<span class="pill warn">DRAIN</span>';
  return '<span class="pill ok">ON</span>';
}
function userStatusBadge(u) {
  if (u.status === 'running' || u.activeTurns > 0) return '<span class="pill ok">对话中</span>';
  if (u.status === 'online' || u.wsCount > 0) return '<span class="pill info">在线WS</span>';
  return '<span class="pill">空闲绑定</span>';
}
function sbxStatusBadge(e) {
  if (e.status === 'running') return '<span class="pill ok">RUN</span>';
  if (e.status === 'queued') return '<span class="pill info">QUEUED</span>';
  if (e.status === 'completed') return '<span class="pill ok">OK</span>';
  if (e.status === 'exited_nonzero') return '<span class="pill" title="沙盒运行正常，命令自身返回非零退出码">EXIT ' + esc(e.exitCode ?? '≠0') + '</span>';
  if (e.status === 'killed') return '<span class="pill warn">KILL</span>';
  return '<span class="pill crit" title="' + esc(e.errorMessage || '沙盒基础设施或队列错误') + '">INFRA ERR</span>';
}
function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
function syncThemeBtn() {
  const dark = document.documentElement.dataset.theme === 'dark';
  $('btnThemeToggle').textContent = dark ? '☀️ 亮色' : '🌙 暗色';
}

async function api(path, opts = {}) {
  const res = await fetch('/api/ops/' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

let lastChartPayload = null;

function renderSvgChart(points, seriesDefs, maxYOverride, refLine) {
  if (!points || points.length === 0) {
    return '<div class="card-meta" style="padding:46px 0;text-align:center">等待采样点入库（可点右上角「采样」）</div>';
  }
  const gridColor = cssVar('--chart-grid', '#e2e8f0');
  const axisColor = cssVar('--chart-axis', '#64748b');
  const W = 520, H = 132, padL = 36, padR = 10, padT = 10, padB = 20;
  const cw = W - padL - padR, ch = H - padT - padB;
  let maxY = maxYOverride || 1;
  if (!maxYOverride) {
    for (const s of seriesDefs) {
      for (const p of points) maxY = Math.max(maxY, Number(s.get(p)) || 0);
    }
    if (refLine && refLine.value) maxY = Math.max(maxY, refLine.value * 1.15);
    maxY = Math.ceil(maxY * 1.18) || 10;
  }
  const xAt = (i) => padL + (points.length === 1 ? cw / 2 : (i / (points.length - 1)) * cw);
  const yAt = (v) => padT + ch - Math.min(1, Math.max(0, v / maxY)) * ch;

  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const val = (maxY * i) / 3;
    const y = yAt(val);
    grid += '<line x1="'+padL+'" y1="'+y.toFixed(1)+'" x2="'+(W-padR)+'" y2="'+y.toFixed(1)+'" stroke="'+gridColor+'" stroke-width="1"/>';
    grid += '<text x="'+(padL-4)+'" y="'+(y+3)+'" fill="'+axisColor+'" font-size="9.5" text-anchor="end">'+(Math.round(val*10)/10)+'</text>';
  }
  if (refLine && refLine.value > 0 && refLine.value <= maxY) {
    const ry = yAt(refLine.value);
    grid += '<line x1="'+padL+'" y1="'+ry.toFixed(1)+'" x2="'+(W-padR)+'" y2="'+ry.toFixed(1)+'" stroke="'+(refLine.color||'#f59e0b')+'" stroke-width="1" stroke-dasharray="4 3" opacity="0.85"/>';
    grid += '<text x="'+(W-padR-2)+'" y="'+(ry-3)+'" fill="'+(refLine.color||'#f59e0b')+'" font-size="8.5" text-anchor="end">'+esc(refLine.label||String(refLine.value))+'</text>';
  }
  const paths = seriesDefs.map((s, idx) => {
    const pts = points.map((p, i) => xAt(i).toFixed(1) + ',' + yAt(Number(s.get(p)) || 0).toFixed(1));
    const lineD = pts.map((pt, i) => (i === 0 ? 'M' : 'L') + pt).join(' ');
    const area = idx === 0 && points.length > 1
      ? '<path d="'+lineD+' L'+xAt(points.length-1).toFixed(1)+','+(padT+ch)+' L'+xAt(0).toFixed(1)+','+(padT+ch)+' Z" fill="'+s.color+'" fill-opacity="0.12"/>'
      : '';
    return area + '<path d="'+lineD+'" fill="none" stroke="'+s.color+'" stroke-width="1.9" stroke-linejoin="round"/>';
  }).join('');
  const firstT = fmtTime(points[0].sampledAt);
  const lastT = fmtTime(points[points.length - 1].sampledAt);
  const legend = seriesDefs.map((s) => '<span style="color:'+s.color+'">● '+esc(s.label)+'</span>').join('');
  return '<div class="chart-legend">'+legend+'</div><svg class="chart" viewBox="0 0 '+W+' '+H+'">'+grid+paths+
    '<text x="'+padL+'" y="'+(H-4)+'" fill="'+axisColor+'" font-size="9.5">'+esc(firstT)+'</text>'+
    '<text x="'+(W-padR)+'" y="'+(H-4)+'" fill="'+axisColor+'" font-size="9.5" text-anchor="end">'+esc(lastT)+'</text></svg>';
}

function renderAllCharts(payload) {
  if (!payload) return;
  const { history, llmThroughput, hostCpuCores, sbxSlotCap, scaleUpElP99Ms } = payload;
  const cores = Math.max(1, Number(hostCpuCores) || 8);
  const hasDualSbx = !monNodeId && history.some((p) => p.sandboxHostCpuPct != null);

  // 1. Business Concurrency: Cordis instances, Active Sessions/Turns, Live WS
  $('svgBiz').innerHTML = renderSvgChart(history, [
    { label: 'Cordis 实例', color: '#7c3aed', get: (p) => p.cordisInstances ?? p.activeUsers ?? 0 },
    { label: '活跃 Turn', color: '#059669', get: (p) => p.activeSessions ?? p.activeAgents ?? 0 },
    { label: '在线 WS', color: '#2563eb', get: (p) => p.activeWs ?? 0 },
  ]);

  // 2. Dual-Host CPU % (AppVM vs SandboxVM) & Normalized Load
  $('svgCpu').innerHTML = renderSvgChart(history, hasDualSbx ? [
    { label: 'AppVM CPU %', color: '#2563eb', get: (p) => p.appHostCpuPct ?? p.hostCpuPct },
    { label: 'SandboxVM CPU %', color: '#059669', get: (p) => p.sandboxHostCpuPct ?? 0 },
    { label: '负载率(Load/核%)', color: '#d97706', get: (p) => Math.min(100, Math.round((Number(p.load1m || 0) / cores) * 1000) / 10) },
  ] : [
    { label: '峰值 CPU %', color: '#2563eb', get: (p) => p.hostCpuPct },
    { label: '平均 CPU %', color: '#0891b2', get: (p) => p.hostCpuAvgPct ?? p.hostCpuPct },
    { label: '负载率(Load/核%)', color: '#d97706', get: (p) => Math.min(100, Math.round((Number(p.load1m || 0) / cores) * 1000) / 10) },
  ], 100, { value: 82, label: '争抢线 82%', color: '#dc2626' });

  // 3. Dual-Host RAM % (AppVM vs SandboxVM) & Worker RSS
  $('svgMem').innerHTML = renderSvgChart(history, hasDualSbx ? [
    { label: 'AppVM RAM %', color: '#059669', get: (p) => p.appMemPct ?? p.memPct },
    { label: 'SandboxVM RAM %', color: '#0891b2', get: (p) => p.sandboxMemPct ?? 0 },
    { label: 'Worker 总RSS(×100M)', color: '#7c3aed', get: (p) => Math.round(((p.workerRssTotalMb ?? p.nodeRssMb ?? 0) / 100) * 10) / 10 },
  ] : [
    { label: '宿主机 RAM %', color: '#059669', get: (p) => p.memPct },
    { label: 'Worker 总RSS(×100M)', color: '#7c3aed', get: (p) => Math.round(((p.workerRssTotalMb ?? p.nodeRssMb ?? 0) / 100) * 10) / 10 },
    { label: '单节点峰值RSS(×100M)', color: '#2563eb', get: (p) => Math.round(((p.workerRssMaxMb ?? p.nodeRssMb ?? 0) / 100) * 10) / 10 },
  ], 100, { value: 80, label: '内存警戒 80%', color: '#d97706' });

  // 4. Worker EventLoop p99 & Online Worker Count
  $('svgLoop').innerHTML = renderSvgChart(history, [
    { label: 'Worker EL p99 (ms)', color: '#dc2626', get: (p) => p.eventLoopP99Ms },
    { label: '在线 Worker×10', color: '#2563eb', get: (p) => (p.workerCount ?? 0) * 10 },
  ], undefined, { value: scaleUpElP99Ms || 80, label: '扩容阈值 ' + (scaleUpElP99Ms || 80) + 'ms', color: '#d97706' });

  // 5. Sandbox Pool Concurrency, Queue Depth & Live Slot Ceiling
  $('svgSbx').innerHTML = renderSvgChart(history, [
    { label: '运行中 bwrap', color: '#059669', get: (p) => p.sandboxRunning ?? 0 },
    { label: '排队等待数', color: '#dc2626', get: (p) => p.sandboxQueued ?? 0 },
  ], undefined, sbxSlotCap > 0 ? { value: sbxSlotCap, label: '当前总槽位 ' + sbxSlotCap, color: '#0891b2' } : undefined);

  // 6. LLM Throughput (Req/min, KTok/min) or PG Active Connections fallback
  if (Array.isArray(llmThroughput) && llmThroughput.length > 0) {
    $('svgLlm').innerHTML = renderSvgChart(llmThroughput, [
      { label: 'LLM Req/min', color: '#2563eb', get: (p) => p.requestsPerMin },
      { label: 'KTok/min', color: '#7c3aed', get: (p) => p.kTokensPerMin },
    ]);
  } else {
    $('svgLlm').innerHTML = renderSvgChart(history, [
      { label: 'PG 活跃连接', color: '#2563eb', get: (p) => p.pgActiveConns ?? 0 },
      { label: 'PG 总连接', color: '#0891b2', get: (p) => p.pgTotalConns ?? 0 },
    ]);
  }
}

function renderActiveUsersTable() {
  const q = userSearch.trim().toLowerCase();
  const filtered = lastActiveUsers.filter((u) => {
    if (userFilter === 'running' && !(u.activeTurns > 0 || u.status === 'running')) return false;
    if (userFilter === 'live' && !(u.activeTurns > 0 || u.wsCount > 0)) return false;
    if (userWorkerFilter && u.nodeId !== userWorkerFilter) return false;
    if (q) {
      const hay = ((u.username || '') + ' ' + (u.userId || '') + ' ' + (u.nodeId || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const MAX_ROWS = 100;
  const visible = filtered.slice(0, MAX_ROWS);
  const tailNote = filtered.length > MAX_ROWS
    ? '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:8px">已展示前 ' + MAX_ROWS + ' / ' + filtered.length + ' 名匹配用户（可通过上方搜索框或 Worker 筛选精准定位）</td></tr>'
    : '';
  $('routesTbody').innerHTML = visible.length === 0
    ? '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:14px">' +
      (userFilter === 'running' ? '当前无正在执行 Turn 的用户' : userFilter === 'live' ? '当前无实时在线 WS 用户' : '无匹配用户') +
      '</td></tr>'
    : visible.map((u) => '<tr>' +
        '<td><strong>'+esc(u.username||u.userId)+'</strong>'+(u.role==='admin'?' <span class="pill violet" style="font-size:9.5px;padding:0 5px">adm</span>':'')+'</td>' +
        '<td>'+userStatusBadge(u)+'</td>' +
        '<td><span class="pill ok mono">'+esc(u.nodeId)+'</span></td>' +
        '<td class="mono">'+u.wsCount+' / '+u.activeTurns+'</td>' +
        '<td class="mono" style="color:var(--muted)">'+fmtTime(u.lastSeenAt)+'</td>' +
        '<td class="row"><button class="btn xs warn" data-route-act="reroute" data-uid="'+esc(u.userId)+'">切机</button><button class="btn xs danger" data-route-act="kick" data-uid="'+esc(u.userId)+'">踢人</button></td>' +
      '</tr>').join('') + tailNote;
}

function renderSandboxExecsTable() {
  const list = lastSbxExecs.filter((e) => {
    if (sbxFilter === 'running') return e.status === 'running' || e.status === 'queued';
    if (sbxFilter === 'infra_err') return e.status === 'failed' || e.status === 'killed';
    return true;
  });
  const MAX_SBX_ROWS = 120;
  const shown = list.slice(0, MAX_SBX_ROWS);
  $('sbxExecMeta').textContent = list.length > MAX_SBX_ROWS
    ? ('展示前 ' + MAX_SBX_ROWS + ' / ' + list.length + ' 条（总计 ' + lastSbxExecs.length + '）')
    : ('展示 ' + list.length + ' / ' + lastSbxExecs.length + ' 条');
  const sbxTail = list.length > MAX_SBX_ROWS
    ? '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:8px">已截断展示前 ' + MAX_SBX_ROWS + ' / ' + list.length + ' 条记录</td></tr>'
    : '';
  $('sbxExecsTbody').innerHTML = shown.length === 0
    ? '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:14px">' +
      (sbxFilter === 'infra_err' ? '当前无沙盒基础设施故障（业务命令 exit≠0 属正常执行，已归入中性状态）' : '当前无匹配沙盒命令') +
      '</td></tr>'
    : shown.map((e) => '<tr>' +
        '<td class="mono">'+esc(e.execId.slice(0,12))+'</td>' +
        '<td class="mono">'+esc(e.sandboxNodeId)+(e.sandboxProfile?' <span class="pill '+(e.sandboxProfile==='light'?'ok':'info')+'">'+esc(e.sandboxProfile[0].toUpperCase())+'</span>':'')+'</td>' +
        '<td>'+esc(e.username || e.userId)+'</td>' +
        '<td class="mono" style="max-width:170px;overflow:hidden;text-overflow:ellipsis" title="'+esc(e.command)+'">'+esc(e.command)+'</td>' +
        '<td>'+sbxStatusBadge(e)+'</td>' +
        '<td class="mono">'+(e.durationMs!=null?(e.durationMs+'ms'):'-')+'</td>' +
        '<td>'+(e.status==='running'?'<button class="btn xs danger" data-sbx-kill="'+esc(e.execId)+'" data-sbx-node="'+esc(e.sandboxNodeId)+'">SIGKILL</button>':'<span style="color:var(--dim)">exit '+esc(e.exitCode??'-')+'</span>')+'</td>' +
      '</tr>').join('') + sbxTail;
}

$('routesTbody').addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-route-act]') : null;
  if (!btn) return;
  routeAction(btn.getAttribute('data-uid') || '', btn.getAttribute('data-route-act') || '');
});
$('sbxExecsTbody').addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-sbx-kill]') : null;
  if (!btn) return;
  killSandbox(btn.getAttribute('data-sbx-kill') || '', btn.getAttribute('data-sbx-node') || '');
});
$('nodesTbody').addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-node-act]') : null;
  if (!btn) return;
  nodeAction(btn.getAttribute('data-node-id') || '', btn.getAttribute('data-node-act') || '');
});

async function loadCockpit() {
  const qs = 'range=' + encodeURIComponent(monRange) + (monNodeId ? '&nodeId=' + encodeURIComponent(monNodeId) : '');
  const [cluster, metrics, inv, conn, sbx, auto] = await Promise.all([
    api('cluster'),
    api('metrics?' + qs),
    api('inventory?days=14'),
    api('connectivity'),
    api('sandboxes'),
    api('autoscale').catch(() => null),
  ]);

  // Top health dot & fixed-height 36px alert strip (never shifts layout vertically)
  const dot = $('healthDot');
  const alertEl = $('alertStrip');
  const popEl = $('alertPopover');
  const prevTrack = alertEl ? alertEl.querySelector('.alert-track') : null;
  const prevScrollLeft = prevTrack ? prevTrack.scrollLeft : 0;
  if (cluster.alerts.length === 0) {
    dot.className = 'dot';
    alertPopoverOpen = false;
    alertEl.className = 'alert-strip ok';
    alertEl.innerHTML = '<span class="alert-badge">✓ 集群正常</span><div class="alert-track">当前无活动告警</div>';
    if (popEl) {
      popEl.className = 'alert-popover';
      popEl.innerHTML = '';
    }
  } else {
    const hasCrit = cluster.alerts.some((a) => a.level === 'crit');
    const levelCls = hasCrit ? 'crit' : 'warn';
    const badgeIcon = hasCrit ? '⛔' : '⚠';
    const plainList = cluster.alerts.map((a) => '[' + a.code + '] ' + a.message).join(' · ');
    dot.className = 'dot ' + levelCls;
    alertEl.className = 'alert-strip ' + levelCls;
    alertEl.innerHTML =
      '<span class="alert-badge">' + badgeIcon + ' ' + cluster.alerts.length + ' 条告警</span>' +
      '<div class="alert-track" title="' + esc(plainList) + '">' +
        cluster.alerts.map((a) => '<span>[' + esc(a.code) + '] ' + esc(a.message) + '</span>').join('<span>·</span>') +
      '</div>' +
      '<button id="alertToggleBtn" class="alert-toggle" type="button" onclick="toggleAlertPopover(event)">' +
        (alertPopoverOpen ? '收起 ▴' : '详情 ▾') +
      '</button>';
    const nextTrack = alertEl.querySelector('.alert-track');
    if (nextTrack && prevScrollLeft > 0) nextTrack.scrollLeft = prevScrollLeft;
    if (popEl) {
      popEl.className = 'alert-popover ' + levelCls + (alertPopoverOpen ? ' open' : '');
      popEl.innerHTML = cluster.alerts.map((a) =>
        '<div class="alert-popover-item"><span class="pill ' + (a.level === 'crit' ? 'crit' : 'warn') + '" style="margin-right:6px">' + esc(a.code) + '</span>' + esc(a.message) + '</div>'
      ).join('');
    }
  }

  // Row 1: 6-card dense KPI strip
  const s = cluster.summary;
  const t = inv.today;
  const uSum = conn.activeUsersSummary || {
    totalRegistered: t.totalUsers,
    boundUsers: conn.stickyRoutes.length,
    onlineWsUsers: 0,
    runningTurnUsers: 0,
    totalActiveWs: s.totalActiveWs,
    totalActiveTurns: s.totalActiveAgents,
  };
  const pgProbe = conn.infrastructure.find((i) => /postgres/i.test(i.name));
  const rdProbe = conn.infrastructure.find((i) => /redis/i.test(i.name));
  const okNodes = conn.nodes.filter((n) => n.ok).length;
  const cordisCnt = s.totalCordisInstances ?? 0;
  const avgCordisMb = s.avgCordisRssMb ? ('~' + s.avgCordisRssMb + 'MB/实例') : ('Worker RSS ' + (s.totalWorkerRssMb || 0) + 'MB');
  const sbxCap = s.sandboxTotalSlots || 0;
  const sbxQ = s.sandboxTotalQueued || 0;
  const sbxW95 = s.sandboxMaxWaitP95Ms || 0;
  const gwShed = s.totalGatewayLoadShed || 0;
  const gw429 = s.totalGatewayLoginLimited || 0;
  const pools = sbx.pools || s.sandboxPools;
  const sbxNormalTotal = pools ? ((pools.totalCompleted || 0) + (pools.totalExitedNonZero || 0)) : 0;
  const sbxQueueTo = pools ? (pools.totalTimedOut || 0) : 0;
  const sbxRejFull = pools ? ((pools.totalRejectedFull || 0) + (pools.totalRejectedPressure || 0)) : 0;
  // INV-S4: Separate genuine bwrap/container/OOM infra failures from queue backpressure (429 full & 60s queue T/O)
  const sbxRealInfraErr = pools
    ? (pools.totalExecInfraFailed != null
        ? pools.totalExecInfraFailed
        : Math.max(0, (pools.totalInfraFailed || 0) - sbxQueueTo))
    : 0;
  const sbxDoneTotal = sbxNormalTotal + sbxRealInfraErr;
  const sbxInfraHealthPct = sbxDoneTotal > 0 ? Math.round((sbxNormalTotal / sbxDoneTotal) * 1000) / 10 : 100;
  const sbxExit0Pct = sbxNormalTotal > 0 ? Math.round(((pools.totalCompleted || 0) / sbxNormalTotal) * 1000) / 10 : 100;

  $('kpiStrip').innerHTML = [
    {
      lbl: '在线机器与弹性', tag: 'GW '+s.gateways+' · W '+s.sharedWorkers+' · S '+s.sandboxNodes,
      val: s.onlineNodes + ' / ' + s.totalNodes + (auto && auto.autoscaledWorkers.length ? (' (+' + auto.autoscaledWorkers.length + ')') : ''),
      sub: 'Drain ' + s.drainingNodes + ' · Offline ' + s.offlineNodes + (auto ? (' · 协调 ' + auto.regime) : ''),
    },
    {
      lbl: 'Cordis 实例 & 活跃 Turn', tag: s.totalActiveWs + ' WS',
      val: cordisCnt + ' Cordis · ' + s.totalActiveAgents + ' Turn',
      sub: avgCordisMb + ' · 粘性绑定 ' + s.stickyRoutes,
    },
    {
      lbl: '活跃用户实时统计', tag: '总注册 ' + uSum.totalRegistered,
      val: uSum.runningTurnUsers + ' 执行 · ' + uSum.onlineWsUsers + ' 在线',
      sub: '粘性绑定 ' + uSum.boundUsers + ' 人 · 今日新增 +' + t.newUsers + 'U / +' + t.newSessions + 'S',
    },
    {
      lbl: '独立沙盒执行池', tag: '真健康 ' + sbxInfraHealthPct + '% · W95 ' + sbxW95 + 'ms',
      val: s.runningSandboxes + ' / ' + (sbxCap || '-') + ' 槽',
      sub: '排队 ' + sbxQ + ' · 429背压 ' + sbxRejFull + ' · T/O ' + sbxQueueTo + ' · 真故障 ' + sbxRealInfraErr + ' · exit0 ' + sbxExit0Pct + '%',
    },
    {
      lbl: '核心连通 & 网关防护', tag: okNodes + '/' + conn.nodes.length + ' 节点 OK',
      val: (pgProbe && pgProbe.ok ? 'PG '+pgProbe.latencyMs+'ms' : 'PG ERR') + ' · ' + (rdProbe && rdProbe.ok ? 'R '+rdProbe.latencyMs+'ms' : 'R ERR'),
      sub: '网关 503卸压 ' + gwShed + ' · 429限流 ' + gw429 + ' · CP ' + cluster.controlPlaneNodeId,
    },
    {
      lbl: '日库存与 PG 存储', tag: '今日 ' + fmtCompactNum(t.dailyTokens) + ' tok',
      val: t.totalSessions + ' 会话 · ' + fmtCompactNum(t.totalEvents) + ' 事件',
      sub: 'PG ' + t.pgDbSizeMb + 'MB · 附件 ' + t.attachmentsMb + 'MB · 工作区 ' + t.workspacesMb + 'MB',
    },
  ].map((k) =>
    '<div class="kpi">' +
      '<div class="kpi-top"><span>'+esc(k.lbl)+'</span><span class="mono">'+esc(k.tag)+'</span></div>' +
      '<div class="kpi-val">'+esc(k.val)+'</div>' +
      '<div class="kpi-sub">'+esc(k.sub)+'</div>' +
    '</div>'
  ).join('');

  // Row 2: 2x3 Aggregated Live Charts + node filter options
  const sel = $('monNodeSelect');
  const prev = sel.value;
  sel.innerHTML = '<option value="">全部节点 · 集群聚合 ('+metrics.availableNodes.length+')</option>' +
    metrics.availableNodes.map((n) => '<option value="'+esc(n.nodeId)+'">'+esc(n.nodeId)+' ['+esc(n.nodeRole)+']</option>').join('');
  sel.value = prev;

  const latest = metrics.latest;
  const hostCores = metrics.hostCpuCores || s.hostCpuCores || 8;
  const bucketTag = metrics.bucketSec ? (metrics.bucketSec + 's桶 · ' + metrics.history.length + '点') : (metrics.history.length + '点');
  const llmArr = Array.isArray(metrics.llmThroughput) ? metrics.llmThroughput : [];
  const latestLlm = llmArr[llmArr.length - 1];

  $('bizChartMeta').textContent = latest ? ('Cordis ' + (latest.cordisInstances ?? latest.activeUsers ?? 0) + ' · Turn ' + (latest.activeSessions ?? latest.activeAgents ?? 0) + ' · WS ' + latest.activeWs) : '-';
  $('cpuChartMeta').textContent = latest
    ? ('App ' + (latest.appHostCpuPct ?? latest.hostCpuPct) + '%' + (latest.sandboxHostCpuPct != null ? (' · Sbx ' + latest.sandboxHostCpuPct + '%') : '') + ' · Load ' + latest.load1m + '/' + hostCores + '核')
    : bucketTag;
  $('memChartMeta').textContent = latest
    ? ('App ' + (latest.appMemPct ?? latest.memPct) + '%' + (latest.sandboxMemPct != null ? (' · Sbx ' + latest.sandboxMemPct + '%') : '') + ' · W总 ' + (latest.workerRssTotalMb ?? latest.nodeRssMb) + 'M')
    : '-';
  $('loopChartMeta').textContent = latest ? ('EL p99 ' + latest.eventLoopP99Ms + 'ms · Worker ' + (latest.workerCount ?? s.sharedWorkers) + '台') : '-';
  const hasUnifiedPool = Boolean(pools && pools.unified && pools.unified.onlineNodes > 0 && pools.execClasses);
  $('sbxChartMeta').textContent = hasUnifiedPool
    ? ('Fast ' + pools.execClasses.fast.running + '/' + pools.execClasses.fast.capacity + ' (Q' + pools.execClasses.fast.queued + ' ' + pools.execClasses.fast.queueWaitP95Ms + 'ms) · Batch ' + pools.execClasses.batch.running + '/' + pools.execClasses.batch.capacity + ' (Q' + pools.execClasses.batch.queued + ' ' + pools.execClasses.batch.queueWaitP95Ms + 'ms) · BG ' + pools.execClasses.background.running + '/' + pools.execClasses.background.capacity)
    : (pools && (pools.light.onlineNodes > 0 || pools.heavy.onlineNodes > 0)
        ? ('Light ' + pools.light.running + '/' + pools.light.capacity + ' (Q' + pools.light.queued + ' ' + pools.light.queueWaitP95Ms + 'ms) · Heavy ' + pools.heavy.running + '/' + pools.heavy.capacity + ' (Q' + pools.heavy.queued + ' ' + pools.heavy.queueWaitP95Ms + 'ms)')
        : (latest ? ('Run ' + (latest.sandboxRunning ?? 0) + '/' + (sbxCap || '-') + ' · Q ' + (latest.sandboxQueued ?? 0) + ' · W95 ' + sbxW95 + 'ms') : '-'));
  $('llmChartMeta').textContent = latestLlm
    ? (latestLlm.requestsPerMin + ' req/m · ' + latestLlm.kTokensPerMin + ' Ktok/m · PG ' + (latest ? latest.pgActiveConns + '/' + latest.pgTotalConns : '-'))
    : ('PG 连接 ' + (latest ? (latest.pgActiveConns + '/' + latest.pgTotalConns) : '-') + ' · 503:' + gwShed + ' 429:' + gw429);

  lastChartPayload = {
    history: metrics.history,
    llmThroughput: llmArr,
    hostCpuCores: hostCores,
    sbxSlotCap: sbxCap,
    scaleUpElP99Ms: auto && auto.config ? auto.config.workerScaleUpElP99Ms : 80,
  };
  renderAllCharts(lastChartPayload);

  // Row 3 Left: Compact Cluster Node Fleet (true cgroup container RAM % + Worker skew indicator!)
  const onlineWorkers = cluster.nodes.filter((n) => n.nodeRole === 'worker' && n.healthy && n.status === 'online');
  const avgWorkerUsers = onlineWorkers.length > 0
    ? onlineWorkers.reduce((acc, w) => acc + (Number(w.activeUsers) || 0), 0) / onlineWorkers.length
    : 0;
  $('clusterNodeMeta').textContent = 'CP: ' + cluster.controlPlaneNodeId + ' · Redis ' + s.redisLatencyMs + 'ms';
  $('nodesTbody').innerHTML = cluster.nodes.map((n) => {
    const canDrain = n.nodeRole === 'worker' || n.nodeRole === 'sandbox';
    const actBtn = canDrain
      ? (n.status === 'draining'
          ? '<button class="btn xs primary" data-node-act="resume" data-node-id="'+esc(n.nodeId)+'">恢复</button>'
          : '<button class="btn xs warn" data-node-act="drain" data-node-id="'+esc(n.nodeId)+'">Drain</button>')
      : '<span style="color:var(--dim)">-</span>';
    const hasContainerCpu = n.containerCpuPct != null && isFinite(Number(n.containerCpuPct));
    const cpuPct = Math.min(100, Math.max(0, Number(hasContainerCpu ? n.containerCpuPct : n.cpuPct) || 0));
    const hostCpu = Math.min(100, Math.max(0, Number(n.cpuPct) || 0));
    const coreTxt = n.containerCpuCores != null && isFinite(Number(n.containerCpuCores)) ? (' ' + Number(n.containerCpuCores).toFixed(2) + 'c') : '';
    const cpuTip = hasContainerCpu ? ('容器真实 CPU: ' + cpuPct + '%' + coreTxt + ' · 宿主机 CPU: ' + hostCpu + '%') : ('宿主机 CPU: ' + hostCpu + '%');
    const hostMemPct = Math.min(100, Math.max(0, Number(n.memPct) || 0));
    const hasContainerMem = n.containerMemLimitMb != null && Number(n.containerMemLimitMb) > 0;
    const hasCgroupUsed = n.containerMemUsedMb != null && isFinite(Number(n.containerMemUsedMb));
    const memUsedDisplayMb = Math.round(hasCgroupUsed ? Number(n.containerMemUsedMb) : (Number(n.nodeRssMb) || 0));
    const displayMemPct = hasContainerMem
      ? Math.min(100, Math.round((memUsedDisplayMb / Number(n.containerMemLimitMb)) * 100))
      : hostMemPct;
    const memTip = hasContainerMem
      ? ('容器真实内存(cgroup): ' + memUsedDisplayMb + 'M / 上限 ' + Math.round(Number(n.containerMemLimitMb)) + 'M (' + displayMemPct + '%) · 进程 RSS: ' + n.nodeRssMb + 'M · 宿主机 RAM: ' + hostMemPct + '%')
      : ('宿主机 RAM: ' + hostMemPct + '% · 进程 RSS: ' + n.nodeRssMb + 'M');
    const isSkewed = n.nodeRole === 'worker' && onlineWorkers.length >= 2 && avgWorkerUsers >= 4 && Number(n.activeUsers) > avgWorkerUsers * 1.5;
    const roleBadge = n.nodeRole === 'sandbox'
      ? '<span class="pill '+(n.sandboxProfile==='light' || n.sandboxProfile==='unified'?'ok':'info')+'">'+esc(n.nodeRole)+':'+esc((n.sandboxProfile||'heavy').toUpperCase())+'</span>'
      : '<span class="pill info">'+esc(n.nodeRole)+'</span>';
    return '<tr>' +
      '<td class="mono"><strong>'+esc(n.nodeId)+'</strong><span class="node-sub">'+esc(n.endpointUrl.replace(/^https?:\\/\\//,''))+'</span></td>' +
      '<td>'+roleBadge+'</td>' +
      '<td>'+statusBadge(n.status, n.healthy)+'</td>' +
      '<td title="'+esc(cpuTip)+'"><div class="meter"><span class="mono">'+cpuPct+'%</span><div class="bar-bg"><div class="bar-fill '+barCls(cpuPct)+'" style="width:'+cpuPct+'%"></div></div>'+(coreTxt?'<span class="mono" style="color:var(--muted)">'+esc(coreTxt.trim())+'</span>':'')+'</div></td>' +
      '<td title="'+esc(memTip)+'"><div class="meter"><span class="mono">'+displayMemPct+'%</span><div class="bar-bg"><div class="bar-fill '+barCls(displayMemPct)+'" style="width:'+displayMemPct+'%"></div></div><span class="mono" style="color:var(--muted)">'+memUsedDisplayMb+'M</span></div></td>' +
      '<td class="mono">'+n.eventLoopP99Ms+'ms</td>' +
      '<td class="mono">'+(isSkewed?'<span class="c-warn" title="用户数超过平均 1.5 倍">⚠ </span>':'')+n.activeUsers+'/'+n.activeWs+'/'+n.activeAgents+'/'+n.activeSandboxes+'</td>' +
      '<td class="mono" style="color:var(--muted)">'+fmtTime(n.lastHeartbeat)+'</td>' +
      '<td>'+actBtn+'</td>' +
    '</tr>';
  }).join('');
  if (auto) {
    const regCls = auto.regime === 'contention' ? 'crit' : (auto.regime === 'balanced' ? 'ok' : 'warn');
    const lastAct = auto.recentActions && auto.recentActions[0] ? (auto.recentActions[0].action + ': ' + auto.recentActions[0].detail.slice(0, 56)) : '平稳运行';
    const sbxKnobLabel = hasUnifiedPool
      ? ('Unified Batch ' + (auto.config.unifiedBatchMinSlots||6) + '~' + (auto.config.unifiedBatchMaxSlots||10) + '槽')
      : ('Heavy ' + auto.config.sandboxMinSlots + '~' + auto.config.sandboxMaxSlots + ' · Light ' + (auto.config.lightSandboxMinSlots||12) + '~' + (auto.config.lightSandboxMaxSlots||24) + '槽');
    $('vipSlotNote').innerHTML =
      '<span class="row">' +
        '<strong>双向弹性协调器</strong>' +
        '<span class="pill '+regCls+'">'+esc(auto.regime)+'</span>' +
        '<span class="mono">Worker '+auto.config.minWorkers+'~'+auto.config.maxWorkers+' (弹性+'+auto.autoscaledWorkers.length+') · '+sbxKnobLabel+'</span>' +
        '<span class="pill '+(auto.dockerScaler.available?'ok':'warn')+'">Docker '+(auto.dockerScaler.available?'OK':'降级')+'</span>' +
        '<span style="color:var(--muted)">'+esc(lastAct)+'</span>' +
      '</span>' +
      '<span class="row">' +
        '<button class="btn xs primary" onclick="scaleWorkerAction(\\'up\\')">+ 扩 Worker</button>' +
        '<button class="btn xs warn" onclick="scaleWorkerAction(\\'down\\')">- 缩弹性 Worker</button>' +
        '<button class="btn xs" onclick="autoscaleTickNow()">立即协调</button>' +
      '</span>';
  } else {
    $('vipSlotNote').innerHTML = '<span><strong>VIP 独享容器槽位 (Layer 2B)</strong>：'+esc(cluster.vipPoolSlot.reservedCapacity)+'</span><span class="mono">支持动态注册发现</span>';
  }

  // Row 3 Right: Active Users Summary + Inline Connectivity Probes + Live Active Users List (500-user ready)
  $('activeUserKpis').innerHTML = [
    { lbl: '对话执行中', val: uSum.runningTurnUsers + ' 人', sub: uSum.totalActiveTurns + ' 活跃 Turn', cls: uSum.runningTurnUsers > 0 ? 'live' : '' },
    { lbl: '在线 WS 用户', val: uSum.onlineWsUsers + ' 人', sub: uSum.totalActiveWs + ' 条连接', cls: uSum.onlineWsUsers > 0 ? 'info' : '' },
    { lbl: '粘性路由绑定', val: uSum.boundUsers + ' 人', sub: '已分配 Worker 槽位', cls: '' },
    { lbl: '总注册账号', val: uSum.totalRegistered + ' 人', sub: '今日新增 +' + t.newUsers, cls: '' },
  ].map((item) =>
    '<div class="user-kpi">' +
      '<div class="user-kpi-lbl">'+esc(item.lbl)+'</div>' +
      '<div class="user-kpi-val '+item.cls+'">'+esc(item.val)+'</div>' +
      '<div class="user-kpi-sub">'+esc(item.sub)+'</div>' +
    '</div>'
  ).join('');

  const probeChips = [
    ...conn.infrastructure.map((x) =>
      '<span class="probe-chip '+(x.ok?'ok':'fail')+'"><strong>'+esc(x.name.replace(/\\s*\\([^)]*\\)/,''))+'</strong> '+(x.ok?'<span class="c-ok">✓ '+x.latencyMs+'ms</span>':'<span class="c-crit">✗ FAIL</span>')+'</span>'
    ),
    ...conn.nodes.map((n) =>
      '<span class="probe-chip '+(n.ok?'ok':'fail')+' mono">'+esc(n.nodeId)+' '+(n.ok?'<span class="c-ok">'+n.latencyMs+'ms</span>':'<span class="c-crit">ERR</span>')+'</span>'
    ),
  ];
  $('probeStrip').innerHTML = probeChips.join('');

  lastActiveUsers = Array.isArray(conn.activeUsers)
    ? conn.activeUsers
    : conn.stickyRoutes.map((r) => ({
        userId: r.userId,
        username: r.username || r.userId,
        displayName: r.username || r.userId,
        role: 'user',
        nodeId: r.nodeId,
        wsCount: 0,
        activeTurns: 0,
        idleSec: null,
        status: 'idle',
        lastSeenAt: r.lastSeenAt,
      }));
  const wSel = $('userWorkerSelect');
  const prevW = wSel.value;
  const workerIds = [...new Set(lastActiveUsers.map((u) => u.nodeId).filter(Boolean))].sort();
  wSel.innerHTML = '<option value="">全部Worker</option>' + workerIds.map((id) => '<option value="'+esc(id)+'">'+esc(id)+'</option>').join('');
  wSel.value = workerIds.includes(prevW) ? prevW : '';
  userWorkerFilter = wSel.value;
  $('routeCountMeta').textContent = '在线 ' + uSum.onlineWsUsers + ' / 绑定 ' + lastActiveUsers.length;
  renderActiveUsersTable();

  // Row 4 Left: Sandbox Pool Nodes Strip (Unified 3-Slice MLFQ or Legacy Split-Tier + 5-Way Honest Metrics) + Live Executions
  const lRealErr = pools ? (pools.light.totalExecInfraFailed ?? Math.max(0, (pools.light.totalInfraFailed||0) - (pools.light.totalTimedOut||0))) : 0;
  const hRealErr = pools ? (pools.heavy.totalExecInfraFailed ?? Math.max(0, (pools.heavy.totalInfraFailed||0) - (pools.heavy.totalTimedOut||0))) : 0;
  const tierChips = pools
    ? (hasUnifiedPool
        ? [
            '<span class="probe-chip ok"><span class="pill ok">FAST车道</span> <span class="mono">Run '+pools.execClasses.fast.running+'/'+pools.execClasses.fast.capacity+' · Q '+pools.execClasses.fast.queued+'/'+pools.execClasses.fast.maxQueued+' · W95 '+pools.execClasses.fast.queueWaitP95Ms+'ms · 429:'+(pools.execClasses.fast.totalRejectedFull||0)+'</span></span>',
            '<span class="probe-chip '+(pools.execClasses.batch.queued>0?'warn':'ok')+'"><span class="pill info">BATCH池</span> <span class="mono">Run '+pools.execClasses.batch.running+'/'+pools.execClasses.batch.capacity+' · Q '+pools.execClasses.batch.queued+'/'+pools.execClasses.batch.maxQueued+' · W95 '+pools.execClasses.batch.queueWaitP95Ms+'ms · 429:'+(pools.execClasses.batch.totalRejectedFull||0)+' · T/O:'+(pools.execClasses.batch.totalTimedOut||0)+'</span></span>',
            '<span class="probe-chip ok"><span class="pill">BG后台</span> <span class="mono">Run '+pools.execClasses.background.running+'/'+pools.execClasses.background.capacity+' · Q '+pools.execClasses.background.queued+'/'+pools.execClasses.background.maxQueued+'</span></span>',
            '<span class="probe-chip '+(sbxRealInfraErr>0?'fail':'ok')+'"><span class="mono">沙盒健康 '+sbxInfraHealthPct+'% · OK '+(pools.totalCompleted||0)+' · Exit≠0 '+(pools.totalExitedNonZero||0)+' · 429背压 '+sbxRejFull+' · 排队T/O '+sbxQueueTo+' · 真故障 '+sbxRealInfraErr+'</span></span>',
          ]
        : [
            '<span class="probe-chip '+(pools.light.onlineNodes>0?(lRealErr>0?'fail':'ok'):'warn')+'"><span class="pill ok">LIGHT池</span> <span class="mono">'+pools.light.onlineNodes+'节点 · Run '+pools.light.running+'/'+pools.light.capacity+' · Q '+pools.light.queued+'/'+pools.light.maxQueued+' · W95 '+pools.light.queueWaitP95Ms+'ms · 429:'+(pools.light.totalRejectedFull||0)+' · T/O:'+(pools.light.totalTimedOut||0)+' · 真故障:'+lRealErr+'</span></span>',
            '<span class="probe-chip '+(pools.heavy.onlineNodes>0?(hRealErr>0?'fail':'ok'):'fail')+'"><span class="pill info">HEAVY池</span> <span class="mono">'+pools.heavy.onlineNodes+'节点 · Run '+pools.heavy.running+'/'+pools.heavy.capacity+' · Q '+pools.heavy.queued+'/'+pools.heavy.maxQueued+' · W95 '+pools.heavy.queueWaitP95Ms+'ms · 429:'+(pools.heavy.totalRejectedFull||0)+' · T/O:'+(pools.heavy.totalTimedOut||0)+' · 真故障:'+hRealErr+'</span></span>',
            '<span class="probe-chip '+(sbxRealInfraErr>0?'fail':'ok')+'"><span class="mono">沙盒健康 '+sbxInfraHealthPct+'% · OK '+(pools.totalCompleted||0)+' · Exit≠0 '+(pools.totalExitedNonZero||0)+' · 429背压 '+sbxRejFull+' · 排队T/O '+sbxQueueTo+' · 真故障 '+sbxRealInfraErr+'</span></span>',
          ])
    : [];
  $('sbxNodeStrip').innerHTML = sbx.nodes.length === 0
    ? '<span class="pill crit">无在线 Sandbox 节点</span>'
    : tierChips.concat(sbx.nodes.map((n) => {
        const prof = (n.sandboxProfile || (n.metadata && n.metadata.sandboxProfile) || 'heavy');
        const lim = (n.metadata && n.metadata.limits && n.metadata.limits.maxConcurrentGlobal) ?? (n.metadata && n.metadata.maxConcurrentGlobal) ?? '-';
        const maxQ = (n.metadata && n.metadata.limits && n.metadata.limits.maxQueuedGlobal) ?? (n.metadata && n.metadata.maxQueuedGlobal) ?? '-';
        const w95 = (n.metadata && n.metadata.queueWaitP95Ms != null) ? (' · W95 ' + n.metadata.queueWaitP95Ms + 'ms') : '';
        const cgOn = n.metadata && n.metadata.cgroupV2 && n.metadata.cgroupV2.enabled;
        const mlfqMeta = n.metadata && n.metadata.mlfq;
        const pressMeta = n.metadata && n.metadata.poolPressure;
        const ecMeta = n.metadata && n.metadata.execClasses;
        const coreNum = Number(n.containerCpuLimitCores);
        const coreCap = n.containerCpuLimitCores != null && isFinite(coreNum) && coreNum > 0 ? ((Math.round(coreNum * 10) / 10) + 'c') : '';
        const cCpu = n.containerCpuPct != null && isFinite(Number(n.containerCpuPct)) ? (Math.round(Number(n.containerCpuPct)) + '%' + (coreCap ? '/' + coreCap : '')) : '';
        const detailTxt = ecMeta
          ? ('F '+(ecMeta.fast?.running ?? 0)+'/'+(ecMeta.fast?.capacity ?? '-')+' · B '+(ecMeta.batch?.running ?? 0)+'/'+(ecMeta.batch?.capacity ?? '-')+' (Q'+(ecMeta.batch?.queued ?? 0)+') · BG '+(ecMeta.background?.running ?? 0)+'/'+(ecMeta.background?.capacity ?? '-') + (mlfqMeta ? (' · MLFQ:'+(mlfqMeta.demotions ?? mlfqMeta.migrations ?? 0)+'↓') : '') + (pressMeta ? (' · PSI:'+Math.round(pressMeta.cpuPsiSomeAvg10||0)+'% PID:'+(pressMeta.pidsCurrent ?? 0)) : ''))
          : ('Run '+n.activeSandboxes+'/'+lim+' · Q '+n.sandboxQueued+'/'+maxQ+w95);
        return '<span class="probe-chip '+(n.healthy?'ok':'fail')+'">' +
          '<span class="pill '+(prof==='light' || prof==='unified'?'ok':'info')+'">'+esc(String(prof).toUpperCase())+'</span> ' +
          '<strong class="mono">'+esc(n.nodeId)+'</strong> ' +
          statusBadge(n.status, n.healthy) + ' ' +
          (n.metadata && n.metadata.bwrapAvailable ? '<span class="c-ok">bwrap✓</span>' : '<span class="c-warn">bwrap?</span>') +
          (cgOn ? ' <span class="c-ok">cg2✓</span>' : '') +
          ' <span class="mono">'+(cCpu ? 'CPU '+esc(cCpu)+' · ' : '')+esc(detailTxt)+'</span>' +
        '</span>';
      })).join('');
  lastSbxExecs = Array.isArray(sbx.executions) ? sbx.executions : [];
  renderSandboxExecsTable();

  // Row 4 Right: 14-day Inventory + PG Table Breakdown
  $('invAttMeta').textContent = '附件: ' + inv.attachments.driver + ' (' + inv.attachments.totalCount + ' 项) · PG ' + t.pgDbSizeMb + 'MB';
  $('invTbody').innerHTML = inv.history.slice().reverse().map((r) => '<tr>' +
    '<td class="mono">'+esc(r.day.slice(5))+'</td>' +
    '<td class="mono">'+r.totalUsers+'<span class="c-ok">(+'+r.newUsers+')</span></td>' +
    '<td class="mono">'+r.totalSessions+'<span class="c-info">(+'+r.newSessions+')</span></td>' +
    '<td class="mono">'+fmtCompactNum(r.totalEvents)+'<span style="color:var(--muted)">(+'+r.newEvents+')</span></td>' +
    '<td class="mono">'+fmtCompactNum(r.dailyTokens)+'/'+r.dailyRequests+'</td>' +
    '<td class="mono">'+r.pgDbSizeMb+'M/'+r.workspacesMb+'M</td>' +
  '</tr>').join('');
  const maxTableMb = Math.max(0.01, ...inv.tableBreakdown.map((tb) => Number(tb.sizeMb) || 0));
  $('pgTablesTbody').innerHTML = inv.tableBreakdown.map((tb) => {
    const pct = Math.min(100, Math.round(((Number(tb.sizeMb) || 0) / maxTableMb) * 100));
    return '<tr>' +
      '<td class="mono">'+esc(tb.table)+'</td>' +
      '<td class="mono">'+tb.rows+'</td>' +
      '<td><div class="meter"><span class="mono">'+tb.sizeMb+'M</span><div class="bar-bg"><div class="bar-fill" style="width:'+pct+'%"></div></div></div></td>' +
    '</tr>';
  }).join('');
}

async function loadGovernance() {
  const [uRes, kRes, aRes] = await Promise.all([api('users'), api('platform-keys'), api('audit?limit=40')]);
  $('userCountMeta').textContent = '共 ' + uRes.users.length + ' 账号';
  $('pkCountMeta').textContent = kRes.keys.length + ' 把平台 Key';
  $('auditCountMeta').textContent = '最新 ' + aRes.logs.length + ' 条';

  $('usersTbody').innerHTML = uRes.users.map((u) => '<tr>' +
    '<td><strong>'+esc(u.username)+'</strong> <span style="color:var(--muted)">'+esc(u.displayName)+'</span></td>' +
    '<td><span class="pill '+(u.role==='admin'?'violet':'info')+'">'+esc(u.role)+'</span></td>' +
    '<td>'+(u.status==='active'?'<span class="pill ok">ACTIVE</span>':'<span class="pill crit">OFF</span>')+'</td>' +
    '<td class="mono">S:'+u.quota.maxActiveSessions+' A:'+u.quota.maxTotalActiveAgents+'</td>' +
    '<td class="row">' +
      '<button class="btn xs" onclick="resetPass(\\''+esc(u.id)+'\\',\\''+esc(u.username)+'\\')">改密</button>' +
      '<button class="btn xs" onclick="toggleRole(\\''+esc(u.id)+'\\',\\''+(u.role==='admin'?'user':'admin')+'\\')">'+(u.role==='admin'?'降普通':'升管理')+'</button>' +
      '<button class="btn xs '+(u.status==='active'?'warn':'primary')+'" onclick="toggleUser(\\''+esc(u.id)+'\\',\\''+(u.status==='active'?'disabled':'active')+'\\')">'+(u.status==='active'?'停用':'启用')+'</button>' +
      '<button class="btn xs danger" onclick="routeAction(\\''+esc(u.id)+'\\',\\'kick\\')">踢下线</button>' +
    '</td>' +
  '</tr>').join('');

  $('pkTbody').innerHTML = kRes.keys.length === 0
    ? '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:12px">暂无平台密钥</td></tr>'
    : kRes.keys.map((k) => '<tr>' +
        '<td><span class="pill info">'+esc(k.provider)+'</span></td>' +
        '<td>'+esc(k.label)+'</td>' +
        '<td class="mono">'+esc(k.keyHint)+'</td>' +
        '<td class="mono" style="max-width:150px;overflow:hidden;text-overflow:ellipsis" title="'+esc((k.allowedModels||[]).join(', '))+'">'+esc((k.allowedModels||[]).join(', ') || '全部')+'</td>' +
        '<td><button class="btn xs danger" onclick="delPk(\\''+esc(k.id)+'\\')">删除</button></td>' +
      '</tr>').join('');

  $('auditTbody').innerHTML = aRes.logs.map((l) => '<tr>' +
    '<td class="mono" style="color:var(--muted)">'+fmtTime(l.createdAt)+'</td>' +
    '<td class="mono">'+esc(l.action)+'</td>' +
    '<td class="mono">'+esc((l.targetType||'')+':'+(l.targetId||'').slice(0,14))+'</td>' +
    '<td class="mono" style="color:var(--muted);max-width:220px;overflow:hidden;text-overflow:ellipsis" title="'+esc(JSON.stringify(l.details||{}))+'">'+esc(JSON.stringify(l.details||{}).slice(0,90))+'</td>' +
  '</tr>').join('');
}

window.nodeAction = async (nodeId, action) => {
  try {
    await api('nodes/' + encodeURIComponent(nodeId) + '/' + action, { method: 'POST' });
    notify('节点 ' + nodeId + ' 已执行 ' + action);
    await loadCockpit();
  } catch (e) { notify(e.message, true); }
};
window.scaleWorkerAction = async (action) => {
  try {
    const res = await api('autoscale/workers/scale', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    notify(res.ok ? ('弹性 Worker ' + action + ' 已触发: ' + (res.nodeId || '')) : (res.error || '操作未执行'), !res.ok);
    await loadCockpit();
  } catch (e) { notify(e.message, true); }
};
window.autoscaleTickNow = async () => {
  try {
    const res = await api('autoscale/tick', { method: 'POST' });
    notify('协调完成 [' + (res.decision && res.decision.regime) + ']: ' + ((res.decision && res.decision.reason) || '').slice(0, 70));
    await loadCockpit();
  } catch (e) { notify(e.message, true); }
};
window.routeAction = async (uid, action) => {
  try {
    await api('routes/' + encodeURIComponent(uid) + '/' + action, { method: 'POST' });
    notify('已对用户执行 ' + action);
    await refreshActive();
  } catch (e) { notify(e.message, true); }
};
window.killSandbox = async (execId, sandboxNodeId) => {
  try {
    await api('sandboxes/' + encodeURIComponent(execId) + '/kill', {
      method: 'POST',
      body: JSON.stringify({ sandboxNodeId }),
    });
    notify('已向 ' + sandboxNodeId + ' 下发 SIGKILL');
    await loadCockpit();
  } catch (e) { notify(e.message, true); }
};
window.toggleUser = async (id, status) => {
  try {
    await api('users/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ status }) });
    notify('账号状态已更新并全集群广播');
    await loadGovernance();
  } catch (e) { notify(e.message, true); }
};
window.toggleRole = async (id, role) => {
  try {
    await api('users/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ role }) });
    notify('角色已更新为 ' + role + ' 并刷新会话');
    await loadGovernance();
  } catch (e) { notify(e.message, true); }
};
window.resetPass = async (id, username) => {
  const pw = prompt('重置用户 ' + username + ' 的新密码（至少 6 位）：');
  if (!pw || pw.length < 6) { if (pw !== null) notify('密码至少 6 位', true); return; }
  try {
    await api('users/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ password: pw }) });
    notify('已重置 ' + username + ' 密码并吊销旧会话');
    await loadGovernance();
  } catch (e) { notify(e.message, true); }
};
window.delPk = async (id) => {
  try {
    await api('platform-keys/' + encodeURIComponent(id), { method: 'DELETE' });
    notify('平台密钥已删除');
    await loadGovernance();
  } catch (e) { notify(e.message, true); }
};

async function refreshActive() {
  try {
    if (activeTab === 'cockpit') await loadCockpit();
    else await loadGovernance();
    const badge = $('cpStatusBadge');
    badge.className = 'pill ok';
    badge.textContent = 'Online · ' + fmtTime(new Date().toISOString());
  } catch (err) {
    const badge = $('cpStatusBadge');
    badge.className = 'pill crit';
    badge.textContent = 'Error: ' + err.message;
  }
}

syncThemeBtn();
$('btnThemeToggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('dsh_ops_theme', next); } catch {}
  syncThemeBtn();
  if (lastChartPayload) renderAllCharts(lastChartPayload);
});

document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    activeTab = btn.dataset.tab;
    $('tab-' + activeTab).classList.add('active');
    $('monControls').style.display = activeTab === 'cockpit' ? 'flex' : 'none';
    void refreshActive();
  });
});

document.querySelectorAll('[data-range]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-range]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    monRange = btn.dataset.range;
    void loadCockpit();
  });
});

document.querySelectorAll('[data-ufilter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-ufilter]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    userFilter = btn.dataset.ufilter;
    renderActiveUsersTable();
  });
});
$('userSearchInput').addEventListener('input', (e) => {
  userSearch = e.target.value || '';
  renderActiveUsersTable();
});
$('userWorkerSelect').addEventListener('change', (e) => {
  userWorkerFilter = e.target.value || '';
  renderActiveUsersTable();
});
document.querySelectorAll('[data-sfilter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-sfilter]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    sbxFilter = btn.dataset.sfilter;
    renderSandboxExecsTable();
  });
});

$('monNodeSelect').addEventListener('change', (e) => { monNodeId = e.target.value; void loadCockpit(); });
$('btnSampleNow').addEventListener('click', async () => {
  try {
    await api('metrics/sample', { method: 'POST' });
    notify('已采集新样本入库');
    await loadCockpit();
  } catch (e) { notify(e.message, true); }
});
$('btnRefreshAll').addEventListener('click', () => void refreshActive());

$('createUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('users', {
      method: 'POST',
      body: JSON.stringify({
        username: $('nuName').value.trim(),
        displayName: $('nuDisp').value.trim() || $('nuName').value.trim(),
        password: $('nuPass').value,
        role: $('nuRole').value,
      }),
    });
    e.target.reset();
    notify('用户创建成功');
    await loadGovernance();
  } catch (err) { notify(err.message, true); }
});

$('addKeyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const modelsRaw = $('pkModels').value.trim();
    await api('platform-keys', {
      method: 'POST',
      body: JSON.stringify({
        provider: $('pkProv').value,
        label: $('pkLabel').value.trim(),
        apiKey: $('pkKey').value.trim(),
        allowedModels: modelsRaw ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
      }),
    });
    e.target.reset();
    notify('平台密钥已加密保存');
    await loadGovernance();
  } catch (err) { notify(err.message, true); }
});

void refreshActive();
setInterval(() => { if ($('autoRefresh').checked) void refreshActive(); }, 10000);
</script>
</body>
</html>`
}
