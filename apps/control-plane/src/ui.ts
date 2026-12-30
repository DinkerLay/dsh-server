import type { UserRecord } from '@dsh-server/storage-pg'

export function renderOpsLoginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>登录 · DSH Cluster Control Plane</title>
<style>
  :root{--bg:#0b1020;--card:#11182d;--border:#233052;--text:#e6edf7;--muted:#94a3b8;--accent:#3b82f6;--danger:#ef4444;}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at top,#172554,#0b1020 55%);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;padding:20px}
  .card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.45)}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;background:rgba(59,130,246,.15);color:#93c5fd;border:1px solid rgba(59,130,246,.35)}
  h1{margin:14px 0 6px;font-size:20px}
  p{margin:0 0 20px;font-size:13px;color:var(--muted);line-height:1.5}
  label{display:block;font-size:12px;color:var(--muted);margin-bottom:6px}
  input{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:#0b1224;color:var(--text);font-size:14px;margin-bottom:14px}
  button{width:100%;padding:11px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  button:hover{filter:brightness(1.1)}
  .err{color:#fca5a5;font-size:13px;margin-top:10px;min-height:18px}
</style>
</head>
<body>
  <div class="card">
    <span class="badge">DSH-Independent Control Plane</span>
    <h1>集群运维与监控控制台</h1>
    <p>完全独立于 DSH Worker 运行。即使业务节点全部离线，仍可在此排查节点、连接、沙盒与数据库状态。</p>
    <form id="f">
      <label for="u">管理员账号</label>
      <input id="u" name="username" autocomplete="username" value="admin" required />
      <label for="p">密码</label>
      <input id="p" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">进入控制平面</button>
      <div class="err" id="err"></div>
    </form>
  </div>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('err');
      errEl.textContent = '';
      const res = await fetch('/api/ops/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('u').value.trim(),
          password: document.getElementById('p').value
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { errEl.textContent = data.error || '登录失败'; return; }
      location.href = '/ops';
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
<title>DSH Cluster Control Plane · 独立集群管理与监控</title>
<style>
  :root{
    --bg:#090e1a;--surface:#101729;--surface2:#162038;--border:#233152;
    --text:#e6edf7;--muted:#94a3b8;--accent:#3b82f6;--ok:#10b981;--warn:#f59e0b;--crit:#ef4444;--violet:#8b5cf6;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;font-size:14px}
  a{color:#93c5fd;text-decoration:none}
  .topbar{position:sticky;top:0;z-index:20;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:12px 22px;background:rgba(16,23,41,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--border)}
  .brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px}
  .pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--border);background:var(--surface2);color:var(--muted)}
  .pill.ok{color:#6ee7b7;border-color:rgba(16,185,129,.4);background:rgba(16,185,129,.12)}
  .pill.warn{color:#fcd34d;border-color:rgba(245,158,11,.4);background:rgba(245,158,11,.12)}
  .pill.crit{color:#fca5a5;border-color:rgba(239,68,68,.4);background:rgba(239,68,68,.12)}
  .pill.info{color:#93c5fd;border-color:rgba(59,130,246,.4);background:rgba(59,130,246,.12)}
  .tabs{display:flex;flex-wrap:wrap;gap:6px;padding:12px 22px;border-bottom:1px solid var(--border);background:var(--surface)}
  .tab{padding:8px 14px;border-radius:10px;border:1px solid transparent;background:transparent;color:var(--muted);font-size:13px;font-weight:600;cursor:pointer}
  .tab:hover{color:var(--text);background:var(--surface2)}
  .tab.active{color:#fff;background:var(--accent);border-color:var(--accent)}
  .wrap{max-width:1360px;margin:0 auto;padding:20px 22px 48px}
  .panel{display:none}
  .panel.active{display:block}
  .grid{display:grid;gap:14px}
  .g4{grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}
  .g3{grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
  .g2{grid-template-columns:repeat(auto-fit,minmax(460px,1fr))}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:16px}
  .card h3{margin:0 0 10px;font-size:14px;color:var(--text);display:flex;align-items:center;justify-content:space-between;gap:8px}
  .kpi-val{font-size:26px;font-weight:700;letter-spacing:-0.02em;margin:4px 0}
  .kpi-sub{font-size:12px;color:var(--muted)}
  .bar-bg{height:6px;background:var(--surface2);border-radius:999px;overflow:hidden;margin-top:8px}
  .bar-fill{height:100%;border-radius:999px;background:var(--accent)}
  .alert-box{padding:11px 14px;border-radius:12px;margin-bottom:14px;font-size:13px;display:flex;flex-direction:column;gap:6px}
  .alert-ok{background:rgba(16,185,129,.1);border:1px solid rgba(16,185,129,.35);color:#6ee7b7}
  .alert-warn{background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.35);color:#fcd34d}
  .alert-crit{background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.4);color:#fca5a5}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--border);vertical-align:middle}
  th{color:var(--muted);font-weight:600;white-space:nowrap}
  tr:hover td{background:rgba(255,255,255,.02)}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  .btn{padding:6px 11px;border-radius:8px;border:1px solid var(--border);background:var(--surface2);color:var(--text);font-size:12px;font-weight:600;cursor:pointer}
  .btn:hover{border-color:var(--accent)}
  .btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
  .btn.danger{background:rgba(239,68,68,.15);border-color:rgba(239,68,68,.45);color:#fca5a5}
  .btn.warn{background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.45);color:#fcd34d}
  .toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}
  .row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
  select,input{padding:7px 10px;border-radius:8px;border:1px solid var(--border);background:#0a1020;color:var(--text);font-size:12.5px}
  svg.chart{width:100%;height:190px;display:block}
  .vip-slot{border:1px dashed rgba(139,92,246,.55);background:rgba(139,92,246,.07);border-radius:12px;padding:12px 14px;margin-top:14px;font-size:12.5px;color:#ddd6fe}
  .scroll{overflow-x:auto}
</style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span>DSH Cluster Control Plane</span>
      <span class="pill info">v2 分布式控制平面 · 独立于 DSH 进程</span>
      <span id="cpStatusBadge" class="pill ok">Online</span>
    </div>
    <div class="row">
      <label class="row" style="font-size:12px;color:var(--muted)"><input type="checkbox" id="autoRefresh" checked /> 10s 自动刷新</label>
      <button class="btn" id="btnRefreshAll">立即刷新</button>
      <a class="btn" href="/">打开工作台</a>
      <span class="pill">${safeName} (Admin)</span>
      <a class="btn" href="/logout">退出</a>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="cluster">1. 机器集群与拓扑</button>
    <button class="tab" data-tab="monitor">2. 多节点系统监控</button>
    <button class="tab" data-tab="inventory">3. 日库存与数据增长</button>
    <button class="tab" data-tab="connectivity">4. 连接性与粘性路由</button>
    <button class="tab" data-tab="sandboxes">5. 沙盒池与运行状态</button>
    <button class="tab" data-tab="users">6. 用户·密钥·审计</button>
  </nav>

  <main class="wrap">
    <!-- TAB 1: CLUSTER & MACHINES -->
    <section id="tab-cluster" class="panel active">
      <div id="clusterAlerts"></div>
      <div class="grid g4" id="clusterKpis" style="margin-bottom:14px"></div>
      <div class="card">
        <h3><span>集群节点清单（Gateway / Worker 池 / Sandbox 池 / Control Plane）</span><span class="kpi-sub" id="clusterNodeMeta"></span></h3>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>节点 ID</th><th>角色</th><th>分层 / 模式</th><th>状态</th>
                <th>CPU / 负载</th><th>内存 / Node RSS</th><th>EventLoop p99</th>
                <th>活跃负载</th><th>最后心跳</th><th>操作</th>
              </tr>
            </thead>
            <tbody id="nodesTbody"></tbody>
          </table>
        </div>
        <div class="vip-slot" id="vipSlotNote"></div>
      </div>
    </section>

    <!-- TAB 2: MULTI-NODE MONITOR -->
    <section id="tab-monitor" class="panel">
      <div class="toolbar">
        <div class="row">
          <select id="monNodeSelect"><option value="">全集群所有节点</option></select>
          <button class="btn primary" data-range="1h">1 小时</button>
          <button class="btn" data-range="6h">6 小时</button>
          <button class="btn" data-range="24h">24 小时</button>
          <button class="btn" data-range="7d">7 天</button>
        </div>
        <div class="row">
          <button class="btn" id="btnSampleNow">立即采样入库</button>
          <span class="kpi-sub" id="monMeta"></span>
        </div>
      </div>
      <div class="grid g3">
        <div class="card"><h3><span>CPU 利用率 (%) &amp; Load 1m</span><span class="kpi-sub" id="cpuChartMeta"></span></h3><div id="svgCpu"></div></div>
        <div class="card"><h3><span>整机内存 (%) &amp; 进程 RSS (MB)</span><span class="kpi-sub" id="memChartMeta"></span></h3><div id="svgMem"></div></div>
        <div class="card"><h3><span>Event Loop p99 (ms) &amp; 活跃并发</span><span class="kpi-sub" id="loopChartMeta"></span></h3><div id="svgLoop"></div></div>
      </div>
    </section>

    <!-- TAB 3: DAILY INVENTORY -->
    <section id="tab-inventory" class="panel">
      <div class="grid g4" id="invKpis" style="margin-bottom:14px"></div>
      <div class="grid g2">
        <div class="card">
          <h3><span>近 14 天日库存与增量明细</span><span class="kpi-sub" id="invAttMeta"></span></h3>
          <div class="scroll">
            <table>
              <thead><tr><th>日期</th><th>总用户(+日增)</th><th>总会话(+日增)</th><th>总事件(+日增)</th><th>日 Token / 请求</th><th>PG / 附件 / 工作区</th></tr></thead>
              <tbody id="invTbody"></tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <h3><span>PostgreSQL 各表体积与行数分布</span><span class="kpi-sub">权威持久层</span></h3>
          <div class="scroll">
            <table>
              <thead><tr><th>数据表</th><th>估算行数</th><th>占用空间 (MB)</th></tr></thead>
              <tbody id="pgTablesTbody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <!-- TAB 4: CONNECTIVITY & STICKY ROUTES -->
    <section id="tab-connectivity" class="panel">
      <div class="grid g2" style="margin-bottom:14px">
        <div class="card">
          <h3><span>核心基础设施连通性探针（PG / Redis）</span></h3>
          <div class="scroll"><table><thead><tr><th>组件</th><th>状态</th><th>探测延迟</th><th>详情</th></tr></thead><tbody id="infraProbeTbody"></tbody></table></div>
        </div>
        <div class="card">
          <h3><span>集群内部节点 HTTP 健康连通性</span></h3>
          <div class="scroll"><table><thead><tr><th>节点</th><th>角色</th><th>内部地址</th><th>状态 / RTT</th></tr></thead><tbody id="nodeProbeTbody"></tbody></table></div>
        </div>
      </div>
      <div class="card">
        <h3><span>用户粘性路由表（Redis: userId → Worker Node）</span><span class="kpi-sub" id="routeCountMeta"></span></h3>
        <div class="scroll">
          <table>
            <thead><tr><th>用户名</th><th>User ID</th><th>绑定 Worker 节点</th><th>节点地址</th><th>绑定时间</th><th>最近活跃</th><th>操作</th></tr></thead>
            <tbody id="routesTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB 5: SANDBOX POOL -->
    <section id="tab-sandboxes" class="panel">
      <div class="card" style="margin-bottom:14px">
        <h3><span>独立沙盒执行节点池（Sandbox Pool · 白名单 bwrap）</span><span class="kpi-sub">横向增加 sandbox-N 容器即自动扩容</span></h3>
        <div class="scroll">
          <table>
            <thead><tr><th>沙盒节点 ID</th><th>状态</th><th>白名单 bwrap</th><th>运行中 / 排队</th><th>CPU / 内存</th><th>操作</th></tr></thead>
            <tbody id="sbxNodesTbody"></tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <h3><span>沙盒实例运行状态与实时控制</span><span class="kpi-sub" id="sbxExecMeta"></span></h3>
        <div class="scroll">
          <table>
            <thead><tr><th>Exec ID</th><th>沙盒节点</th><th>归属用户</th><th>模式</th><th>命令</th><th>PID</th><th>状态</th><th>耗时</th><th>操作</th></tr></thead>
            <tbody id="sbxExecsTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB 6: USERS, KEYS & AUDIT -->
    <section id="tab-users" class="panel">
      <div class="grid g2" style="margin-bottom:14px">
        <div class="card">
          <h3><span>创建新用户</span></h3>
          <form id="createUserForm" class="row">
            <input id="nuName" placeholder="用户名" required />
            <input id="nuDisp" placeholder="显示名称" />
            <input id="nuPass" type="password" placeholder="初始密码(≥6位)" required />
            <select id="nuRole"><option value="user">普通用户</option><option value="admin">管理员</option></select>
            <button class="btn primary" type="submit">创建</button>
          </form>
          <div class="scroll" style="margin-top:12px">
            <table><thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>并发/日额</th><th>操作</th></tr></thead><tbody id="usersTbody"></tbody></table>
          </div>
        </div>
        <div class="card">
          <h3><span>平台共享模型密钥（支持 allowedModels 白名单）</span></h3>
          <form id="addKeyForm" class="row">
            <select id="pkProv"><option value="deepseek">deepseek</option><option value="openai">openai</option><option value="anthropic">anthropic</option><option value="gemini">gemini</option><option value="openai-compatible">openai-compatible</option></select>
            <input id="pkLabel" placeholder="标签" required />
            <input id="pkKey" type="password" placeholder="API Key" required />
            <input id="pkModels" placeholder="允许模型(逗号分隔,留空不限)" />
            <button class="btn primary" type="submit">添加</button>
          </form>
          <div class="scroll" style="margin-top:12px">
            <table><thead><tr><th>Provider</th><th>标签</th><th>掩码</th><th>白名单</th><th>操作</th></tr></thead><tbody id="pkTbody"></tbody></table>
          </div>
        </div>
      </div>
      <div class="card">
        <h3><span>最近集群与平台审计日志</span></h3>
        <div class="scroll">
          <table><thead><tr><th>时间</th><th>动作</th><th>目标</th><th>详情</th></tr></thead><tbody id="auditTbody"></tbody></table>
        </div>
      </div>
    </section>
  </main>

<script>
const $ = (id) => document.getElementById(id);
let activeTab = 'cluster';
let monRange = '1h';
let monNodeId = '';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString('zh-CN', { hour12: false });
}
function statusBadge(st, healthy) {
  if (!healthy || st === 'offline') return '<span class="pill crit">OFFLINE</span>';
  if (st === 'draining') return '<span class="pill warn">DRAINING</span>';
  return '<span class="pill ok">ONLINE</span>';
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
    return '<div class="kpi-sub" style="padding:40px 0;text-align:center">等待采样点入库...</div>';
  }
  const W = 540, H = 180, padL = 38, padR = 12, padT = 14, padB = 24;
  const cw = W - padL - padR, ch = H - padT - padB;
  let maxY = maxYOverride || 1;
  if (!maxYOverride) {
    for (const s of seriesDefs) {
      for (const p of points) maxY = Math.max(maxY, Number(s.get(p)) || 0);
    }
    maxY = Math.ceil(maxY * 1.15) || 10;
  }
  const xAt = (i) => padL + (points.length === 1 ? cw / 2 : (i / (points.length - 1)) * cw);
  const yAt = (v) => padT + ch - Math.min(1, Math.max(0, v / maxY)) * ch;

  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const val = (maxY * i) / 4;
    const y = yAt(val);
    grid += '<line x1="'+padL+'" y1="'+y+'" x2="'+(W-padR)+'" y2="'+y+'" stroke="#1e2a45" stroke-width="1"/>';
    grid += '<text x="'+(padL-5)+'" y="'+(y+4)+'" fill="#94a3b8" font-size="10" text-anchor="end">'+(Math.round(val*10)/10)+'</text>';
  }
  const paths = seriesDefs.map((s) => {
    const d = points.map((p, i) => (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ',' + yAt(Number(s.get(p)) || 0).toFixed(1)).join(' ');
    return '<path d="'+d+'" fill="none" stroke="'+s.color+'" stroke-width="2" stroke-linejoin="round"/>';
  }).join('');
  const firstT = fmtTime(points[0].sampledAt);
  const lastT = fmtTime(points[points.length - 1].sampledAt);
  const legend = seriesDefs.map((s) => '<span style="color:'+s.color+';margin-right:10px;font-size:11px">● '+esc(s.label)+'</span>').join('');
  return '<div>'+legend+'</div><svg class="chart" viewBox="0 0 '+W+' '+H+'">'+grid+paths+
    '<text x="'+padL+'" y="'+(H-6)+'" fill="#94a3b8" font-size="10">'+esc(firstT)+'</text>'+
    '<text x="'+(W-padR)+'" y="'+(H-6)+'" fill="#94a3b8" font-size="10" text-anchor="end">'+esc(lastT)+'</text></svg>';
}

async function loadCluster() {
  const data = await api('cluster');
  const s = data.summary;
  $('clusterNodeMeta').textContent = 'Control Plane: ' + data.controlPlaneNodeId + ' · Redis ' + s.redisLatencyMs + 'ms';
  if (data.alerts.length === 0) {
    $('clusterAlerts').innerHTML = '<div class="alert-box alert-ok">✓ 全集群健康：所有核心角色在线，节点水位与心跳均正常。</div>';
  } else {
    const hasCrit = data.alerts.some((a) => a.level === 'crit');
    $('clusterAlerts').innerHTML = '<div class="alert-box '+(hasCrit?'alert-crit':'alert-warn')+'">' +
      data.alerts.map((a) => '<div>['+esc(a.code)+'] '+esc(a.message)+'</div>').join('') + '</div>';
  }
  $('clusterKpis').innerHTML = [
    { t: '在线机器 / 总节点', v: s.onlineNodes + ' / ' + s.totalNodes, sub: 'Gateway '+s.gateways+' · Worker '+s.sharedWorkers+' · Sandbox '+s.sandboxNodes+' · Drain '+s.drainingNodes },
    { t: '共享 Worker 并发负载', v: s.totalActiveWs + ' WS', sub: '活跃 Agent: ' + s.totalActiveAgents + ' · 粘性路由用户: ' + s.stickyRoutes },
    { t: '独立沙盒池运行态', v: s.runningSandboxes + ' 运行中', sub: '在线沙盒容器: ' + s.sandboxNodes + ' (白名单 bwrap 强隔离)' },
    { t: 'Redis 路由与控制总线', v: s.redisOk ? (s.redisLatencyMs + ' ms') : 'DOWN', sub: '粘性路由表 + 跨节点 Drain / Kill 广播' },
  ].map((k) => '<div class="card"><div class="kpi-sub">'+k.t+'</div><div class="kpi-val">'+esc(k.v)+'</div><div class="kpi-sub">'+esc(k.sub)+'</div></div>').join('');

  $('nodesTbody').innerHTML = data.nodes.map((n) => {
    const canDrain = n.nodeRole === 'worker' || n.nodeRole === 'sandbox';
    const actBtn = canDrain
      ? (n.status === 'draining'
          ? '<button class="btn primary" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'resume\\')">恢复上线</button>'
          : '<button class="btn warn" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'drain\\')">Drain 排空</button>')
      : '<span class="kpi-sub">-</span>';
    return '<tr>' +
      '<td class="mono"><strong>'+esc(n.nodeId)+'</strong><div class="kpi-sub">'+esc(n.endpointUrl)+'</div></td>' +
      '<td><span class="pill info">'+esc(n.nodeRole)+'</span></td>' +
      '<td>'+esc(n.tier)+' / '+esc(n.tenancyMode)+'</td>' +
      '<td>'+statusBadge(n.status, n.healthy)+'</td>' +
      '<td>'+n.cpuPct+'% <span class="kpi-sub">(Load '+n.load1m+')</span></td>' +
      '<td>'+n.memPct+'% <span class="kpi-sub">(RSS '+n.nodeRssMb+'MB)</span></td>' +
      '<td>'+n.eventLoopP99Ms+' ms</td>' +
      '<td>Users '+n.activeUsers+' · WS '+n.activeWs+' · Agents '+n.activeAgents+' · Sbx '+n.activeSandboxes+'</td>' +
      '<td class="mono">'+fmtTime(n.lastHeartbeat)+'</td>' +
      '<td>'+actBtn+'</td>' +
    '</tr>';
  }).join('');

  $('vipSlotNote').innerHTML = '<strong>VIP 独享容器池槽位（Layer 2B · 预留扩展）</strong>：' + esc(data.vipPoolSlot.reservedCapacity) + '。当前共享池已全面就绪，后续接入 K8s/Docker 编排器即可按套餐自动拉起 VIP 节点。';
}

window.nodeAction = async (nodeId, action) => {
  await api('nodes/' + encodeURIComponent(nodeId) + '/' + action, { method: 'POST' });
  await loadCluster();
};

async function loadMonitor() {
  const qs = 'range=' + encodeURIComponent(monRange) + (monNodeId ? '&nodeId=' + encodeURIComponent(monNodeId) : '');
  const data = await api('metrics?' + qs);
  const sel = $('monNodeSelect');
  const prev = sel.value;
  sel.innerHTML = '<option value="">全集群所有节点 ('+data.availableNodes.length+')</option>' +
    data.availableNodes.map((n) => '<option value="'+esc(n.nodeId)+'">'+esc(n.nodeId)+' ['+esc(n.nodeRole)+' · '+esc(n.status)+']</option>').join('');
  sel.value = prev;
  $('monMeta').textContent = '采样点数: ' + data.history.length + ' · 7 天 PostgreSQL 时序留存';
  $('svgCpu').innerHTML = renderSvgChart(data.history, [
    { label: 'CPU %', color: '#3b82f6', get: (p) => p.hostCpuPct },
    { label: 'Load 1m × 25', color: '#f59e0b', get: (p) => p.load1m * 25 },
  ], 100);
  $('svgMem').innerHTML = renderSvgChart(data.history, [
    { label: '整机内存 %', color: '#10b981', get: (p) => p.memPct },
    { label: '进程 RSS / 10MB', color: '#8b5cf6', get: (p) => p.nodeRssMb / 10 },
  ], 100);
  $('svgLoop').innerHTML = renderSvgChart(data.history, [
    { label: 'EventLoop p99 (ms)', color: '#ef4444', get: (p) => p.eventLoopP99Ms },
    { label: '活跃 WS', color: '#38bdf8', get: (p) => p.activeWs },
    { label: '活跃 Agent', color: '#a855f7', get: (p) => p.activeAgents },
  ]);
}

async function loadInventory() {
  const data = await api('inventory?days=14');
  const t = data.today;
  $('invKpis').innerHTML = [
    { k: '总用户（今日新增）', v: t.totalUsers + ' (+' + t.newUsers + ')', s: 'PostgreSQL users 表' },
    { k: '总会话 / 消息事件', v: t.totalSessions + ' / ' + t.totalEvents, s: '今日 +' + t.newSessions + ' 会话 · +' + t.newEvents + ' 事件' },
    { k: '今日 Token / LLM 请求', v: Number(t.dailyTokens).toLocaleString(), s: '今日请求数: ' + t.dailyRequests },
    { k: '存储日库存总量', v: t.pgDbSizeMb + ' MB PG', s: '附件 ' + t.attachmentsMb + ' MB · 工作区 ' + t.workspacesMb + ' MB' },
  ].map((x) => '<div class="card"><div class="kpi-sub">'+x.k+'</div><div class="kpi-val">'+esc(x.v)+'</div><div class="kpi-sub">'+esc(x.s)+'</div></div>').join('');
  $('invAttMeta').textContent = '附件驱动: ' + data.attachments.driver + ' (' + data.attachments.totalCount + ' 对象 · S3 槽位就绪)';
  $('invTbody').innerHTML = data.history.slice().reverse().map((r) => '<tr>' +
    '<td class="mono">'+esc(r.day)+'</td>' +
    '<td>'+r.totalUsers+' <span class="kpi-sub">(+'+r.newUsers+')</span></td>' +
    '<td>'+r.totalSessions+' <span class="kpi-sub">(+'+r.newSessions+')</span></td>' +
    '<td>'+r.totalEvents+' <span class="kpi-sub">(+'+r.newEvents+')</span></td>' +
    '<td>'+Number(r.dailyTokens).toLocaleString()+' / '+r.dailyRequests+'</td>' +
    '<td class="mono">'+r.pgDbSizeMb+'M / '+r.attachmentsMb+'M / '+r.workspacesMb+'M</td>' +
  '</tr>').join('');
  $('pgTablesTbody').innerHTML = data.tableBreakdown.map((tb) => '<tr><td class="mono">'+esc(tb.table)+'</td><td>'+tb.rows+'</td><td class="mono">'+tb.sizeMb+' MB</td></tr>').join('');
}

async function loadConnectivity() {
  const data = await api('connectivity');
  $('infraProbeTbody').innerHTML = data.infrastructure.map((x) => '<tr><td><strong>'+esc(x.name)+'</strong></td><td>'+(x.ok?'<span class="pill ok">OK</span>':'<span class="pill crit">FAIL</span>')+'</td><td class="mono">'+x.latencyMs+' ms</td><td class="kpi-sub">'+esc(x.error||'正常连通')+'</td></tr>').join('');
  $('nodeProbeTbody').innerHTML = data.nodes.map((n) => '<tr><td class="mono">'+esc(n.nodeId)+'</td><td><span class="pill info">'+esc(n.nodeRole)+'</span></td><td class="mono">'+esc(n.endpointUrl)+'</td><td>'+(n.ok?'<span class="pill ok">HTTP '+n.status+' · '+n.latencyMs+'ms</span>':'<span class="pill crit">FAIL · '+esc(n.error||'')+'</span>')+'</td></tr>').join('');
  $('routeCountMeta').textContent = '当前粘性路由总数: ' + data.stickyRoutes.length;
  $('routesTbody').innerHTML = data.stickyRoutes.length === 0
    ? '<tr><td colspan="7" class="kpi-sub" style="text-align:center">暂无活跃粘性路由（用户接入工作台后自动绑定最闲 Worker）</td></tr>'
    : data.stickyRoutes.map((r) => '<tr>' +
        '<td><strong>'+esc(r.username||'-')+'</strong></td>' +
        '<td class="mono">'+esc(r.userId)+'</td>' +
        '<td><span class="pill ok">'+esc(r.nodeId)+'</span></td>' +
        '<td class="mono">'+esc(r.endpointUrl)+'</td>' +
        '<td class="mono">'+fmtTime(r.boundAt)+'</td>' +
        '<td class="mono">'+fmtTime(r.lastSeenAt)+'</td>' +
        '<td class="row"><button class="btn warn" onclick="routeAction(\\''+esc(r.userId)+'\\',\\'reroute\\')">强制切机</button><button class="btn danger" onclick="routeAction(\\''+esc(r.userId)+'\\',\\'kick\\')">踢下线</button></td>' +
      '</tr>').join('');
}

window.routeAction = async (uid, action) => {
  await api('routes/' + encodeURIComponent(uid) + '/' + action, { method: 'POST' });
  await loadConnectivity();
};

async function loadSandboxes() {
  const data = await api('sandboxes');
  $('sbxNodesTbody').innerHTML = data.nodes.length === 0
    ? '<tr><td colspan="6" class="kpi-sub" style="text-align:center">未检测到在线 Sandbox Runner 节点</td></tr>'
    : data.nodes.map((n) => '<tr>' +
        '<td class="mono"><strong>'+esc(n.nodeId)+'</strong><div class="kpi-sub">'+esc(n.endpointUrl)+'</div></td>' +
        '<td>'+statusBadge(n.status, n.healthy)+'</td>' +
        '<td>'+(n.metadata && n.metadata.bwrapAvailable ? '<span class="pill ok">Allowlist bwrap OK</span>' : '<span class="pill warn">Check bwrap</span>')+'</td>' +
        '<td>'+n.activeSandboxes+' 运行中 / '+n.sandboxQueued+' 排队</td>' +
        '<td>CPU '+n.cpuPct+'% · RAM '+n.memPct+'%</td>' +
        '<td>'+(n.status==='draining'?'<button class="btn primary" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'resume\\')">恢复</button>':'<button class="btn warn" onclick="nodeAction(\\''+esc(n.nodeId)+'\\',\\'drain\\')">Drain</button>')+'</td>' +
      '</tr>').join('');
  $('sbxExecMeta').textContent = '近期/活跃执行记录: ' + data.executions.length;
  $('sbxExecsTbody').innerHTML = data.executions.length === 0
    ? '<tr><td colspan="9" class="kpi-sub" style="text-align:center">当前暂无活跃或近期沙盒执行记录</td></tr>'
    : data.executions.map((e) => '<tr>' +
        '<td class="mono">'+esc(e.execId)+'</td>' +
        '<td class="mono">'+esc(e.sandboxNodeId)+'</td>' +
        '<td>'+esc(e.username || e.userId)+'</td>' +
        '<td><span class="pill info">'+esc(e.mode)+'</span></td>' +
        '<td class="mono" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+esc(e.command)+'">'+esc(e.command)+'</td>' +
        '<td class="mono">'+esc(e.pid ?? '-')+'</td>' +
        '<td>'+(e.status==='running'?'<span class="pill ok">RUNNING</span>':e.status==='killed'?'<span class="pill crit">KILLED</span>':e.status==='failed'?'<span class="pill warn">FAILED</span>':'<span class="pill">'+esc(e.status.toUpperCase())+'</span>')+'</td>' +
        '<td class="mono">'+(e.durationMs!=null?(e.durationMs+'ms'):'-')+'</td>' +
        '<td>'+(e.status==='running'?'<button class="btn danger" onclick="killSandbox(\\''+esc(e.execId)+'\\',\\''+esc(e.sandboxNodeId)+'\\')">强杀 SIGKILL</button>':'<span class="kpi-sub">exit '+esc(e.exitCode??'-')+'</span>')+'</td>' +
      '</tr>').join('');
}

window.killSandbox = async (execId, sandboxNodeId) => {
  await api('sandboxes/' + encodeURIComponent(execId) + '/kill', {
    method: 'POST',
    body: JSON.stringify({ sandboxNodeId }),
  });
  await loadSandboxes();
};

async function loadUsersTab() {
  const [uRes, kRes, aRes] = await Promise.all([api('users'), api('platform-keys'), api('audit?limit=30')]);
  $('usersTbody').innerHTML = uRes.users.map((u) => '<tr>' +
    '<td><strong>'+esc(u.username)+'</strong><div class="kpi-sub">'+esc(u.displayName)+'</div></td>' +
    '<td><span class="pill '+(u.role==='admin'?'warn':'info')+'">'+esc(u.role)+'</span></td>' +
    '<td>'+(u.status==='active'?'<span class="pill ok">ACTIVE</span>':'<span class="pill crit">DISABLED</span>')+'</td>' +
    '<td class="mono">Sess '+u.quota.maxActiveSessions+' · Agents '+u.quota.maxTotalActiveAgents+'</td>' +
    '<td><button class="btn" onclick="toggleUser(\\''+esc(u.id)+'\\',\\''+(u.status==='active'?'disabled':'active')+'\\')">'+(u.status==='active'?'停用':'启用')+'</button></td>' +
  '</tr>').join('');
  $('pkTbody').innerHTML = kRes.keys.map((k) => '<tr>' +
    '<td><span class="pill info">'+esc(k.provider)+'</span></td>' +
    '<td>'+esc(k.label)+'</td>' +
    '<td class="mono">'+esc(k.keyHint)+'</td>' +
    '<td class="mono">'+esc((k.allowedModels||[]).join(', ') || '全部')+'</td>' +
    '<td><button class="btn danger" onclick="delPk(\\''+esc(k.id)+'\\')">删除</button></td>' +
  '</tr>').join('');
  $('auditTbody').innerHTML = aRes.logs.map((l) => '<tr>' +
    '<td class="mono">'+fmtTime(l.createdAt)+'</td>' +
    '<td class="mono">'+esc(l.action)+'</td>' +
    '<td class="mono">'+esc((l.targetType||'')+':'+(l.targetId||''))+'</td>' +
    '<td class="mono kpi-sub">'+esc(JSON.stringify(l.details||{}).slice(0,120))+'</td>' +
  '</tr>').join('');
}

window.toggleUser = async (id, status) => {
  await api('users/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ status }) });
  await loadUsersTab();
};
window.delPk = async (id) => {
  await api('platform-keys/' + encodeURIComponent(id), { method: 'DELETE' });
  await loadUsersTab();
};

async function refreshActive() {
  try {
    if (activeTab === 'cluster') await loadCluster();
    else if (activeTab === 'monitor') await loadMonitor();
    else if (activeTab === 'inventory') await loadInventory();
    else if (activeTab === 'connectivity') await loadConnectivity();
    else if (activeTab === 'sandboxes') await loadSandboxes();
    else if (activeTab === 'users') await loadUsersTab();
    $('cpStatusBadge').textContent = 'Online · ' + fmtTime(new Date().toISOString());
  } catch (err) {
    $('cpStatusBadge').textContent = 'Error: ' + err.message;
  }
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    activeTab = btn.dataset.tab;
    $('tab-' + activeTab).classList.add('active');
    void refreshActive();
  });
});

document.querySelectorAll('[data-range]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-range]').forEach((b) => b.classList.remove('primary'));
    btn.classList.add('primary');
    monRange = btn.dataset.range;
    void loadMonitor();
  });
});
$('monNodeSelect').addEventListener('change', (e) => { monNodeId = e.target.value; void loadMonitor(); });
$('btnSampleNow').addEventListener('click', async () => { await api('metrics/sample', { method: 'POST' }); await loadMonitor(); });
$('btnRefreshAll').addEventListener('click', () => void refreshActive());

$('createUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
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
  await loadUsersTab();
});

$('addKeyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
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
  await loadUsersTab();
});

void refreshActive();
setInterval(() => { if ($('autoRefresh').checked) void refreshActive(); }, 10000);
</script>
</body>
</html>`
}
