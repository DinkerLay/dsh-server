# Task Board: `20270102-unified-cgroup-mlfq-sandbox` (L2/L3 — 端到端高密度统一架构：VM-1 UserHost/Session/web_fetch + VM-2 统一 7 核三级 cgroup v2 纯内核权重 MLFQ)

> 唯一活台账，遵循 `dev-rules-v2.md` 六段结构。
> 关联 Issue：[`DinkerLay/dsh-server#4`](https://github.com/DinkerLay/dsh-server/issues/4) ｜ 开发分支：`feat/unified-cgroup-mlfq-sandbox`（基于 `origin/main@81e36a0`）

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（贯穿 VM-1 与 VM-2 全链路：`packages/server-plugin`、`apps/worker`、`apps/sandbox-runner`、`packages/cluster-core`、`apps/control-plane` 与 `deploy/docker-compose.{sandbox-vm,app-only}.yml`）。
- **硬前置约束（用户明确拍板）**：
  1. **零修改上游 DSH 源码**：严格保持 `@deepseek-ai/dsh-*` 为只读 npm 依赖，`package.json` / `pnpm-lock.yaml` 零改动，全部改造在 `dsh-server` 侧通过官方 patch / Seam / 调度层实现。
  2. **整体端到端推进**：不设割裂的“无代码开关”，针对「2 台 8C16G · 500 用户 / ~250 活跃会话 · 偏金融/研究检索 + 推演 + 轻量数据分析代码」场景，将 VM-1 内存/生命周期/工具安全与 VM-2 统一 7 核三级 MLFQ 沙盒合为一个整体交付。
  3. **三轮审计熔断后架构收敛（用户拍板方案 B）**：前三轮独立审计中 Link 1/2/4/5 均已清零 `P0/P1`，唯独 Link 3 的 `cgroup.freeze` 暂冻排队 + 跨目录 PID 迁移反复打破“每条活进程唯一持槽”不变量。按 3 轮熔断机制暂停汇报后，用户拍板采用 **方案 B（纯内核权重原地 MLFQ）**——彻底删除 `cgroup.freeze` 与 `migrateToSlice`，将 `fast` 默认槽位扩至 `32`，由 Linux CFS 以 `100:1` 权重比在 1–4ms 内动态抢占并在空闲时自动回收多核算力。
- **7 项核心设计不变量（`INV-U1..U7`）**：
  - **`INV-U1`（VM-2 统一 7 核单容器 + 两层三级 `cgroup v2` 切片树）**：`sandbox-runner-1`（`Core 0-6`, `13g`, `pids_limit: 2048`, `DSH_SANDBOX_PROFILE=unified`；原 `sandbox-light-1`/`sandbox-heavy-1` 保留于 `--profile legacy-split` 支持两步式无端口冲突回滚）；`/exec/{fast,batch,background}` 两层切片，消除扁平权重叠加与 2 核孤岛，`fast` 组权重 `1000`、`batch` 组权重 `150` 且硬封顶 `600%`（永留 ≥1 核给 `fast`）、`background` 组封顶 `150% / 2G / 256 pids`。
  - **`INV-U2`（500ms 真实 CPU 时间纯内核权重原地 MLFQ）**：新进 `fast` 叶子初始 `cpu.weight=1000`、`cpu.max=200%`；每 `250ms` 巡检 `/exec/fast/*/cpu.stat` `usage_usec`，真实 CPU 烧满 `500ms` 即原地写入 `cpu.weight=10`（100:1 CFS 优先级比）与 `cpu.max=100%`（保留满单核上限以便空闲自动吃满）。零 `cgroup.freeze`、零跨目录 PID 迁移、严格保持单槽不变量；低 CPU 休眠/I/O 等待绝不误降级。
  - **`INV-U3`（三闸门工作集准入 + 去 Bufferbloat + 硬墙钟 TTL）**：三套独立 Per-User RR 队列（`fast 32/4/Q32/15s`、`batch 8/1/Q48/30s`、`background 16/2/Q16/15s`）+ 500ms 缓存容器工作集水位准入（`memory.current - inactive_file >= 85%`、`pids.current >= 80%`、`cpu.pressure (PSI) >= 60` 且 PSI 仅背压 `batch/bg`，永不阻断 `fast`）+ 前台 `120s` / 后台 `300s` 硬墙钟 `cgroup.kill=1`。
  - **`INV-U4`（极简三类直达 + 统一路由与多机兼容）**：极简 `classifySandboxExecClass`、`SandboxStreamSpec.execClass` 全链路透传、`rankSandboxNodes` 按目标 `execClass` 车道打分统一支持 `unified` 节点并保持旧 `light`/`heavy` fail-closed 与 409 防御、`summarizeSandboxPools` 聚合 `unified` 与 `execClasses`。
  - **`INV-U5`（控制面弹性对齐 + 诚实分池 `/ops` Panel 5 + 分车道 Prometheus 指标）**：`ResourceCoordinator` 对 `unified` 节点按 `6..8..10` 动态调 `batch` 槽位并平滑支持滚动迁移；`/ops` Panel 5 拆开展示 `FAST / BATCH / BG` + `MLFQ:<demotions>↓` + `PSI` / `PID`；Prometheus 新增 `dsh_sandbox_class_{running,queued,capacity}{node,class}` 避免三车道聚合与单车道上限错配。
  - **`INV-U6`（VM-1 `UserHost` 瘦身 + 3m 离线回收 + 安全 Session 级 LRU 卸载）**：
    - `buildUserHostPatches` 禁用 9 个已审计零 RPC / 零 `provide` 插件；保留 `ui-session-status`、`file-upload`、`ui-trajectory`、`connection`；
    - 离线 0-WS / 0-Turn / 0-inFlightHttp 默认 `DSH_USER_HOST_IDLE_MS` 从 `10m` 收紧至 `3m`，高内存水位自动进一步收紧；
    - `tenant-bridge-plugin.ts` 安全 Session 级 LRU 卸载：精准匹配真实 DSH 0.4.0 `address`（`session`/`subagent`）、`agentId`+`request`、4 条 wire stream（`session.{follow,observeEvent,observeState,observeProjections}`）、`header.parentSession` 祖先链、`inbox.hasPending` 与 `phase.kind !== 'idle'`；保留 Cordis `this` receiver；`evictingSessions` 双屏障防 `session.prompt` PG 异步 TOCTOU；卸载（含部分释放抛错）必补发 `api-session/added` 冷摘要保留侧边栏。
  - **`INV-U7`（VM-1 `web_fetch` 体积/超时收紧 + 并发闸门保护）**：
    - `web-fetch-http` 收紧至 `2 MiB / 100k chars / 15s / 3 redirects`；
    - `packages/server-plugin/src/ssrf-guard.ts` 新增进程级 + 单用户公平 `WebFetchConcurrencyLimiter`（默认 `32/Worker`、`4/user`、单用户队列上限 `8`、全局队列 `64`、`10s` 超时、`AbortSignal` 取消），SSRF 校验先于排队且与 `allowPrivate` 解耦。

  - **`INV-U8`（基于 `main` 2 小时真机压测 `soak_2h_v2` 的 5 项实测缺口补齐，同步合入 PR #5）**：
    1. **429 过载与真故障错误语义分离 + 防重试风暴退避**：原生 C 代理 `apps/sandbox-runner/native/dsh-sandbox-proxy.c` 与 JS 代理 `apps/sandbox-runner/src/proxy-client.ts` 将纯 `429/503` 排队过载分离为 `dsh-sandbox-busy: Sandbox runner queue full / overloaded (...)` + `exit 75`（`EX_TEMPFAIL`），彻底消除 DSH 把 429 误报为 `SandboxUnavailableError("...Install bubblewrap...")` 且不误触发 `denialSignatures`；真宕机及混合 `[429, down]` 故障仍保留致命 `dsh-sandbox-proxy:` + `exit 126`；服务端 `computeRetryAfterMs` 随排队深度与 `w95` 动态上调至 `600..5000ms`（压力 429 下限 `2500ms`），客户端退避 `500..6000ms`（`Retry-After` 上限 `10s`）；`remote-sandbox-plugin.ts` 的 `unified` 无节点报错对齐 `mock-llm` 正则 `No online sandbox nodes available (profile=unified, ...)`。
    2. **槽位锯齿震荡根治 + 宿主机单帧毛刺防抖 + 回滚与时钟安全**：`apps/control-plane/src/resource-coordinator.ts` 启用主池/Light 独立非对称冷却（降槽 `30s` / 升槽 `60s`）+ 宽滞回死区（CPU `14%` 死区 `82% -> <68%`、RAM `10%` 死区 `80% -> <70%`、容器工作集动态 `expandContainerMemCap = Math.min(72, expandMemCap)`）、`cooldownElapsed` 防 NTP 时钟回拨假死、AppVM 中等争用 `hostContentionConsecutiveTicks=2` 连续防抖（极端 `>=90% CPU / >=92% RAM` 仍首帧即刻响应且共享主机容器本地争用与主机级争用彻底解耦）、以及 `tickOnceInner()` 对主池/Light/`set_worker_boot_limit` 各自独立 `try/catch` 并在发布失败时自动回滚冷却时间戳。
    3. **Control Plane `/api/ops/inventory` 目录扫描防 CPU 尖刺**：`apps/control-plane/src/server.ts` 的 `computeDirSizeMb` 增加 `60s` TTL 缓存（`DSH_CP_INVENTORY_CACHE_TTL_MS`）、单飞去重（`dirSizeInFlight`）、每 `200` 条 `setImmediate` 让出事件循环、根目录读取失败防 `0 MB` 缓存投毒与 `64` 键有界淘汰。
    4. **Benchmark `unified` 池观测与 `/ops` Panel 5 五维健康口径全对齐**：`packages/cluster-core/src/redis-bus.ts` 新增 `totalRejectedPressure` 并贯通 `/ops` Panel 5（`apps/control-plane/src/ui.ts`）与 `benchmarks/cluster-e2e-load.ts`；`benchmarks/long-horizon-metrics.ts` 新增严格可加、抗重启计数归零的 `computeSandboxHealthDelta`（保证 `admissionHealthPct <= execInfraHealthPct` 与 `0 <= backpressureRatePct <= 100`）；实时 `[soak]`/`[progress]` 与最终 `Sandbox Tiers` 支持 `UNIFIED` / `CLASSES[fast, batch, background]` 并在末尾节点失联时保留已观测累计计数。

    5. **显式 `run_in_background: true` 零改上游透传 + 独立静态服务后台规则**：`apps/worker/src/seams/remote-sandbox-plugin.ts` 通过 `Symbol.for('cordis.original')` 无侵入挂接 `ctx.jobs.start`（`s.kind === 'bash' || s.kind === 'pwsh'` 且 `s.attached !== true`）并经 per-host `AsyncLocalStorage` 透传 `isBackgroundJob: true` 至 `classifySandboxExecClass`（保留调用方 `this.ctx` 与 spec 原型并在卸载时干净还原）；`packages/cluster-core/src/sandbox-profile.ts` 扩展严格线性 $O(N)$ 的 `PURE_BACKGROUND_WAIT_RE` 覆盖独立 `python -m http.server`、`npx http-server/serve` 与 `watch -n 2 df -h`（排除复合命令、`$(...)`/反引号/`<(...)`/`>(...)` 与 help/version 探测）。

## 2. 等用户拍板
- 全部架构拍板、实现、5 项真机压测缺口补齐、显式 `run_in_background` 透传、全量 15 套件测试与独立盲审终审（`VERDICT: PASS — 0 P0 | 0 P1`）均已完成，已推送至 PR [`DinkerLay/dsh-server#5`](https://github.com/DinkerLay/dsh-server/pull/5) 供用户审阅与合入 `main`。

## 3. 进行中
- 无（等待用户评审并合并 PR #5）。

## 4. 遗留与已知问题
- 实机 Linux cgroup v2 容器内 250 并发双 8C16G 压测（验证真实 `memory.stat` / `cpu.stat` / `cpu.pressure` 与 5 项压测缺口修复在生产双机中的收益对比）将在合入 PR #5 后于目标两台 8C16G VM 上执行；本机已使用真实 `bubblewrap 0.9.0`、PostgreSQL 16、Redis、Cordis `LocalJobRegistry` 与模拟 cgroupfs 跑通全量 15/15 套件、138/138 用例。

## 5. 完成
- 创建跟踪 Issue [`DinkerLay/dsh-server#4`](https://github.com/DinkerLay/dsh-server/issues/4)、开发分支 `feat/unified-cgroup-mlfq-sandbox` 与 PR [`DinkerLay/dsh-server#5`](https://github.com/DinkerLay/dsh-server/pull/5)。
- 完成 C1 改前必败基线（`history/evidence/pre-fail-baseline.log`）与全五链路实现及方案 B 架构收敛（初版干净上下文审计 `VERDICT: PASS — 0 P0 / 0 P1 / 4 P2`，4 项 P2 已全部收口）。
- 对照 `main` 2 小时真机压测报告（`soak_2h_v2`）补齐实测缺口与 `run_in_background` 透传（`INV-U8`），并全部通过独立干净上下文盲审终审（所有 P0/P1 与全部 P2 均已收口并补齐回归单测，见 `history/findings/clean-context-audit-summary.md`）。
- 完成 C5 全仓构建（12 包 + C proxy）、类型检查、benchmark 严格 `tsc` 与全量 15/15 套件（138/138 用例，含真实 `bwrap` / PG 16 / Redis / `LocalJobRegistry`）全绿回归（`history/evidence/post-fix-tests.log`）。

## 6. 执行规则与安全红线
- 严格遵循 `dev-rules-v2.md`（独立 task、C1 改前必败、C5 全绿回归、独立干净上下文对抗盲审最多 3 轮、三轮熔断架构重思、绝不直接推送 `main`）。
- 零修改上游 `@deepseek-ai/dsh-*` 源码与 `mock-llm` 仓库；零破坏多租户隔离、allowlist `bwrap`、SSRF 防护与既有 `light`/`heavy` 向后兼容契约。
