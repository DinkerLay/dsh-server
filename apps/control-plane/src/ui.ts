import type { UserRecord } from '@dsh-server/storage-pg'

export function renderOpsLoginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>管理员登录 · DSH Cluster Control Plane</title>
<style>
  :root{--bg:#090d18;--card:#101729;--border:#233152;--text:#e6edf7;--muted:#94a3b8;--accent:#7c3aed;--accent2:#3b82f6;}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at top,#1e1b4b,#090d18 58%);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;padding:20px}
  .card{width:100%;max-width:410px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:26px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:700;background:rgba(124,58,237,.18);color:#ddd6fe;border:1px solid rgba(139,92,246,.4)}
  h1{margin:12px 0 6px;font-size:20px}
  p{margin:0 0 18px;font-size:12.5px;color:var(--muted);line-height:1.5}
  label{display:block;font-size:12px;color:var(--muted);margin-bottom:5px}
  input{width:100%;padding:9px 12px;border-radius:9px;border:1px solid var(--border);background:#0a1020;color:var(--text);font-size:14px;margin-bottom:13px}
  input:focus{outline:none;border-color:#8b5cf6;box-shadow:0 0 0 3px rgba(139,92,246,.18)}
  button{width:100%;padding:10px;border-radius:9px;border:0;background:linear-gradient(135deg,#7c3aed,#4f46e5);color:#fff;font-size:14px;font-weight:700;cursor:pointer}
  button:hover{filter:brightness(1.08)}
  .err{color:#fca5a5;font-size:12.5px;margin-top:10px;min-height:18px}
  .foot{margin-top:14px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;font-size:12px;color:var(--muted)}
  .foot a{color:#93c5fd;text-decoration:none}
  .foot a:hover{text-decoration:underline}
</style>
</head>
<body>
  <div class="card">
    <span class="badge">ADMIN CONTROL PLANE · 独立运维入口</span>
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
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DSH Control Plane · 集群监控与管理大盘</title>
<style>
  :root{
    --bg:#070b14;--surface:#0e1526;--surface2:#141e35;--surface3:#1a2744;--border:#1f2e4d;
    --text:#e6edf7;--muted:#8fa2c0;--dim:#64748b;
    --accent:#3b82f6;--violet:#8b5cf6;--ok:#10b981;--warn:#f59e0b;--crit:#ef4444;--cyan:#06b6d4;
  }
  *{box-sizing:border-box}
  body{
    margin:0;background:var(--bg);color:var(--text);
    font-family:Inter,system-ui,-apple-system,"Noto Sans CJK SC",sans-serif;
    font-size:12.5px;line-height:1.4;font-variant-numeric:tabular-nums;
  }
  a{color:#93c5fd;text-decoration:none}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,"Noto Sans Mono CJK SC",monospace;font-size:11.5px}

  /* Slim 46px unified topbar with inline 2-tab switch */
  .topbar{
    position:sticky;top:0;z-index:30;height:46px;
    display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:0 14px;background:rgba(11,17,32,.95);backdrop-filter:blur(10px);
    border-bottom:1px solid var(--border);
  }
  .top-left,.top-right{display:flex;align-items:center;gap:8px;min-width:0}
  .brand{display:flex;align-items:center;gap:7px;font-weight:800;font-size:13.5px;white-space:nowrap}
  .dot{width:8px;height:8px;border-radius:999px;background:var(--ok);box-shadow:0 0 8px rgba(16,185,129,.7)}
  .dot.warn{background:var(--warn);box-shadow:0 0 8px rgba(245,158,11,.7)}
  .dot.crit{background:var(--crit);box-shadow:0 0 8px rgba(239,68,68,.8)}

  .seg{display:inline-flex;background:#0a1020;border:1px solid var(--border);border-radius:8px;padding:2px;gap:2px}
  .seg button{
    border:0;background:transparent;color:var(--muted);padding:4px 11px;border-radius:6px;
    font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;
  }
  .seg button:hover{color:var(--text)}
  .seg button.active{background:var(--accent);color:#fff}

  .pill{display:inline-flex;align-items:center;gap:4px;padding:1.5px 7px;border-radius:999px;font-size:10.5px;font-weight:700;border:1px solid var(--border);background:var(--surface2);color:var(--muted);white-space:nowrap}
  .pill.ok{color:#34d399;border-color:rgba(16,185,129,.38);background:rgba(16,185,129,.12)}
  .pill.warn{color:#fbbf24;border-color:rgba(245,158,11,.38);background:rgba(245,158,11,.12)}
  .pill.crit{color:#fb7185;border-color:rgba(239,68,68,.42);background:rgba(239,68,68,.14)}
  .pill.info{color:#60a5fa;border-color:rgba(59,130,246,.38);background:rgba(59,130,246,.12)}
  .pill.violet{color:#c4b5fd;border-color:rgba(139,92,246,.42);background:rgba(139,92,246,.14)}

  .btn{
    padding:4px 9px;border-radius:6px;border:1px solid var(--border);background:var(--surface2);
    color:var(--text);font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap;
  }
  .btn:hover{border-color:var(--accent);background:var(--surface3)}
  .btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
  .btn.danger{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.45);color:#fca5a5}
  .btn.warn{background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.45);color:#fcd34d}
  .btn.xs{padding:2px 6px;font-size:11px;border-radius:5px}

  select,input{
    padding:4px 8px;border-radius:6px;border:1px solid var(--border);
    background:#091020;color:var(--text);font-size:11.5px;
  }
  select:focus,input:focus{outline:none;border-color:var(--accent)}

  /* High-density workspace canvas */
  .wrap{max-width:1680px;margin:0 auto;padding:10px 14px 28px}
  .panel{display:none}
  .panel.active{display:block}

  .alert-strip{
    display:none;margin-bottom:8px;padding:6px 11px;border-radius:8px;
    font-size:12px;font-weight:600;align-items:center;gap:10px;flex-wrap:wrap;
  }
  .alert-strip.show{display:flex}
  .alert-strip.warn{background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.4);color:#fcd34d}
  .alert-strip.crit{background:rgba(239,68,68,.14);border:1px solid rgba(239,68,68,.45);color:#fca5a5}

  /* Row grids */
  .kpi-strip{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin-bottom:10px}
  .charts-row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:10px}
  .bento-7-5{display:grid;grid-template-columns:7fr 5fr;gap:10px;margin-bottom:10px}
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
    padding:8px 11px;display:flex;flex-direction:column;justify-content:space-between;min-height:66px;
  }
  .kpi-top{display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--muted)}
  .kpi-val{font-size:19px;font-weight:800;letter-spacing:-0.02em;line-height:1.15;margin:2px 0;color:#f8fafc}
  .kpi-sub{font-size:10.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

  .card{
    background:var(--surface);border:1px solid var(--border);border-radius:10px;
    padding:10px 12px;display:flex;flex-direction:column;min-width:0;
  }
  .card-hd{
    display:flex;align-items:center;justify-content:space-between;gap:8px;
    margin-bottom:7px;padding-bottom:6px;border-bottom:1px solid rgba(31,46,77,.65);
  }
  .card-title{font-size:12.5px;font-weight:800;color:#f1f5f9;display:flex;align-items:center;gap:6px}
  .card-meta{font-size:11px;color:var(--muted);white-space:nowrap}

  /* Compact tables */
  .scroll{overflow-x:auto;max-height:285px;overflow-y:auto}
  .scroll.tall{max-height:520px}
  table{width:100%;border-collapse:collapse;font-size:11.5px}
  th,td{text-align:left;padding:5px 7px;border-bottom:1px solid rgba(31,46,77,.7);vertical-align:middle;white-space:nowrap}
  th{color:var(--muted);font-weight:700;font-size:10.5px;text-transform:uppercase;letter-spacing:.02em;position:sticky;top:0;background:var(--surface);z-index:2}
  tr:hover td{background:rgba(59,130,246,.05)}

  .meter{display:inline-flex;align-items:center;gap:5px;min-width:86px}
  .bar-bg{flex:1;height:5px;background:var(--surface3);border-radius:999px;overflow:hidden;min-width:34px}
  .bar-fill{height:100%;border-radius:999px;background:var(--accent)}
  .bar-fill.ok{background:var(--ok)}
  .bar-fill.warn{background:var(--warn)}
  .bar-fill.crit{background:var(--crit)}

  .probe-strip{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px}
  .probe-chip{
    display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:7px;
    background:#0a1122;border:1px solid var(--border);font-size:11px;
  }
  .probe-chip.ok{border-color:rgba(16,185,129,.35)}
  .probe-chip.fail{border-color:rgba(239,68,68,.5);background:rgba(239,68,68,.1)}

  svg.chart{width:100%;height:132px;display:block}
  .chart-legend{display:flex;align-items:center;gap:10px;font-size:10.5px;color:var(--muted);margin-bottom:2px}
  .vip-line{
    margin-top:7px;padding:5px 9px;border-radius:7px;font-size:11px;color:#c4b5fd;
    background:rgba(139,92,246,.08);border:1px dashed rgba(139,92,246,.42);
    display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;
  }
  .form-inline{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;align-items:center}
  .form-inline input{min-width:100px;flex:1}
  .row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
  .toast{
    position:fixed;right:16px;bottom:16px;z-index:50;padding:8px 14px;border-radius:8px;
    background:#172554;border:1px solid #3b82f6;color:#eff6ff;font-size:12px;font-weight:600;
    box-shadow:0 12px 30px rgba(0,0,0,.45);display:none;
  }
  .toast.show{display:block}
  .toast.err{background:#450a0a;border-color:#ef4444;color:#fecaca}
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
      <a class="btn" href="/?workspace=1" title="以管理员身份进入 DSH 对话工作台">工作台</a>
      <span class="pill violet">${safeName}</span>
      <a class="btn" href="/logout?next=/ops/login">退出</a>
    </div>
  </header>

  <main class="wrap">
    <div id="alertStrip" class="alert-strip"></div>

    <!-- ==================== VIEW 1: HIGH-DENSITY OPS COCKPIT ==================== -->
    <section id="tab-cockpit" class="panel active">
      <!-- 6-column ultra-compact KPI strip -->
      <div class="kpi-strip" id="kpiStrip">
        <div class="kpi"><div class="kpi-top"><span>加载中...</span></div><div class="kpi-val">-</div><div class="kpi-sub">正在并行拉取集群指标</div></div>
      </div>

      <!-- 3-column live multi-node charts -->
      <div class="charts-row">
        <div class="card">
          <div class="card-hd">
            <span class="card-title">CPU 利用率 (%) &amp; Load 1m</span>
            <span class="card-meta mono" id="cpuChartMeta">-</span>
          </div>
          <div id="svgCpu"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">内存水位 (%) &amp; Node RSS</span>
            <span class="card-meta mono" id="memChartMeta">-</span>
          </div>
          <div id="svgMem"></div>
        </div>
        <div class="card">
          <div class="card-hd">
            <span class="card-title">EventLoop p99 (ms) &amp; 实时并发</span>
            <span class="card-meta mono" id="loopChartMeta">-</span>
          </div>
          <div id="svgLoop"></div>
        </div>
      </div>

      <!-- Row 3: 7/5 Split — Cluster Fleet Table + Connectivity & Sticky Routes -->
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
                  <th>CPU / Load</th><th>内存 / RSS</th><th>EL p99</th>
                  <th>负载 (U/WS/Ag/Sbx)</th><th>心跳</th><th>操作</th>
                </tr>
              </thead>
              <tbody id="nodesTbody"></tbody>
            </table>
          </div>
          <div class="vip-line" id="vipSlotNote"></div>
        </div>

        <div class="card">
          <div class="card-hd">
            <span class="card-title">连通性探针 &amp; 粘性路由表（userId → Worker）</span>
            <span class="card-meta mono" id="routeCountMeta">-</span>
          </div>
          <div class="probe-strip" id="probeStrip"></div>
          <div class="scroll">
            <table>
              <thead>
                <tr><th>用户</th><th>绑定 Worker</th><th>最近活跃</th><th>操作</th></tr>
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
            <span class="card-title">独立沙盒执行池（白名单 bwrap）&amp; 实时命令流</span>
            <span class="card-meta mono" id="sbxExecMeta">-</span>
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
let toastTimer = null;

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

async function api(path, opts = {}) {
  const res = await fetch('/api/ops/' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function renderSvgChart(points, seriesDefs, maxYOverride) {
  if (!points || points.length === 0) {
    return '<div class="card-meta" style="padding:46px 0;text-align:center">等待采样点入库（可点右上角「采样」）</div>';
  }
  const W = 520, H = 132, padL = 34, padR = 10, padT = 10, padB = 20;
  const cw = W - padL - padR, ch = H - padT - padB;
  let maxY = maxYOverride || 1;
  if (!maxYOverride) {
    for (const s of seriesDefs) {
      for (const p of points) maxY = Math.max(maxY, Number(s.get(p)) || 0);
    }
    maxY = Math.ceil(maxY * 1.18) || 10;
  }
  const xAt = (i) => padL + (points.length === 1 ? cw / 2 : (i / (points.length - 1)) * cw);
  const yAt = (v) => padT + ch - Math.min(1, Math.max(0, v / maxY)) * ch;

  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const val = (maxY * i) / 3;
    const y = yAt(val);
    grid += '<line x1="'+padL+'" y1="'+y.toFixed(1)+'" x2="'+(W-padR)+'" y2="'+y.toFixed(1)+'" stroke="#1b2945" stroke-width="1"/>';
    grid += '<text x="'+(padL-4)+'" y="'+(y+3)+'" fill="#7f93b5" font-size="9.5" text-anchor="end">'+(Math.round(val*10)/10)+'</text>';
  }
  const paths = seriesDefs.map((s, idx) => {
    const pts = points.map((p, i) => xAt(i).toFixed(1) + ',' + yAt(Number(s.get(p)) || 0).toFixed(1));
    const lineD = pts.map((pt, i) => (i === 0 ? 'M' : 'L') + pt).join(' ');
    const area = idx === 0 && points.length > 1
      ? '<path d="'+lineD+' L'+xAt(points.length-1).toFixed(1)+','+(padT+ch)+' L'+xAt(0).toFixed(1)+','+(padT+ch)+' Z" fill="'+s.color+'" fill-opacity="0.11"/>'
      : '';
    return area + '<path d="'+lineD+'" fill="none" stroke="'+s.color+'" stroke-width="1.8" stroke-linejoin="round"/>';
  }).join('');
  const firstT = fmtTime(points[0].sampledAt);
  const lastT = fmtTime(points[points.length - 1].sampledAt);
  const legend = seriesDefs.map((s) => '<span style="color:'+s.color+'">● '+esc(s.label)+'</span>').join('');
  return '<div class="chart-legend">'+legend+'</div><svg class="chart" viewBox="0 0 '+W+' '+H+'">'+grid+paths+
    '<text x="'+padL+'" y="'+(H-4)+'" fill="#7f93b5" font-size="9.5">'+esc(firstT)+'</text>'+
    '<text x="'+(W-padR)+'" y="'+(H-4)+'" fill="#7f93b5" font-size="9.5" text-anchor="end">'+esc(lastT)+'</text></svg>';
}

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

  // Top health dot & slim alert strip
  const dot = $('healthDot');
  const alertEl = $('alertStrip');
  if (cluster.alerts.length === 0) {
    dot.className = 'dot';
    alertEl.className = 'alert-strip';
    alertEl.innerHTML = '';
  } else {
    const hasCrit = cluster.alerts.some((a) => a.level === 'crit');
    dot.className = 'dot ' + (hasCrit ? 'crit' : 'warn');
    alertEl.className = 'alert-strip show ' + (hasCrit ? 'crit' : 'warn');
    alertEl.innerHTML = cluster.alerts.map((a) => '<span>['+esc(a.code)+'] '+esc(a.message)+'</span>').join(' · ');
  }

  // Row 1: 6-card dense KPI strip
  const s = cluster.summary;
  const t = inv.today;
  const pgProbe = conn.infrastructure.find((i) => /postgres/i.test(i.name));
  const rdProbe = conn.infrastructure.find((i) => /redis/i.test(i.name));
  const okNodes = conn.nodes.filter((n) => n.ok).length;
  const onlineList = cluster.nodes.filter((n) => n.healthy);
  const avgCpu = onlineList.length ? (onlineList.reduce((a, n) => a + (Number(n.cpuPct) || 0), 0) / onlineList.length).toFixed(1) : '0';
  const avgMem = onlineList.length ? (onlineList.reduce((a, n) => a + (Number(n.memPct) || 0), 0) / onlineList.length).toFixed(1) : '0';
  const maxP99 = onlineList.length ? Math.max(...onlineList.map((n) => Number(n.eventLoopP99Ms) || 0)).toFixed(1) : '0';

  $('kpiStrip').innerHTML = [
    {
      lbl: '在线机器', tag: 'GW '+s.gateways+' · W '+s.sharedWorkers+' · S '+s.sandboxNodes,
      val: s.onlineNodes + ' / ' + s.totalNodes,
      sub: 'Drain ' + s.drainingNodes + ' · Offline ' + s.offlineNodes + (auto ? (' · 弹性 ' + auto.regime) : ''),
    },
    {
      lbl: '并发与粘性路由', tag: s.stickyRoutes + ' 路由',
      val: s.totalActiveWs + ' WS',
      sub: '活跃 Agent ' + s.totalActiveAgents + ' · 绑定用户 ' + s.stickyRoutes,
    },
    {
      lbl: '独立沙盒池', tag: 'bwrap 白名单',
      val: s.runningSandboxes + ' 运行',
      sub: '在线沙盒节点 ' + s.sandboxNodes + ' · 近期记录 ' + sbx.executions.length,
    },
    {
      lbl: '核心连通性', tag: okNodes + '/' + conn.nodes.length + ' 节点 OK',
      val: (pgProbe && pgProbe.ok ? 'PG '+pgProbe.latencyMs+'ms' : 'PG ERR') + ' · ' + (rdProbe && rdProbe.ok ? 'R '+rdProbe.latencyMs+'ms' : 'R ERR'),
      sub: 'Control Plane ' + cluster.controlPlaneNodeId + ' 独立探测',
    },
    {
      lbl: '日库存总量', tag: '今日 +' + t.newUsers + 'U / +' + t.newSessions + 'S',
      val: t.totalUsers + ' 用户 · ' + t.totalSessions + ' 会话',
      sub: '总事件 ' + fmtCompactNum(t.totalEvents) + ' (+'+t.newEvents+') · 今日 ' + fmtCompactNum(t.dailyTokens) + ' tok',
    },
    {
      lbl: '集群水位与存储', tag: 'p99 ' + maxP99 + 'ms',
      val: 'CPU ' + avgCpu + '% · RAM ' + avgMem + '%',
      sub: 'PG ' + t.pgDbSizeMb + 'MB · 附件 ' + t.attachmentsMb + 'MB · 盘 ' + t.workspacesMb + 'MB',
    },
  ].map((k) =>
    '<div class="kpi">' +
      '<div class="kpi-top"><span>'+esc(k.lbl)+'</span><span class="mono">'+esc(k.tag)+'</span></div>' +
      '<div class="kpi-val">'+esc(k.val)+'</div>' +
      '<div class="kpi-sub">'+esc(k.sub)+'</div>' +
    '</div>'
  ).join('');

  // Row 2: 3 Live Charts + node filter options
  const sel = $('monNodeSelect');
  const prev = sel.value;
  sel.innerHTML = '<option value="">全部节点 ('+metrics.availableNodes.length+')</option>' +
    metrics.availableNodes.map((n) => '<option value="'+esc(n.nodeId)+'">'+esc(n.nodeId)+' ['+esc(n.nodeRole)+']</option>').join('');
  sel.value = prev;

  const latest = metrics.latest;
  $('cpuChartMeta').textContent = latest ? ('最新 ' + latest.hostCpuPct + '% · Load ' + latest.load1m + ' (' + metrics.history.length + '点)') : (metrics.history.length + '点');
  $('memChartMeta').textContent = latest ? ('最新 ' + latest.memPct + '% · RSS ' + latest.nodeRssMb + 'MB') : '-';
  $('loopChartMeta').textContent = latest ? ('p99 ' + latest.eventLoopP99Ms + 'ms · WS ' + latest.activeWs) : '-';

  $('svgCpu').innerHTML = renderSvgChart(metrics.history, [
    { label: 'CPU %', color: '#3b82f6', get: (p) => p.hostCpuPct },
    { label: 'Load×25', color: '#f59e0b', get: (p) => p.load1m * 25 },
  ], 100);
  $('svgMem').innerHTML = renderSvgChart(metrics.history, [
    { label: '内存 %', color: '#10b981', get: (p) => p.memPct },
    { label: 'RSS/10MB', color: '#a855f7', get: (p) => p.nodeRssMb / 10 },
  ], 100);
  $('svgLoop').innerHTML = renderSvgChart(metrics.history, [
    { label: 'EL p99 (ms)', color: '#ef4444', get: (p) => p.eventLoopP99Ms },
    { label: 'WS', color: '#38bdf8', get: (p) => p.activeWs },
    { label: 'Agent', color: '#c084fc', get: (p) => p.activeAgents },
  ]);

  // Row 3 Left: Compact Cluster Node Fleet
  $('clusterNodeMeta').textContent = 'CP: ' + cluster.controlPlaneNodeId + ' · Redis ' + s.redisLatencyMs + 'ms';
  $('nodesTbody').innerHTML = cluster.nodes.map((n) => {
    const canDrain = n.nodeRole === 'worker' || n.nodeRole === 'sandbox';
    const actBtn = canDrain
      ? (n.status === 'draining'
          ? '<button class="btn xs primary" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'resume\\')">恢复</button>'
          : '<button class="btn xs warn" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'drain\\')">Drain</button>')
      : '<span style="color:var(--dim)">-</span>';
    const cpuPct = Math.min(100, Math.max(0, Number(n.cpuPct) || 0));
    const memPct = Math.min(100, Math.max(0, Number(n.memPct) || 0));
    return '<tr>' +
      '<td class="mono"><strong>'+esc(n.nodeId)+'</strong> <span style="color:var(--dim)">'+esc(n.endpointUrl.replace(/^https?:\\/\\//,''))+'</span></td>' +
      '<td><span class="pill info">'+esc(n.nodeRole)+'</span></td>' +
      '<td>'+statusBadge(n.status, n.healthy)+'</td>' +
      '<td><div class="meter"><span class="mono">'+cpuPct+'%</span><div class="bar-bg"><div class="bar-fill '+barCls(cpuPct)+'" style="width:'+cpuPct+'%"></div></div></div></td>' +
      '<td><div class="meter"><span class="mono">'+memPct+'%</span><div class="bar-bg"><div class="bar-fill '+barCls(memPct)+'" style="width:'+memPct+'%"></div></div><span class="mono" style="color:var(--muted)">'+n.nodeRssMb+'M</span></div></td>' +
      '<td class="mono">'+n.eventLoopP99Ms+'ms</td>' +
      '<td class="mono">'+n.activeUsers+'/'+n.activeWs+'/'+n.activeAgents+'/'+n.activeSandboxes+'</td>' +
      '<td class="mono" style="color:var(--muted)">'+fmtTime(n.lastHeartbeat)+'</td>' +
      '<td>'+actBtn+'</td>' +
    '</tr>';
  }).join('');
  if (auto) {
    const regCls = auto.regime === 'contention' ? 'crit' : (auto.regime === 'balanced' ? 'ok' : 'warn');
    const lastAct = auto.recentActions && auto.recentActions[0] ? (auto.recentActions[0].action + ': ' + auto.recentActions[0].detail.slice(0, 60)) : '平稳运行';
    $('vipSlotNote').innerHTML =
      '<span class="row">' +
        '<strong>双向弹性协调器</strong>' +
        '<span class="pill '+regCls+'">'+esc(auto.regime)+'</span>' +
        '<span class="mono">Worker '+auto.config.minWorkers+'~'+auto.config.maxWorkers+' (弹性+'+auto.autoscaledWorkers.length+') · Sandbox '+auto.config.sandboxMinSlots+'~'+auto.config.sandboxMaxSlots+'槽</span>' +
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

  // Row 3 Right: Inline Probes + Sticky Routes
  const probeChips = [
    ...conn.infrastructure.map((x) =>
      '<span class="probe-chip '+(x.ok?'ok':'fail')+'"><strong>'+esc(x.name)+'</strong> '+(x.ok?'<span style="color:#34d399">✓ '+x.latencyMs+'ms</span>':'<span style="color:#fb7185">✗ FAIL</span>')+'</span>'
    ),
    ...conn.nodes.map((n) =>
      '<span class="probe-chip '+(n.ok?'ok':'fail')+' mono">'+esc(n.nodeId)+' '+(n.ok?'<span style="color:#34d399">'+n.latencyMs+'ms</span>':'<span style="color:#fb7185">ERR</span>')+'</span>'
    ),
  ];
  $('probeStrip').innerHTML = probeChips.join('');
  $('routeCountMeta').textContent = '粘性路由 ' + conn.stickyRoutes.length + ' 条';
  $('routesTbody').innerHTML = conn.stickyRoutes.length === 0
    ? '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:14px">暂无活跃粘性路由</td></tr>'
    : conn.stickyRoutes.map((r) => '<tr>' +
        '<td><strong>'+esc(r.username||r.userId)+'</strong></td>' +
        '<td><span class="pill ok">'+esc(r.nodeId)+'</span></td>' +
        '<td class="mono" style="color:var(--muted)">'+fmtTime(r.lastSeenAt)+'</td>' +
        '<td class="row"><button class="btn xs warn" onclick="routeAction(\\''+esc(r.userId)+'\\',\\'reroute\\')">切机</button><button class="btn xs danger" onclick="routeAction(\\''+esc(r.userId)+'\\',\\'kick\\')">踢人</button></td>' +
      '</tr>').join('');

  // Row 4 Left: Sandbox Pool Nodes Strip + Live Executions
  $('sbxNodeStrip').innerHTML = sbx.nodes.length === 0
    ? '<span class="pill crit">无在线 Sandbox 节点</span>'
    : sbx.nodes.map((n) => {
        const lim = (n.metadata && n.metadata.limits && n.metadata.limits.maxConcurrentGlobal) || (n.metadata && n.metadata.maxConcurrentGlobal) || '-';
        const w95 = (n.metadata && n.metadata.queueWaitP95Ms != null) ? (' · W95 ' + n.metadata.queueWaitP95Ms + 'ms') : '';
        return '<span class="probe-chip '+(n.healthy?'ok':'fail')+'">' +
          '<strong class="mono">'+esc(n.nodeId)+'</strong> ' +
          statusBadge(n.status, n.healthy) + ' ' +
          (n.metadata && n.metadata.bwrapAvailable ? '<span style="color:#34d399">bwrap✓</span>' : '<span style="color:#fbbf24">bwrap?</span>') +
          ' <span class="mono">Run '+n.activeSandboxes+'/'+esc(lim)+' · Q '+n.sandboxQueued+esc(w95)+'</span>' +
        '</span>';
      }).join('');
  $('sbxExecMeta').textContent = '活跃/近期 ' + sbx.executions.length + ' 条';
  $('sbxExecsTbody').innerHTML = sbx.executions.length === 0
    ? '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:14px">当前无活跃或近期沙盒命令</td></tr>'
    : sbx.executions.map((e) => '<tr>' +
        '<td class="mono">'+esc(e.execId.slice(0,12))+'</td>' +
        '<td class="mono">'+esc(e.sandboxNodeId)+'</td>' +
        '<td>'+esc(e.username || e.userId)+'</td>' +
        '<td class="mono" style="max-width:170px;overflow:hidden;text-overflow:ellipsis" title="'+esc(e.command)+'">'+esc(e.command)+'</td>' +
        '<td>'+(e.status==='running'?'<span class="pill ok">RUN</span>':e.status==='killed'?'<span class="pill crit">KILL</span>':e.status==='failed'?'<span class="pill warn">FAIL</span>':'<span class="pill">'+esc(e.status.toUpperCase())+'</span>')+'</td>' +
        '<td class="mono">'+(e.durationMs!=null?(e.durationMs+'ms'):'-')+'</td>' +
        '<td>'+(e.status==='running'?'<button class="btn xs danger" onclick="killSandbox(\\''+esc(e.execId)+'\\',\\''+esc(e.sandboxNodeId)+'\\')">SIGKILL</button>':'<span style="color:var(--dim)">exit '+esc(e.exitCode??'-')+'</span>')+'</td>' +
      '</tr>').join('');

  // Row 4 Right: 14-day Inventory + PG Table Breakdown
  $('invAttMeta').textContent = '附件: ' + inv.attachments.driver + ' (' + inv.attachments.totalCount + ' 项) · PG ' + t.pgDbSizeMb + 'MB';
  $('invTbody').innerHTML = inv.history.slice().reverse().map((r) => '<tr>' +
    '<td class="mono">'+esc(r.day.slice(5))+'</td>' +
    '<td class="mono">'+r.totalUsers+'<span style="color:#34d399">(+'+r.newUsers+')</span></td>' +
    '<td class="mono">'+r.totalSessions+'<span style="color:#60a5fa">(+'+r.newSessions+')</span></td>' +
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
