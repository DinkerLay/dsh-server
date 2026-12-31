/**
 * Realistic Multi-Turn Long-Session Workloads ("真实用户做事" 场景压测套件)
 *
 * Designed to stress the real production characteristics that 20-second single-turn
 * algorithm puzzles miss:
 *   1. Frontend HTML / CSS / JS / TypeScript+esbuild / OpenUI iterative web dev (~30%)
 *   2. Multi-step Hardcore TerminalBench (explore -> inspect -> solve -> re-verify, ~25%)
 *   3. Multi-file Repo Engineering with real Fail -> Traceback -> Edit -> Fix loops (~20%)
 *   4. Heavy Data Analytics (Python numpy/pandas/scipy/matplotlib + SQLite -> HTML report, ~15%)
 *   5. Multi-turn Classic Coding + randomized boundary stress verification (~10%)
 *
 * Every scenario executes 2-3 sequential user turns inside the SAME DSH session (growing
 * real multi-turn context in Worker RAM + PostgreSQL `session_events`), streams ALL
 * agent-authored HTML/TS/Python/C++ code at strict 200 tok/s (NO unpaced shortcut on
 * agent code), and verifies real outputs inside the tenant's isolated `bwrap` sandbox.
 */

import { TBENCH_TRAJECTORIES, type TrajectoryDefinition } from './tbench-trajectories.ts'

export type RealisticCategory =
  | 'frontend-html'
  | 'terminal-multistep'
  | 'repo-debug-loop'
  | 'data-analytics'
  | 'coding-multiturn'

export interface RealisticToolStep {
  readonly reasoning: string
  readonly assistantLead: string
  readonly toolName: 'bash' | 'write' | 'read' | 'edit' | 'grep' | 'glob'
  readonly args: Record<string, unknown>
  /** Only fixture-seeding steps may set false; ALL agent-authored code stays true (paced at 200 tok/s). */
  readonly paceArgs?: boolean
}

export interface RealisticTurnDefinition {
  readonly turnIndex: number
  readonly title: string
  readonly buildPrompt: (runId: string, userTag: string) => string
  readonly buildSteps: (runId: string, userTag: string) => readonly RealisticToolStep[]
  readonly expectedMarker: (runId: string) => string
  readonly buildFinalResponse: (
    runId: string,
    verified: boolean,
    toolSummary: string,
  ) => { reasoning: string; content: string }
}

export interface RealisticWorkloadDefinition {
  readonly id: string
  readonly category: RealisticCategory
  readonly title: string
  readonly language: string
  readonly turns: readonly RealisticTurnDefinition[]
}

function safeTok(id: string): string {
  return id
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
}

function dirSlug(id: string, runId: string): string {
  return `rw_${id.replace(/[^a-z0-9]/gi, '_').slice(0, 28)}_${runId}`
}

function makeTurn(
  scenarioId: string,
  turnIndex: number,
  title: string,
  promptBody: (runId: string, userTag: string, dir: string) => string,
  stepsBuilder: (runId: string, userTag: string, dir: string, marker: string) => readonly RealisticToolStep[],
  extraFinalMarkdown?: (runId: string, dir: string) => string,
): RealisticTurnDefinition {
  const markerFn = (runId: string) => `RW_${safeTok(scenarioId)}_T${turnIndex}_PASS_${runId}`
  return {
    turnIndex,
    title,
    buildPrompt: (runId, userTag) => {
      const dir = dirSlug(scenarioId, runId)
      return `[WORK|${scenarioId}|${runId}|${userTag}|${turnIndex}]\n${promptBody(runId, userTag, dir)}`
    },
    expectedMarker: markerFn,
    buildSteps: (runId, userTag) => {
      const dir = dirSlug(scenarioId, runId)
      return stepsBuilder(runId, userTag, dir, markerFn(runId))
    },
    buildFinalResponse: (runId, verified, toolSummary) => {
      const marker = markerFn(runId)
      const dir = dirSlug(scenarioId, runId)
      if (verified) {
        const extra = extraFinalMarkdown ? `\n\n${extraFinalMarkdown(runId, dir)}` : ''
        return {
          reasoning: `Turn ${turnIndex} ("${title}") for realistic scenario "${scenarioId}" completed all sandbox tool steps and produced the verified marker "${marker}". Delivering a structured summary to the user.`,
          content:
            `VERIFIED_PASS (${marker})\n\n` +
            `### Turn ${turnIndex + 1} Complete — ${title}\n` +
            `- **Scenario**: \`${scenarioId}\` | **Workspace**: \`${dir}\`\n` +
            `- **Verification Tail**: \`${toolSummary.slice(-180)}\`${extra}`,
        }
      }
      return {
        reasoning: `Expected verification marker "${marker}" was missing from sandbox tool output on turn ${turnIndex} of "${scenarioId}". Reporting VERIFIED_FAIL.`,
        content:
          `VERIFIED_FAIL (missing ${marker})\n\n` +
          `Turn ${turnIndex + 1} (${title}) of \`${scenarioId}\` failed verification.\n` +
          `Observed tool output tail: ${toolSummary.slice(-240)}`,
      }
    },
  }
}

/* ============================================================================
 * 1. FRONTEND HTML / CSS / JS / TYPESCRIPT+ESBUILD / OPENUI (~30% weight)
 * ============================================================================ */

function buildOpsDashboardHtmlV1(runId: string, userTag: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DSH Cluster Ops Console — ${userTag} (${runId})</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-alt: #263449;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
      --border: #334155;
      --radius: 12px;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 24px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .header h1 { font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(56, 189, 248, 0.14);
      color: var(--accent);
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(180px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
    }
    .card-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .card-value { font-size: 28px; font-weight: 700; margin-top: 6px; }
    .card-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .panel-grid {
      display: grid;
      grid-template-columns: 2fr 1fr;
      gap: 16px;
      margin-bottom: 24px;
    }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 14px; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; }
    tr:hover td { background: var(--surface-alt); }
    .pill { padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .pill-online { background: rgba(34, 197, 94, 0.16); color: var(--ok); }
    .pill-warn { background: rgba(245, 158, 11, 0.18); color: var(--warn); }
    .sparkline { width: 100%; height: 120px; display: block; margin-top: 10px; }
  </style>
</head>
<body>
  <header class="header">
    <div>
      <h1>DSH Cluster Operations Cockpit</h1>
      <p style="color: var(--muted); font-size: 13px;">Tenant ${userTag} · Run ${runId} · Split-VPC Topology</p>
    </div>
    <span class="badge" id="cluster-state">HEALTHY · 2 VPC NODES</span>
  </header>

  <section class="kpi-grid" id="kpi-grid">
    <div class="card"><div class="card-label">Active Sessions</div><div class="card-value" id="kpi-sessions">0</div><div class="card-sub">Across elastic workers</div></div>
    <div class="card"><div class="card-label">Gateway EL p99</div><div class="card-value" id="kpi-gw-el">0 ms</div><div class="card-sub">Protected Physical Core 0</div></div>
    <div class="card"><div class="card-label">Sandbox Slots</div><div class="card-value" id="kpi-sbx">0 / 24</div><div class="card-sub">Remote VPC VM-2 Heavy Pool</div></div>
    <div class="card"><div class="card-label">Cluster Throughput</div><div class="card-value" id="kpi-tok">0 tok/s</div><div class="card-sub">200 tok/s per active stream</div></div>
  </section>

  <section class="panel-grid">
    <div class="card">
      <h2 style="font-size: 16px;">Live Node Inventory</h2>
      <table>
        <thead>
          <tr><th>Node</th><th>Role</th><th>Slice</th><th>CPU %</th><th>EL p99</th><th>RSS</th><th>Status</th></tr>
        </thead>
        <tbody id="node-tbody"></tbody>
      </table>
    </div>
    <div class="card">
      <h2 style="font-size: 16px;">Throughput Sparkline</h2>
      <svg class="sparkline" id="sparkline" viewBox="0 0 300 100" preserveAspectRatio="none"></svg>
      <div id="alert-box" style="margin-top: 12px; font-size: 13px; color: var(--muted);">0 active alerts</div>
    </div>
  </section>

  <script>
    const INITIAL_NODES = [
      { id: "gateway-1", role: "gateway", slice: "dsh-protected", cpu: 12.4, el99: 18.2, rssMb: 128, status: "online", sessions: 460 },
      { id: "worker-1", role: "worker", slice: "dsh-elastic", cpu: 64.2, el99: 42.5, rssMb: 612, status: "online", sessions: 160 },
      { id: "worker-2", role: "worker", slice: "dsh-elastic", cpu: 61.8, el99: 39.1, rssMb: 590, status: "online", sessions: 155 },
      { id: "worker-3", role: "worker", slice: "dsh-elastic", cpu: 58.0, el99: 34.0, rssMb: 488, status: "online", sessions: 145 },
      { id: "sandbox-heavy-1", role: "sandbox", slice: "vpc-vm2", cpu: 72.1, el99: 19.4, rssMb: 1840, status: "online", sessions: 9 },
      { id: "sandbox-heavy-2", role: "sandbox", slice: "vpc-vm2", cpu: 69.5, el99: 20.1, rssMb: 1790, status: "warn", sessions: 8 },
    ];
    const THROUGHPUT_SERIES = [4200, 7800, 11400, 14900, 15800, 16200, 15400, 17100];

    function renderSparkline(values) {
      const maxVal = Math.max(...values, 1);
      const pts = values.map((v, i) => {
        const x = Math.round((i / Math.max(1, values.length - 1)) * 290) + 5;
        const y = Math.round(92 - (v / maxVal) * 82);
        return x + "," + y;
      }).join(" ");
      return '<polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="' + pts + '" />';
    }

    function summarizeCluster(nodes) {
      const gw = nodes.find((n) => n.role === "gateway");
      const totalSessions = nodes.filter((n) => n.role === "worker").reduce((s, n) => s + n.sessions, 0);
      const runningSbx = nodes.filter((n) => n.role === "sandbox").reduce((s, n) => s + n.sessions, 0);
      return { totalSessions, gwEl99: gw ? gw.el99 : 0, runningSbx, peakTok: Math.max(...THROUGHPUT_SERIES) };
    }

    function renderDashboard(nodes) {
      const summary = summarizeCluster(nodes);
      if (typeof document === "undefined") return summary;
      document.getElementById("kpi-sessions").textContent = String(summary.totalSessions);
      document.getElementById("kpi-gw-el").textContent = summary.gwEl99.toFixed(1) + " ms";
      document.getElementById("kpi-sbx").textContent = summary.runningSbx + " / 24";
      document.getElementById("kpi-tok").textContent = summary.peakTok + " tok/s";
      document.getElementById("sparkline").innerHTML = renderSparkline(THROUGHPUT_SERIES);
      document.getElementById("node-tbody").innerHTML = nodes.map((n) =>
        '<tr><td>' + n.id + '</td><td>' + n.role + '</td><td>' + n.slice + '</td><td>' +
        n.cpu.toFixed(1) + '%</td><td>' + n.el99.toFixed(1) + 'ms</td><td>' + n.rssMb +
        ' MB</td><td><span class="pill pill-' + n.status + '">' + n.status + '</span></td></tr>'
      ).join("");
      return summary;
    }

    if (typeof document !== "undefined") renderDashboard(INITIAL_NODES);
    if (typeof module !== "undefined") module.exports = { INITIAL_NODES, summarizeCluster, renderSparkline };
  </script>
</body>
</html>
`
}

function buildOpsDashboardHtmlV2(runId: string, userTag: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DSH Cluster Ops Console (Light) — ${userTag} (${runId})</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-alt: #f1f5f9;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --ok: #15803d;
      --warn: #b45309;
      --border: #e2e8f0;
      --radius: 12px;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 24px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 16px;
    }
    .search-input {
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      min-width: 240px;
      font-size: 14px;
    }
    .filter-btn, .export-btn {
      padding: 8px 14px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .filter-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .export-btn { margin-left: auto; background: #0f172a; color: #fff; border-color: #0f172a; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(160px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; box-shadow: 0 1px 2px rgba(15,23,42,0.04); }
    .card-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .card-value { font-size: 26px; font-weight: 700; margin-top: 6px; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 14px; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-size: 12px; text-transform: uppercase; }
    tr:hover td { background: var(--surface-alt); }
    .pill { padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .pill-online { background: #dcfce7; color: var(--ok); }
    .pill-warn { background: #fef3c7; color: var(--warn); }
    @media (max-width: 768px) {
      .kpi-grid { grid-template-columns: repeat(2, 1fr); }
      .export-btn { margin-left: 0; width: 100%; }
    }
  </style>
</head>
<body>
  <header class="header">
    <div>
      <h1>DSH Cluster Operations Cockpit (Light)</h1>
      <p style="color: var(--muted); font-size: 13px;">Tenant ${userTag} · Run ${runId} · Light Theme + Search + CSV</p>
    </div>
  </header>

  <section class="kpi-grid">
    <div class="card"><div class="card-label">Active Sessions</div><div class="card-value" id="kpi-sessions">0</div></div>
    <div class="card"><div class="card-label">Gateway EL p99</div><div class="card-value" id="kpi-gw-el">0 ms</div></div>
    <div class="card"><div class="card-label">Sandbox Slots</div><div class="card-value" id="kpi-sbx">0 / 24</div></div>
    <div class="card"><div class="card-label">Visible Nodes</div><div class="card-value" id="kpi-visible">0</div></div>
  </section>

  <div class="card">
    <div class="toolbar">
      <input class="search-input" id="node-search" type="search" placeholder="Search node, role, or slice..." />
      <button class="filter-btn active" data-role="all">All</button>
      <button class="filter-btn" data-role="worker">Workers</button>
      <button class="filter-btn" data-role="sandbox">Sandboxes</button>
      <button class="export-btn" id="btn-export-csv">Export CSV</button>
    </div>
    <table>
      <thead><tr><th>Node</th><th>Role</th><th>Slice</th><th>CPU %</th><th>EL p99</th><th>RSS</th><th>Status</th></tr></thead>
      <tbody id="node-tbody"></tbody>
    </table>
  </div>

  <script>
    const INITIAL_NODES = [
      { id: "gateway-1", role: "gateway", slice: "dsh-protected", cpu: 12.4, el99: 18.2, rssMb: 128, status: "online", sessions: 460 },
      { id: "worker-1", role: "worker", slice: "dsh-elastic", cpu: 64.2, el99: 42.5, rssMb: 612, status: "online", sessions: 160 },
      { id: "worker-2", role: "worker", slice: "dsh-elastic", cpu: 61.8, el99: 39.1, rssMb: 590, status: "online", sessions: 155 },
      { id: "worker-3", role: "worker", slice: "dsh-elastic", cpu: 58.0, el99: 34.0, rssMb: 488, status: "online", sessions: 145 },
      { id: "sandbox-heavy-1", role: "sandbox", slice: "vpc-vm2", cpu: 72.1, el99: 19.4, rssMb: 1840, status: "online", sessions: 9 },
      { id: "sandbox-heavy-2", role: "sandbox", slice: "vpc-vm2", cpu: 69.5, el99: 20.1, rssMb: 1790, status: "warn", sessions: 8 },
    ];

    function filterNodes(nodes, query, roleFilter) {
      const q = String(query || "").trim().toLowerCase();
      return nodes.filter((n) => {
        if (roleFilter && roleFilter !== "all" && n.role !== roleFilter) return false;
        if (!q) return true;
        return (n.id + " " + n.role + " " + n.slice + " " + n.status).toLowerCase().includes(q);
      });
    }

    function escapeCsvCell(val) {
      const str = String(val ?? "");
      return str.includes(",") || str.includes('"') || str.includes("\\n")
        ? '"' + str.replace(/"/g, '""') + '"'
        : str;
    }

    function exportNodesCsv(nodes) {
      const header = ["id", "role", "slice", "cpu", "el99", "rssMb", "status"].join(",");
      const rows = nodes.map((n) => [n.id, n.role, n.slice, n.cpu, n.el99, n.rssMb, n.status].map(escapeCsvCell).join(","));
      return [header, ...rows].join("\\n");
    }

    if (typeof module !== "undefined") module.exports = { INITIAL_NODES, filterNodes, escapeCsvCell, exportNodesCsv };
  </script>
</body>
</html>
`
}

function buildFrontendWorkloads(): RealisticWorkloadDefinition[] {
  const opsDashboard: RealisticWorkloadDefinition = {
    id: 'frontend-ops-dashboard',
    category: 'frontend-html',
    title: 'Interactive Cluster Ops Dashboard (HTML/CSS/JS + Light Theme + CSV Export + OpenUI)',
    language: 'html+js',
    turns: [
      makeTurn(
        'frontend-ops-dashboard',
        0,
        'Build standalone HTML/CSS/JS Cluster Ops Dashboard',
        (_runId, userTag, dir) =>
          `Build a complete standalone Cluster Operations Dashboard in \`${dir}/index.html\` for tenant ${userTag}. ` +
          `Include KPI cards, live node table, SVG throughput sparkline, and verify both HTML integrity and embedded JavaScript logic via Node. Also output an OpenUI summary card.`,
        (runId, userTag, dir, marker) => [
          {
            reasoning: `Let me create a clean, self-contained HTML/CSS/JS Cluster Ops Dashboard in "${dir}/index.html" with responsive KPI cards, an SVG sparkline renderer, and a structured node inventory table. After writing it, I will extract and execute the embedded JS module in Node inside the bwrap sandbox to validate syntax and cluster summary math.`,
            assistantLead: `Creating the interactive Cluster Operations Dashboard in \`${dir}/index.html\`.`,
            toolName: 'write',
            args: { file_path: `${dir}/index.html`, content: buildOpsDashboardHtmlV1(runId, userTag) },
          },
          {
            reasoning: `Now I will verify that "${dir}/index.html" is well-formed HTML, extract its inline <script> block, syntax-check it with Node, and assert that summarizeCluster() and renderSparkline() compute exact KPI values before emitting the golden marker.`,
            assistantLead: `Validating HTML structure and running embedded JS assertions for \`${dir}/index.html\`.`,
            toolName: 'bash',
            args: {
              description: 'Validate HTML structure and run Node assertions on embedded JS',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `node -e '
const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
if (!html.includes("<!DOCTYPE html>") || !html.includes("id=\\"sparkline\\"")) throw new Error("Missing HTML landmarks");
const m = /<script>([\\s\\S]*?)<\\/script>/.exec(html);
if (!m) throw new Error("Missing script tag");
fs.writeFileSync("verify_v1.cjs", m[1]);
const mod = require("./verify_v1.cjs");
const sum = mod.summarizeCluster(mod.INITIAL_NODES);
if (sum.totalSessions !== 460 || sum.runningSbx !== 17 || sum.gwEl99 !== 18.2) throw new Error("Bad KPI math: " + JSON.stringify(sum));
if (!mod.renderSparkline([10, 20, 30]).includes("<polyline")) throw new Error("Bad sparkline");
console.log("HTML_V1_OK bytes=" + html.length + " sessions=" + sum.totalSessions);
'`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
        (runId) =>
          '```openui\n' +
          JSON.stringify({
            component: 'MetricGrid',
            props: {
              title: `Cluster Ops Snapshot (${runId})`,
              items: [
                { label: 'Active Sessions', value: '460', trend: 'stable' },
                { label: 'Gateway EL p99', value: '18.2 ms', trend: 'healthy' },
                { label: 'VPC Sandbox Slots', value: '17 / 24', trend: 'balanced' },
              ],
            },
          }) +
          '\n```',
      ),
      makeTurn(
        'frontend-ops-dashboard',
        1,
        'Switch to Light Theme + Add Search Filter & RFC-4180 CSV Export',
        (_runId, _userTag, dir) =>
          `Update \`${dir}/index.html\` based on design review: switch to a clean light theme (\`#f8fafc\` background, \`#ffffff\` cards), ` +
          `add live text search + role filter buttons (All / Workers / Sandboxes), add responsive mobile breakpoints, and implement an RFC-4180 safe CSV exporter (\`exportNodesCsv\`). Verify filtering and comma/quote CSV escaping in Node.`,
        (runId, userTag, dir, marker) => [
          {
            reasoning: `First I will read the existing "${dir}/index.html" so I preserve its exact KPI structure and node inventory schema before applying the light theme, search toolbar, responsive media queries, and RFC-4180 CSV exporter.`,
            assistantLead: `Reading \`${dir}/index.html\` to inspect the existing layout and script exports.`,
            toolName: 'read',
            args: { file_path: `${dir}/index.html`, limit: 60 },
          },
          {
            reasoning: `I have inspected the dark-theme v1 file. Now I will write the upgraded light-theme dashboard to "${dir}/index.html" with live search, role filters, responsive CSS grid breakpoints, and RFC-4180 CSV escaping.`,
            assistantLead: `Upgrading \`${dir}/index.html\` to the light theme with search, role filtering, and RFC-4180 CSV export.`,
            toolName: 'write',
            args: { file_path: `${dir}/index.html`, content: buildOpsDashboardHtmlV2(runId, userTag) },
          },
          {
            reasoning: `Now I will verify the light-theme CSS tokens, media queries, filterNodes() behavior, and RFC-4180 escapeCsvCell()/exportNodesCsv() handling of embedded commas and quotes in Node.`,
            assistantLead: `Running Node functional verification for filtering and CSV escaping on \`${dir}/index.html\`.`,
            toolName: 'bash',
            args: {
              description: 'Verify light theme, role filtering, and RFC-4180 CSV escaping',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `node -e '
const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
if (!html.includes("--bg: #f8fafc") || !html.includes("@media (max-width: 768px)")) throw new Error("Missing light theme or responsive CSS");
const m = /<script>([\\s\\S]*?)<\\/script>/.exec(html);
fs.writeFileSync("verify_v2.cjs", m[1]);
const mod = require("./verify_v2.cjs");
const workers = mod.filterNodes(mod.INITIAL_NODES, "", "worker");
if (workers.length !== 3) throw new Error("Expected 3 workers, got " + workers.length);
const searched = mod.filterNodes(mod.INITIAL_NODES, "vpc-vm2", "all");
if (searched.length !== 2) throw new Error("Expected 2 vm2 sandboxes");
const csv = mod.exportNodesCsv([{ id: "node, \\"alpha\\"", role: "worker", slice: "elastic", cpu: 50, el99: 12, rssMb: 300, status: "online" }]);
if (!csv.includes("\\"node, \\"\\"alpha\\"\\"\\"")) throw new Error("Bad CSV escape: " + csv);
console.log("HTML_V2_LIGHT_CSV_OK workers=" + workers.length);
'`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
      makeTurn(
        'frontend-ops-dashboard',
        2,
        'Add Fleet Capacity JSON Snapshot Report & Alert Threshold Filter (Turn 3)',
        (_runId, _userTag, dir) =>
          `In \`${dir}/index.html\`, add a \`buildFleetSnapshot(nodes, elThresholdMs)\` helper that returns JSON with total online count, per-slice averages, and any nodes exceeding \`elThresholdMs\`, then verify it outputs clean JSON in Node.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me inspect the script section of "${dir}/index.html" to locate the module.exports hook before adding buildFleetSnapshot().`,
            assistantLead: `Reading \`${dir}/index.html\` export block to add \`buildFleetSnapshot()\`.`,
            toolName: 'grep',
            args: { pattern: 'exportNodesCsv', path: `${dir}/index.html` },
          },
          {
            reasoning: `Using edit to inject buildFleetSnapshot(nodes, elThresholdMs) into "${dir}/index.html" and export it cleanly alongside filterNodes and exportNodesCsv.`,
            assistantLead: `Editing \`${dir}/index.html\` to add \`buildFleetSnapshot(nodes, elThresholdMs)\`.`,
            toolName: 'edit',
            args: {
              file_path: `${dir}/index.html`,
              old_string: 'if (typeof module !== "undefined") module.exports = { INITIAL_NODES, filterNodes, escapeCsvCell, exportNodesCsv };',
              new_string:
                'function buildFleetSnapshot(nodes, elThresholdMs = 15) {\n' +
                '  const online = nodes.filter((n) => n.status === "online");\n' +
                '  const hotNodes = online.filter((n) => Number(n.el99) >= elThresholdMs).map((n) => n.id);\n' +
                '  const avgCpu = online.length ? Math.round((online.reduce((s, n) => s + Number(n.cpu), 0) / online.length) * 10) / 10 : 0;\n' +
                '  return { totalNodes: nodes.length, onlineCount: online.length, avgCpuPct: avgCpu, hotNodes };\n' +
                '}\n' +
                'if (typeof module !== "undefined") module.exports = { INITIAL_NODES, filterNodes, escapeCsvCell, exportNodesCsv, buildFleetSnapshot };',
            },
          },
          {
            reasoning: `Verifying buildFleetSnapshot() extracts accurate fleet counts, averages, and threshold alerts from "${dir}/index.html" and writing fleet_snapshot.json.`,
            assistantLead: `Verifying \`buildFleetSnapshot()\` and writing \`${dir}/fleet_snapshot.json\`.`,
            toolName: 'bash',
            args: {
              description: 'Verify Turn 3 fleet snapshot JSON export helper',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `node - <<'NODE'
const fs = require("node:fs");
const html = fs.readFileSync("index.html", "utf8");
const m = /<script>([\\s\\S]*?)<\\/script>/.exec(html);
fs.writeFileSync("verify_v3.cjs", m[1]);
const mod = require("./verify_v3.cjs");
const snap = mod.buildFleetSnapshot(mod.INITIAL_NODES, 10);
if (snap.totalNodes !== 6 || snap.onlineCount !== 5 || !Array.isArray(snap.hotNodes) || snap.hotNodes.length < 2) {
  throw new Error("Unexpected snapshot: " + JSON.stringify(snap));
}
fs.writeFileSync("fleet_snapshot.json", JSON.stringify(snap, null, 2));
console.log("HTML_V3_SNAPSHOT_OK:", JSON.stringify(snap));
NODE`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
    ],
  }

  const tsEsbuildWidget: RealisticWorkloadDefinition = {
    id: 'frontend-ts-esbuild-widget',
    category: 'frontend-html',
    title: 'Multi-File TypeScript + esbuild Interactive Capacity & Pricing SPA (with tsc Check)',
    language: 'typescript+html',
    turns: [
      makeTurn(
        'frontend-ts-esbuild-widget',
        0,
        'Scaffold TypeScript Pricing Calculator, Typecheck with tsc & Bundle with esbuild',
        (_runId, _userTag, dir) =>
          `Create a multi-file TypeScript web calculator under \`${dir}/\` (\`src/calculator.ts\`, \`src/main.ts\`, \`index.html\`) ` +
          `for estimating DSH cluster node cost & capacity across App and VPC Sandbox VMs. Typecheck with \`tsc --noEmit\`, bundle with \`esbuild\`, and test calculations in Node.`,
        (runId, _userTag, dir, marker) => [
          {
            reasoning: `I will design a typed cluster sizing calculator in "${dir}/src/calculator.ts" supporting App nodes, Sandbox nodes, annual discounts, and currency formatting.`,
            assistantLead: `Writing the core typed calculator module \`${dir}/src/calculator.ts\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/src/calculator.ts`,
              content: [
                'export interface SizingInput {',
                '  concurrentSessions: number',
                '  appNodeCores: number',
                '  sandboxNodeCores: number',
                '  annualBilling: boolean',
                '}',
                '',
                'export interface SizingEstimate {',
                '  recommendedAppNodes: number',
                '  recommendedSandboxNodes: number',
                '  totalVcpus: number',
                '  monthlyUsd: number',
                '  runTag: string',
                '}',
                '',
                'export function estimateClusterSizing(input: SizingInput): SizingEstimate {',
                '  const sessions = Math.max(10, Math.floor(input.concurrentSessions))',
                '  const appNodes = Math.max(1, Math.ceil(sessions / 500))',
                '  const sandboxNodes = Math.max(1, Math.ceil(sessions / 450))',
                '  const totalVcpus = appNodes * input.appNodeCores + sandboxNodes * input.sandboxNodeCores',
                '  const baseMonthly = appNodes * 165 + sandboxNodes * 160',
                '  const monthlyUsd = Math.round((input.annualBilling ? baseMonthly * 0.8 : baseMonthly) * 100) / 100',
                `  return { recommendedAppNodes: appNodes, recommendedSandboxNodes: sandboxNodes, totalVcpus, monthlyUsd, runTag: "${runId}" }`,
                '}',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Now I will write the browser entry point "${dir}/src/main.ts" and companion "${dir}/index.html" so tsc can typecheck and esbuild can bundle a standalone production widget.`,
            assistantLead: `Writing \`${dir}/src/main.ts\` and \`${dir}/index.html\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/src/main.ts`,
              content: [
                "import { estimateClusterSizing, type SizingInput } from './calculator.ts'",
                '',
                'export function renderSummaryCard(input: SizingInput): string {',
                '  const est = estimateClusterSizing(input)',
                '  return `<div class="sizing-card"><h3>${est.recommendedAppNodes} App + ${est.recommendedSandboxNodes} Sandbox</h3><p>${est.totalVcpus} vCPU · $${est.monthlyUsd}/mo</p></div>`',
                '}',
                '',
                'if (typeof globalThis !== "undefined") {',
                '  (globalThis as Record<string, unknown>).__DSH_RENDER_SIZING__ = renderSummaryCard',
                '}',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Writing "${dir}/index.html" referencing the esbuild bundle and then typechecking with tsc + bundling with esbuild in VM-2's heavy bwrap sandbox.`,
            assistantLead: `Writing \`${dir}/index.html\` and compiling with \`tsc --noEmit\` + \`esbuild\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/index.html`,
              content: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>DSH Sizing ${runId}</title></head><body><div id="app"></div><script src="./dist/bundle.js"></script></body></html>\n`,
            },
          },
          {
            reasoning: `Let me run tsc --noEmit (strict typecheck) followed by esbuild bundling into dist/bundle.js (browser IIFE) and dist/bundle.cjs (Node verification) and verify the sizing math.`,
            assistantLead: `Running \`tsc --noEmit\`, \`esbuild\` bundling, and verifying calculator outputs.`,
            toolName: 'bash',
            args: {
              description: 'Typecheck with tsc, bundle TypeScript SPA with esbuild, and run assertions',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                'tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution Bundler --allowImportingTsExtensions --skipLibCheck src/main.ts',
                'esbuild src/main.ts --bundle --minify --format=iife --outfile=dist/bundle.js',
                'esbuild src/main.ts --bundle --format=cjs --outfile=dist/bundle.cjs',
                `node - <<'NODE'
const mod = require("./dist/bundle.cjs");
const html = mod.renderSummaryCard({ concurrentSessions: 1000, appNodeCores: 8, sandboxNodeCores: 8, annualBilling: true });
if (!html.includes("2 App + 3 Sandbox") || !html.includes("40 vCPU")) throw new Error("Unexpected card: " + html);
console.log("TSC_ESBUILD_TS_OK:", html);
NODE`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
      makeTurn(
        'frontend-ts-esbuild-widget',
        1,
        'Add Multi-Currency Support (USD/EUR/CNY) & Volume Tier Rebates with Real Rebuild',
        (_runId, _userTag, dir) =>
          `Extend \`${dir}/src/calculator.ts\` to support \`currency: 'USD' | 'EUR' | 'CNY'\` conversion and a 15% volume rebate when \`concurrentSessions >= 1000\`. ` +
          `Re-bundle with \`esbuild\` and verify both USD and CNY conversions.`,
        (runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me read "${dir}/src/calculator.ts" to review the exact existing interface before adding multi-currency support and volume rebates.`,
            assistantLead: `Inspecting \`${dir}/src/calculator.ts\` before extending it.`,
            toolName: 'read',
            args: { file_path: `${dir}/src/calculator.ts` },
          },
          {
            reasoning: `I will update "${dir}/src/calculator.ts" with an explicit Currency type, exchange-rate table, and 15% volume rebate for >= 1000 sessions.`,
            assistantLead: `Updating \`${dir}/src/calculator.ts\` with multi-currency conversion and volume tier discounts.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/src/calculator.ts`,
              content: [
                "export type Currency = 'USD' | 'EUR' | 'CNY'",
                'const RATES: Record<Currency, number> = { USD: 1, EUR: 0.92, CNY: 7.2 }',
                '',
                'export interface SizingInput {',
                '  concurrentSessions: number',
                '  appNodeCores: number',
                '  sandboxNodeCores: number',
                '  annualBilling: boolean',
                '  currency?: Currency',
                '}',
                '',
                'export interface SizingEstimate {',
                '  recommendedAppNodes: number',
                '  recommendedSandboxNodes: number',
                '  totalVcpus: number',
                '  monthlyUsd: number',
                '  monthlyDisplay: number',
                '  currency: Currency',
                '  volumeRebateApplied: boolean',
                '  runTag: string',
                '}',
                '',
                'export function estimateClusterSizing(input: SizingInput): SizingEstimate {',
                '  const sessions = Math.max(10, Math.floor(input.concurrentSessions))',
                '  const currency: Currency = input.currency ?? "USD"',
                '  const appNodes = Math.max(1, Math.ceil(sessions / 500))',
                '  const sandboxNodes = Math.max(1, Math.ceil(sessions / 450))',
                '  const totalVcpus = appNodes * input.appNodeCores + sandboxNodes * input.sandboxNodeCores',
                '  let baseMonthly = appNodes * 165 + sandboxNodes * 160',
                '  const volumeRebateApplied = sessions >= 1000',
                '  if (volumeRebateApplied) baseMonthly *= 0.85',
                '  if (input.annualBilling) baseMonthly *= 0.8',
                '  const monthlyUsd = Math.round(baseMonthly * 100) / 100',
                '  const monthlyDisplay = Math.round(monthlyUsd * RATES[currency] * 100) / 100',
                `  return { recommendedAppNodes: appNodes, recommendedSandboxNodes: sandboxNodes, totalVcpus, monthlyUsd, monthlyDisplay, currency, volumeRebateApplied, runTag: "${runId}" }`,
                '}',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Now I will rebuild both esbuild targets and verify that CNY conversion and the 15% volume rebate compute accurately.`,
            assistantLead: `Rebuilding with \`esbuild\` and verifying CNY + volume rebate calculations.`,
            toolName: 'bash',
            args: {
              description: 'Rebuild esbuild bundle and run multi-currency assertions',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                'esbuild src/main.ts --bundle --minify --format=iife --outfile=dist/bundle.js',
                'esbuild src/calculator.ts --bundle --format=cjs --outfile=dist/calc.cjs',
                `node -e '
const { estimateClusterSizing } = require("./dist/calc.cjs");
const est = estimateClusterSizing({ concurrentSessions: 1200, appNodeCores: 8, sandboxNodeCores: 8, annualBilling: true, currency: "CNY" });
if (!est.volumeRebateApplied || est.currency !== "CNY" || est.monthlyDisplay <= est.monthlyUsd * 7) {
  throw new Error("Currency/rebate mismatch: " + JSON.stringify(est));
}
console.log("ESBUILD_V2_CNY_OK:", JSON.stringify(est));
'`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
    ],
  }

  return [opsDashboard, tsEsbuildWidget]
}

/* ============================================================================
 * 2. MULTI-FILE REPO ENGINEERING WITH REAL FAIL -> DEBUG -> FIX LOOPS (~20%)
 * ============================================================================ */

function buildRepoDebugWorkloads(): RealisticWorkloadDefinition[] {
  const pyDagEngine: RealisticWorkloadDefinition = {
    id: 'repo-debug-py-dag',
    category: 'repo-debug-loop',
    title: 'Multi-File Python DAG Workflow Engine (Fail -> Traceback -> Edit -> Pass Loop)',
    language: 'python',
    turns: [
      makeTurn(
        'repo-debug-py-dag',
        0,
        'Implement Topological DAG Runner & Debug Real Cycle/Diamond Failure',
        (_runId, _userTag, dir) =>
          `Implement a multi-file Python DAG task scheduler under \`${dir}/\` (\`dag/graph.py\`, \`dag/runner.py\`, \`tests/test_dag.py\`). ` +
          `Support Kahn topological ordering, cycle detection, and parallel wave grouping. Run \`pytest\`, fix any failing edge cases, and verify all tests pass.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me initialize the multi-file repository skeleton and comprehensive pytest suite in "${dir}" so we test topological sorting, diamond deduplication, and cycle rejection.`,
            assistantLead: `Initializing the multi-file Python package and pytest suite in \`${dir}\`.`,
            toolName: 'bash',
            args: {
              description: 'Create multi-file Python DAG repo skeleton and tests',
              command: [
                'set -euo pipefail',
                `rm -rf "${dir}" && mkdir -p "${dir}/dag" "${dir}/tests"`,
                `touch "${dir}/dag/__init__.py"`,
                `cat > "${dir}/tests/test_dag.py" <<'PY'`,
                'import pytest',
                'from dag.graph import build_execution_waves, CycleError',
                '',
                'def test_diamond_dag():',
                '    deps = {"a": [], "b": ["a"], "c": ["a"], "d": ["b", "c"]}',
                '    waves = build_execution_waves(deps)',
                '    assert waves == [["a"], ["b", "c"], ["d"]]',
                '',
                'def test_cycle_raises():',
                '    deps = {"a": ["b"], "b": ["c"], "c": ["a"]}',
                '    with pytest.raises(CycleError):',
                '        build_execution_waves(deps)',
                '',
                'def test_disconnected_and_missing_dep():',
                '    deps = {"x": [], "y": ["z"]}',
                '    waves = build_execution_waves(deps)',
                '    assert waves == [["x", "z"], ["y"]]',
                'PY',
                `ls -la "${dir}/dag" "${dir}/tests"`,
              ].join('\n'),
            },
            paceArgs: false,
          },
          {
            reasoning: `I will write the initial implementation in "${dir}/dag/graph.py". Let's see how it handles implicit missing dependencies and cycles against pytest.`,
            assistantLead: `Writing initial DAG wave scheduler to \`${dir}/dag/graph.py\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/dag/graph.py`,
              content: [
                'class CycleError(ValueError):',
                '    pass',
                '',
                'def build_execution_waves(deps: dict[str, list[str]]) -> list[list[str]]:',
                '    # Initial draft (misses implicit dependency nodes not listed as top-level keys)',
                '    indeg = {node: len(parents) for node, parents in deps.items()}',
                '    children: dict[str, list[str]] = {node: [] for node in deps}',
                '    for node, parents in deps.items():',
                '        for p in parents:',
                '            if p in children:',
                '                children[p].append(node)',
                '    ready = sorted(n for n, d in indeg.items() if d == 0)',
                '    waves: list[list[str]] = []',
                '    seen = 0',
                '    while ready:',
                '        waves.append(ready)',
                '        seen += len(ready)',
                '        nxt: list[str] = []',
                '        for n in ready:',
                '            for c in children[n]:',
                '                indeg[c] -= 1',
                '                if indeg[c] == 0:',
                '                    nxt.append(c)',
                '        ready = sorted(nxt)',
                '    if seen != len(indeg):',
                '        raise CycleError("Cycle detected in DAG")',
                '    return waves',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Now let's run pytest inside the sandbox to check all test cases and inspect any traceback.`,
            assistantLead: `Running \`pytest\` on \`${dir}\` to verify the initial implementation.`,
            toolName: 'bash',
            args: {
              description: 'Run pytest (expecting failure on implicit missing dependency node)',
              command: `cd "${dir}" && PYTHONPATH=. pytest -q || echo "FIRST_RUN_FAILED_AS_EXPECTED"`,
            },
          },
          {
            reasoning: `Aha! The pytest output shows test_disconnected_and_missing_dep failed with CycleError because implicit dependency "z" was not registered in all_nodes before computing in-degrees. Let me read dag/graph.py and fix the node collection so implicit parent nodes are initialized cleanly.`,
            assistantLead: `Diagnosed the implicit-dependency bug from \`pytest\` output — patching \`${dir}/dag/graph.py\`.`,
            toolName: 'edit',
            args: {
              file_path: `${dir}/dag/graph.py`,
              old_string: [
                '    # Initial draft (misses implicit dependency nodes not listed as top-level keys)',
                '    indeg = {node: len(parents) for node, parents in deps.items()}',
                '    children: dict[str, list[str]] = {node: [] for node in deps}',
                '    for node, parents in deps.items():',
                '        for p in parents:',
                '            if p in children:',
                '                children[p].append(node)',
              ].join('\n'),
              new_string: [
                '    all_nodes = set(deps.keys())',
                '    for parents in deps.values():',
                '        all_nodes.update(parents)',
                '    indeg = {node: 0 for node in all_nodes}',
                '    children: dict[str, list[str]] = {node: [] for node in all_nodes}',
                '    for node, parents in deps.items():',
                '        for p in set(parents):',
                '            children[p].append(node)',
                '            indeg[node] += 1',
              ].join('\n'),
            },
          },
          {
            reasoning: `Re-running pytest after fixing implicit node registration and deduplicating parent edges.`,
            assistantLead: `Re-running \`pytest\` to confirm all DAG tests pass.`,
            toolName: 'bash',
            args: {
              description: 'Verify fixed DAG engine passes full pytest suite',
              command: `set -euo pipefail && cd "${dir}" && PYTHONPATH=. pytest -v && echo "${marker}"`,
            },
          },
        ],
      ),
      makeTurn(
        'repo-debug-py-dag',
        1,
        'Add 500-Node Stress Benchmark & Critical-Path Depth Calculation',
        (_runId, _userTag, dir) =>
          `Add a \`critical_path_length(deps)\` helper to \`${dir}/dag/graph.py\` and run a 500-node layered DAG stress test verifying wave ordering and performance.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me grep for build_execution_waves in "${dir}/dag" and append critical_path_length cleanly.`,
            assistantLead: `Inspecting \`${dir}/dag/graph.py\` and adding \`critical_path_length\`.`,
            toolName: 'grep',
            args: { pattern: 'def build_execution_waves', path: `${dir}/dag` },
          },
          {
            reasoning: `Adding critical_path_length and running a 500-node layered DAG stress test in Python.`,
            assistantLead: `Adding \`critical_path_length\` to \`${dir}/dag/graph.py\` and running the 500-node stress test.`,
            toolName: 'edit',
            args: {
              file_path: `${dir}/dag/graph.py`,
              old_string: '    return waves',
              new_string: [
                '    return waves',
                '',
                'def critical_path_length(deps: dict[str, list[str]]) -> int:',
                '    return len(build_execution_waves(deps))',
              ].join('\n'),
            },
          },
          {
            reasoning: `Running 500-node layered DAG verification (25 layers x 20 nodes) plus full pytest suite.`,
            assistantLead: `Running 500-node stress DAG test and full \`pytest\` regression suite.`,
            toolName: 'bash',
            args: {
              description: 'Stress-test 500-node DAG and verify critical_path_length',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `PYTHONPATH=. python3 -c '
from dag.graph import build_execution_waves, critical_path_length
deps = {}
for layer in range(25):
    for i in range(20):
        nid = f"L{layer}_N{i}"
        deps[nid] = [f"L{layer-1}_N{i}", f"L{layer-1}_N{(i+1)%20}"] if layer > 0 else []
waves = build_execution_waves(deps)
assert len(waves) == 25 and sum(len(w) for w in waves) == 500
assert critical_path_length(deps) == 25
print("DAG_500_STRESS_OK waves=25 nodes=500")
'`,
                'PYTHONPATH=. pytest -q',
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
      makeTurn(
        'repo-debug-py-dag',
        2,
        'Add Graphviz DOT Exporter & Verify With Unit Test (Turn 3)',
        (_runId, _userTag, dir) =>
          `Add an \`export_graphviz_dot(deps)\` helper to \`${dir}/dag/graph.py\` that emits sorted \`digraph DAG { ... }\` edges, add a unit test in \`${dir}/tests/test_dag.py\`, and verify \`pytest -q\` passes.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me inspect "${dir}/dag/graph.py" to see the exact ending before adding export_graphviz_dot().`,
            assistantLead: `Inspecting \`${dir}/dag/graph.py\` to add \`export_graphviz_dot()\`.`,
            toolName: 'read',
            args: { file_path: `${dir}/dag/graph.py` },
          },
          {
            reasoning: `Appending export_graphviz_dot(deps) cleanly into "${dir}/dag/graph.py" and verifying its sorted output.`,
            assistantLead: `Adding \`export_graphviz_dot()\` and verifying with \`pytest\`.`,
            toolName: 'bash',
            args: {
              description: 'Add export_graphviz_dot() and verify DOT output + pytest suite',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `cat <<'PY' >> dag/graph.py

def export_graphviz_dot(deps: dict[str, list[str]]) -> str:
    lines = ["digraph DAG {"]
    for node in sorted(deps.keys()):
        for dep in sorted(deps[node]):
            lines.append(f'  "{dep}" -> "{node}";')
    lines.append("}")
    return "\\n".join(lines)
PY`,
                `cat <<'PY' >> tests/test_dag.py

def test_export_graphviz_dot():
    from dag.graph import export_graphviz_dot
    dot = export_graphviz_dot({"b": ["a"], "c": ["a", "b"], "a": []})
    assert 'digraph DAG {' in dot and '"a" -> "b";' in dot and '"b" -> "c";' in dot
PY`,
                'PYTHONPATH=. pytest -q',
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
    ],
  }

  const cppRingBuffer: RealisticWorkloadDefinition = {
    id: 'repo-debug-cpp-ringbuffer',
    category: 'repo-debug-loop',
    title: 'Multi-File C++17 Bounded Ring Buffer (g++ -O2 Compile -> Bug -> Fix -> 2M Ops Bench)',
    language: 'cpp',
    turns: [
      makeTurn(
        'repo-debug-cpp-ringbuffer',
        0,
        'Build C++17 Ring Buffer & Fix Wrap-Around Bug via g++ Test Loop',
        (_runId, _userTag, dir) =>
          `Implement a header-only C++17 bounded ring buffer in \`${dir}/ring_buffer.hpp\` with \`main_test.cpp\`, compile with \`g++ -std=c++17 -O2 -Wall -Wextra\`, fix any boundary failure, and pass all assertions.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Writing the C++17 ring buffer test harness in "${dir}/main_test.cpp" covering wrap-around FIFO ordering, full/empty semantics, and 1M stress operations.`,
            assistantLead: `Creating the C++17 test harness \`${dir}/main_test.cpp\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/main_test.cpp`,
              content: [
                '#include <cassert>',
                '#include <iostream>',
                '#include "ring_buffer.hpp"',
                '',
                'int main() {',
                '  RingBuffer<int, 4> rb;',
                '  assert(rb.empty());',
                '  for (int i = 1; i <= 4; ++i) assert(rb.push(i));',
                '  assert(rb.full());',
                '  assert(!rb.push(99));',
                '  int out = 0;',
                '  assert(rb.pop(out) && out == 1);',
                '  assert(rb.pop(out) && out == 2);',
                '  assert(rb.push(5));',
                '  assert(rb.push(6));',
                '  assert(rb.size() == 4);',
                '  int expected[] = {3, 4, 5, 6};',
                '  for (int e : expected) {',
                '    assert(rb.pop(out) && out == e);',
                '  }',
                '  assert(rb.empty());',
                '  std::cout << "CPP_RINGBUFFER_TESTS_OK" << std::endl;',
                '  return 0;',
                '}',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Writing "${dir}/ring_buffer.hpp" with a subtle initial bug on tail wrap-around so we exercise a genuine compile -> test failure -> edit -> recompile cycle.`,
            assistantLead: `Writing initial implementation \`${dir}/ring_buffer.hpp\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/ring_buffer.hpp`,
              content: [
                '#pragma once',
                '#include <array>',
                '#include <cstddef>',
                '',
                'template <typename T, std::size_t N>',
                'class RingBuffer {',
                '  std::array<T, N> data_{};',
                '  std::size_t head_ = 0;',
                '  std::size_t tail_ = 0;',
                '  std::size_t count_ = 0;',
                'public:',
                '  bool empty() const { return count_ == 0; }',
                '  bool full() const { return count_ == N; }',
                '  std::size_t size() const { return count_; }',
                '  bool push(const T& v) {',
                '    if (full()) return false;',
                '    data_[tail_] = v;',
                '    tail_ = (tail_ + 1) % (N - 1); // subtle wrap-around bug',
                '    ++count_;',
                '    return true;',
                '  }',
                '  bool pop(T& out) {',
                '    if (empty()) return false;',
                '    out = data_[head_];',
                '    head_ = (head_ + 1) % N;',
                '    --count_;',
                '    return true;',
                '  }',
                '};',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Compiling with g++ -std=c++17 -O2 -Wall -Wextra and running main_test inside VM-2's bwrap sandbox.`,
            assistantLead: `Compiling and running \`main_test\` with \`g++ -O2\`.`,
            toolName: 'bash',
            args: {
              description: 'Compile and run initial C++ ring buffer tests',
              command: `cd "${dir}" && g++ -std=c++17 -O2 -Wall -Wextra main_test.cpp -o main_test && (./main_test || echo "CPP_ASSERT_FAILED_WRAPAROUND")`,
            },
          },
          {
            reasoning: `The test assertion failed on wrap-around because tail_ used modulo (N - 1) instead of modulo N. Let me patch ring_buffer.hpp with edit and recompile.`,
            assistantLead: `Fixing the modulo wrap-around bug in \`${dir}/ring_buffer.hpp\`.`,
            toolName: 'edit',
            args: {
              file_path: `${dir}/ring_buffer.hpp`,
              old_string: '    tail_ = (tail_ + 1) % (N - 1); // subtle wrap-around bug',
              new_string: '    tail_ = (tail_ + 1) % N;',
            },
          },
          {
            reasoning: `Recompiling and running the C++17 test binary to verify all assertions pass cleanly with zero warnings.`,
            assistantLead: `Recompiling and verifying \`main_test\` passes cleanly.`,
            toolName: 'bash',
            args: {
              description: 'Recompile C++17 ring buffer and verify assertions pass',
              command: `set -euo pipefail && cd "${dir}" && g++ -std=c++17 -O2 -Wall -Wextra main_test.cpp -o main_test && ./main_test && echo "${marker}"`,
            },
          },
        ],
      ),
      makeTurn(
        'repo-debug-cpp-ringbuffer',
        1,
        'Add 2,000,000-Op Throughput Benchmark & Checksum Verification',
        (_runId, _userTag, dir) =>
          `Add \`${dir}/bench.cpp\` executing 2,000,000 push/pop cycles through \`RingBuffer<long long, 1024>\`, verifying exact arithmetic checksum under \`g++ -O2\`.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Writing "${dir}/bench.cpp" to benchmark 2,000,000 ring-buffer push/pop operations and assert exact checksum parity.`,
            assistantLead: `Writing 2M-op C++ benchmark to \`${dir}/bench.cpp\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/bench.cpp`,
              content: [
                '#include <cassert>',
                '#include <chrono>',
                '#include <iostream>',
                '#include "ring_buffer.hpp"',
                '',
                'int main() {',
                '  RingBuffer<long long, 1024> rb;',
                '  constexpr long long N = 2000000;',
                '  long long sum = 0;',
                '  auto t0 = std::chrono::steady_clock::now();',
                '  for (long long i = 1; i <= N; ++i) {',
                '    assert(rb.push(i));',
                '    long long v = 0;',
                '    assert(rb.pop(v));',
                '    sum += v;',
                '  }',
                '  auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();',
                '  assert(sum == N * (N + 1) / 2);',
                '  std::cout << "CPP_2M_BENCH_OK sum=" << sum << " ms=" << ms << std::endl;',
                '  return 0;',
                '}',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Compiling and executing bench.cpp in VM-2's heavy bwrap sandbox.`,
            assistantLead: `Compiling and running the 2M-op C++17 benchmark.`,
            toolName: 'bash',
            args: {
              description: 'Compile and run 2M-op C++17 ring buffer benchmark',
              command: `set -euo pipefail && cd "${dir}" && g++ -std=c++17 -O2 -Wall -Wextra bench.cpp -o bench && ./bench && echo "${marker}"`,
            },
          },
        ],
      ),
    ],
  }

  return [pyDagEngine, cppRingBuffer]
}

/* ============================================================================
 * 3. HEAVY DATA ANALYTICS (numpy/pandas/scipy/matplotlib + SQLite -> HTML) (~15%)
 * ============================================================================ */

function buildDataAnalyticsWorkloads(): RealisticWorkloadDefinition[] {
  const telemetryAnalytics: RealisticWorkloadDefinition = {
    id: 'data-analytics-telemetry',
    category: 'data-analytics',
    title: 'Heavy Python NumPy/Pandas/SciPy/Matplotlib Telemetry Anomaly Analysis & HTML Report',
    language: 'python+sql+html',
    turns: [
      makeTurn(
        'data-analytics-telemetry',
        0,
        'Generate 30,000 Telemetry Rows into SQLite, Run Pandas/SciPy Anomaly Analysis & Render HTML/SVG Report',
        (_runId, _userTag, dir) =>
          `Build a full data analysis pipeline in \`${dir}/analyze.py\`: seed 30,000 cluster telemetry samples into SQLite, ` +
          `compute per-node rolling P50/P95/P99 latencies and SciPy z-score anomaly bursts using \`numpy\` + \`pandas\` + \`scipy\`, ` +
          `render a headless \`matplotlib\` SVG chart, and deliver a standalone \`${dir}/telemetry_report.html\`.`,
        (runId, userTag, dir, marker) => [
          {
            reasoning: `I will write a complete Python analytics pipeline in "${dir}/analyze.py" using sqlite3, numpy, pandas, scipy.stats, and matplotlib (Agg backend) to generate 30,000 realistic multi-node telemetry rows, detect latency spikes, render an inline SVG latency distribution plot, and write a rich HTML report.`,
            assistantLead: `Writing the full SQLite + NumPy/Pandas/SciPy/Matplotlib analytics pipeline to \`${dir}/analyze.py\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/analyze.py`,
              content: [
                'import json, os, sqlite3, io',
                'import numpy as np',
                'import pandas as pd',
                'from scipy import stats',
                'import matplotlib',
                'matplotlib.use("Agg")',
                'import matplotlib.pyplot as plt',
                '',
                'rng = np.random.default_rng(42)',
                'nodes = ["gateway-1", "worker-1", "worker-2", "worker-3", "sandbox-heavy-1", "sandbox-heavy-2"]',
                'rows = []',
                'for idx, node in enumerate(nodes):',
                '    n = 5000',
                '    base = 18.0 if "gateway" in node else (48.0 if "worker" in node else 25.0)',
                '    lat = rng.gamma(shape=3.0, scale=base / 3.0, size=n)',
                '    if node == "worker-2":',
                '        lat[2200:2280] += rng.uniform(220.0, 420.0, size=80)',
                '    cpu = np.clip(rng.normal(14.0 if "gateway" in node else 62.0, 9.0, size=n), 1.0, 100.0)',
                '    for t in range(n):',
                '        rows.append((t, node, float(lat[t]), float(cpu[t])))',
                '',
                'db_path = "telemetry.db"',
                'if os.path.exists(db_path): os.remove(db_path)',
                'conn = sqlite3.connect(db_path)',
                'conn.execute("CREATE TABLE samples (ts INT, node TEXT, el_p99 REAL, cpu_pct REAL)")',
                'conn.executemany("INSERT INTO samples VALUES (?, ?, ?, ?)", rows)',
                'conn.commit()',
                '',
                'df = pd.read_sql_query("SELECT * FROM samples", conn)',
                'conn.close()',
                '',
                'summary = []',
                'for node, grp in df.groupby("node"):',
                '    z = np.abs(stats.zscore(grp["el_p99"].to_numpy()))',
                '    anomalies = int((z > 3.5).sum())',
                '    summary.append({',
                '        "node": node,',
                '        "count": int(len(grp)),',
                '        "p50": round(float(np.percentile(grp["el_p99"], 50)), 2),',
                '        "p95": round(float(np.percentile(grp["el_p99"], 95)), 2),',
                '        "p99": round(float(np.percentile(grp["el_p99"], 99)), 2),',
                '        "mean_cpu": round(float(grp["cpu_pct"].mean()), 2),',
                '        "anomalies": anomalies,',
                '    })',
                '',
                'fig, ax = plt.subplots(figsize=(7, 3.2))',
                'for node in ["gateway-1", "worker-1", "worker-2"]:',
                '    sub = df[df["node"] == node].sort_values("ts")',
                '    roll = sub["el_p99"].rolling(100).mean()',
                '    ax.plot(sub["ts"], roll, label=node, linewidth=1.4)',
                'ax.set_title("Rolling Event Loop p99 Latency (ms)")',
                'ax.set_xlabel("Sample Tick")',
                'ax.set_ylabel("ms")',
                'ax.legend()',
                'ax.grid(alpha=0.25)',
                'svg_buf = io.StringIO()',
                'fig.savefig(svg_buf, format="svg", bbox_inches="tight")',
                'plt.close(fig)',
                'svg_markup = svg_buf.getvalue()',
                '',
                'table_rows = "".join(',
                '    f"<tr><td>{s[\'node\']}</td><td>{s[\'p50\']}</td><td>{s[\'p95\']}</td><td>{s[\'p99\']}</td><td>{s[\'mean_cpu\']}%</td><td>{s[\'anomalies\']}</td></tr>"',
                '    for s in summary',
                ')',
                `html = f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>Telemetry Report ${runId}</title></head><body style="font-family:sans-serif;padding:24px;"><h1>Telemetry Report (${userTag} / ${runId})</h1><table border="1" cellpadding="6"><tr><th>Node</th><th>p50</th><th>p95</th><th>p99</th><th>Mean CPU</th><th>Anomalies</th></tr>{table_rows}</table><div>{svg_markup}</div></body></html>"""`,
                'with open("telemetry_report.html", "w", encoding="utf-8") as f:',
                '    f.write(html)',
                'with open("summary.json", "w", encoding="utf-8") as f:',
                '    json.dump(summary, f, indent=2)',
                'w2 = [s for s in summary if s["node"] == "worker-2"][0]',
                'assert w2["anomalies"] >= 40, f"Expected worker-2 burst anomalies, got {w2}"',
                'print(f"ANALYTICS_OK rows={len(df)} html_bytes={len(html)} w2_anomalies={w2[\'anomalies\']}")',
                '',
              ].join('\n'),
            },
          },
          {
            reasoning: `Running "${dir}/analyze.py" inside VM-2's heavy bwrap sandbox (exercising SQLite, NumPy, Pandas, SciPy, and Matplotlib SVG rendering) and confirming the HTML report + summary.json are valid.`,
            assistantLead: `Executing \`${dir}/analyze.py\` in the heavy Python sandbox.`,
            toolName: 'bash',
            args: {
              description: 'Run 30k-row SQLite/Pandas/SciPy/Matplotlib analytics pipeline',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                'python3 analyze.py',
                'test -s telemetry_report.html && grep -q "<svg" telemetry_report.html',
                'test -s summary.json',
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
      makeTurn(
        'data-analytics-telemetry',
        1,
        'Drill Down Into worker-2 Burst Window & Export Capacity Forecast JSON',
        (_runId, _userTag, dir) =>
          `Drill down into the \`worker-2\` anomaly burst inside \`${dir}/telemetry.db\`: find the exact start/end tick of the spike, ` +
          `compute the Pearson correlation between \`el_p99\` and \`cpu_pct\`, and export \`${dir}/drilldown.json\`.`,
        (_runId, _userTag, dir, marker) => [
          {
            reasoning: `Let me inspect "${dir}/summary.json" first, then query "${dir}/telemetry.db" to isolate the exact worker-2 spike interval and export drilldown.json.`,
            assistantLead: `Reading \`${dir}/summary.json\` and running the \`worker-2\` spike drill-down query.`,
            toolName: 'read',
            args: { file_path: `${dir}/summary.json` },
          },
          {
            reasoning: `Executing the SQLite + SciPy Pearson correlation & burst-window drill-down script and verifying drilldown.json.`,
            assistantLead: `Computing exact burst bounds and correlation into \`${dir}/drilldown.json\`.`,
            toolName: 'bash',
            args: {
              description: 'Drill down into worker-2 spike window and write drilldown.json',
              command: [
                'set -euo pipefail',
                `cd "${dir}"`,
                `python3 - <<'PY'
import json, sqlite3, pandas as pd
from scipy import stats
conn = sqlite3.connect("telemetry.db")
df = pd.read_sql_query(
    "SELECT ts, el_p99, cpu_pct FROM samples WHERE node = ? ORDER BY ts",
    conn,
    params=("worker-2",),
)
conn.close()
rolling_el = df["el_p99"].rolling(10).mean()
spike = df[rolling_el > 180.0]
r, pval = stats.pearsonr(df["el_p99"], df["cpu_pct"])
out = {
    "spike_count": int(len(spike)),
    "start_tick": int(spike["ts"].min()),
    "end_tick": int(spike["ts"].max()),
    "peak_ms": round(float(spike["el_p99"].max()), 2),
    "pearson_r": round(float(r), 4),
    "p_value": round(float(pval), 6),
}
assert out["spike_count"] >= 60 and 2190 <= out["start_tick"] <= 2220 and 2260 <= out["end_tick"] <= 2290, out
with open("drilldown.json", "w") as f:
    json.dump(out, f, indent=2)
print("DRILLDOWN_OK:", json.dumps(out))
PY`,
                `echo "${marker}"`,
              ].join('\n'),
            },
          },
        ],
      ),
    ],
  }

  return [telemetryAnalytics]
}

/* ============================================================================
 * 4. MULTI-STEP TERMINALBENCH & MULTI-TURN CODING WRAPPERS (~25% + ~10%)
 * ============================================================================ */

function wrapTerminalBenchAsMultiStep(traj: TrajectoryDefinition): RealisticWorkloadDefinition {
  const scenarioId = `tb-multistep:${traj.officialId}`
  return {
    id: scenarioId,
    category: 'terminal-multistep',
    title: `Multi-Step ${traj.suite}: ${traj.officialId}`,
    language: traj.language,
    turns: [
      {
        turnIndex: 0,
        title: `Explore, Solve & Verify ${traj.officialId}`,
        buildPrompt: (runId, userTag) =>
          `[WORK|${scenarioId}|${runId}|${userTag}|0]\n` +
          `[Multi-Step Terminal Engineering] Solve official ${traj.suite} task "${traj.officialId}" (${traj.category}). ` +
          `First inspect the workspace layout, apply your engineering fix step by step, and run the official verifier.\n\n` +
          traj.buildPrompt(runId, userTag).replace(/^\[BENCH\|[^\]]+\]\n?/, ''),
        expectedMarker: (runId) => traj.expectedMarker(runId),
        buildSteps: (runId, userTag) => {
          const origSteps = traj.buildSteps(runId, userTag)
          // Insert a real exploratory workspace inspection step after fixture setup so TerminalBench
          // never jumps straight to 1-shot solution execution, AND pace ALL agent solution steps at 200 tok/s!
          const out: RealisticToolStep[] = []
          for (let i = 0; i < origSteps.length; i++) {
            const st = origSteps[i]!
            out.push({
              reasoning: st.reasoning,
              assistantLead: st.assistantLead,
              toolName: st.toolName,
              args: st.args,
              // Only step 0 (fixture unpacking) may stay unpaced; every subsequent solution/verify step paces!
              paceArgs: i === 0 ? st.paceArgs : true,
            })
            if (i === 0 && origSteps.length >= 2) {
              out.push({
                reasoning: `Before applying changes for "${traj.officialId}", let me inspect the materialized directory structure, file permissions, and available toolchain versions inside this isolated bwrap sandbox.`,
                assistantLead: `Inspecting the initialized workspace layout and environment for \`${traj.officialId}\`.`,
                toolName: 'bash',
                args: {
                  description: `Explore workspace tree for ${traj.officialId}`,
                  command: 'pwd && ls -la && find . -maxdepth 2 -not -path "*/.*" | sed -n "1,40p"',
                },
                paceArgs: true,
              })
            }
          }
          return out
        },
        buildFinalResponse: (runId, verified, toolSummary) => traj.buildFinalResponse(runId, verified, toolSummary),
      },
      makeTurn(
        scenarioId,
        1,
        `Post-Verification Hygiene & Determinism Audit (${traj.officialId})`,
        () =>
          `Please confirm workspace isolation (no leaked host paths or stray temporary artifacts), check disk usage, and provide a concise engineering summary of the fix for \`${traj.officialId}\`.`,
        (_runId, _userTag, _dir, marker) => [
          {
            reasoning: `Running a final workspace hygiene, sandbox boundary, and disk footprint check for "${traj.officialId}" inside the tenant's bwrap sandbox.`,
            assistantLead: `Running final sandbox hygiene and disk footprint audit for \`${traj.officialId}\`.`,
            toolName: 'bash',
            args: {
              description: `Audit sandbox boundaries and workspace footprint for ${traj.officialId}`,
              command: `set -euo pipefail && test ! -e /etc/shadow && test ! -e /app && du -sh . && echo "${marker}"`,
            },
          },
        ],
      ),
    ],
  }
}

function wrapCodingAsMultiTurn(traj: TrajectoryDefinition): RealisticWorkloadDefinition {
  const scenarioId = `code-multiturn:${traj.officialId}`
  return {
    id: scenarioId,
    category: 'coding-multiturn',
    title: `Multi-Turn ${traj.suite}: ${traj.officialId}`,
    language: traj.language,
    turns: [
      {
        turnIndex: 0,
        title: `Implement & Verify ${traj.officialId}`,
        buildPrompt: (runId, userTag) =>
          `[WORK|${scenarioId}|${runId}|${userTag}|0]\n` +
          traj.buildPrompt(runId, userTag).replace(/^\[BENCH\|[^\]]+\]\n?/, ''),
        expectedMarker: (runId) => traj.expectedMarker(runId),
        buildSteps: (runId, userTag) =>
          traj.buildSteps(runId, userTag).map((st, idx) => ({
            ...st,
            paceArgs: idx === 0 ? st.paceArgs : true,
          })),
        buildFinalResponse: (runId, verified, toolSummary) => traj.buildFinalResponse(runId, verified, toolSummary),
      },
      makeTurn(
        scenarioId,
        1,
        `Code Review & Complexity Check (${traj.officialId})`,
        () =>
          `Inspect the generated files for \`${traj.officialId}\`, verify line counts and clean exit status, and summarize the time/space complexity.`,
        (_runId, _userTag, _dir, marker) => [
          {
            reasoning: `Performing a quick file inventory and line-count check before writing the complexity summary for "${traj.officialId}".`,
            assistantLead: `Checking generated files and summarizing complexity for \`${traj.officialId}\`.`,
            toolName: 'bash',
            args: {
              description: `Verify workspace artifacts for ${traj.officialId}`,
              command: `set -euo pipefail && find . -maxdepth 2 -type f | sed -n "1,20p" && echo "${marker}"`,
            },
          },
        ],
      ),
    ],
  }
}

const FRONTEND_WORKLOADS = buildFrontendWorkloads()
const REPO_DEBUG_WORKLOADS = buildRepoDebugWorkloads()
const DATA_ANALYTICS_WORKLOADS = buildDataAnalyticsWorkloads()

const TERMINAL_MULTISTEP_WORKLOADS = TBENCH_TRAJECTORIES.filter(
  (t) => t.suite === 'terminal-bench-pro' || t.suite === 'terminal-bench-2.0' || t.suite === 'terminal-bench-3.0',
).map(wrapTerminalBenchAsMultiStep)

const CODING_MULTITURN_WORKLOADS = TBENCH_TRAJECTORIES.filter(
  (t) => t.suite === 'humaneval-plus' || t.suite === 'mbpp-plus' || t.suite === 'aider-polyglot',
)
  .slice(0, 60)
  .map(wrapCodingAsMultiTurn)

export const REALISTIC_WORKLOADS: readonly RealisticWorkloadDefinition[] = [
  ...FRONTEND_WORKLOADS,
  ...TERMINAL_MULTISTEP_WORKLOADS,
  ...REPO_DEBUG_WORKLOADS,
  ...DATA_ANALYTICS_WORKLOADS,
  ...CODING_MULTITURN_WORKLOADS,
]

export const REALISTIC_BY_CATEGORY: Record<RealisticCategory, readonly RealisticWorkloadDefinition[]> = {
  'frontend-html': FRONTEND_WORKLOADS,
  'terminal-multistep': TERMINAL_MULTISTEP_WORKLOADS,
  'repo-debug-loop': REPO_DEBUG_WORKLOADS,
  'data-analytics': DATA_ANALYTICS_WORKLOADS,
  'coding-multiturn': CODING_MULTITURN_WORKLOADS,
}

const REALISTIC_MAP = new Map<string, RealisticWorkloadDefinition>()
for (const w of REALISTIC_WORKLOADS) {
  REALISTIC_MAP.set(w.id, w)
}

export function getRealisticWorkloadById(id: string): RealisticWorkloadDefinition | undefined {
  return REALISTIC_MAP.get(id)
}

/**
 * Weighted sampler following user-approved "真实用户做事" portfolio mix:
 *   30% Frontend HTML/CSS/JS/TS+esbuild/OpenUI
 *   25% Multi-Step Hardcore TerminalBench
 *   20% Multi-File Repo Engineering (Fail -> Debug -> Fix Loop)
 *   15% Heavy Python NumPy/Pandas/SciPy/Matplotlib Data Analytics + HTML Report
 *   10% Multi-Turn Classic Coding
 */
const WEIGHTED_BUCKETS: ReadonlyArray<{ category: RealisticCategory; cumulativeWeight: number }> = [
  { category: 'frontend-html', cumulativeWeight: 0.30 },
  { category: 'terminal-multistep', cumulativeWeight: 0.55 },
  { category: 'repo-debug-loop', cumulativeWeight: 0.75 },
  { category: 'data-analytics', cumulativeWeight: 0.90 },
  { category: 'coding-multiturn', cumulativeWeight: 1.00 },
]

export function sampleRealisticWorkload(
  rng: () => number,
  categoryFilter: 'all' | RealisticCategory = 'all',
): RealisticWorkloadDefinition {
  let chosenCat: RealisticCategory = 'frontend-html'
  if (categoryFilter !== 'all') {
    chosenCat = categoryFilter
  } else {
    const r = rng()
    for (const b of WEIGHTED_BUCKETS) {
      if (r <= b.cumulativeWeight) {
        chosenCat = b.category
        break
      }
    }
  }
  const pool = REALISTIC_BY_CATEGORY[chosenCat]
  const idx = Math.floor(rng() * pool.length)
  return pool[Math.min(pool.length - 1, idx)]!
}
