# Board: `20261230-elastic-autoscaling`

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。所有移入「完成」区的条目均已完成独立复查或 LA 8C16G 实机验证并归档证据。

---

## 1. 级别与已定决策

- **任务级别**：**L3**（跨层契约变动 + 动态弹性资源协调状态机 + 多容器 HA 拓扑升级 + 8C16G 实机压测验收 + 浅色 6 图 Control Plane 升级）
- **基线 Commit**：`a015105` → **收口 Commit**：`8563ef4` + 本次报告归档提交
- **中场检查点**：独立强模型 Review Subagent 完成 Round 1（发现并整改 4 P0 / 6 P1 / 5 P2）与 Round 2 复查（**PASS：0 P0 / 0 P1、D7 7/7、INV 8/8**）
- **终验检查点**：LA 8C16G 实机部署 + C5 自证伪 + 30/60/100/200/500 并发阶梯 & 24 路 NumPy 沙盒突发弹性压测 + 公网 Cloudflare HTTPS 核验 + 恢复纯净 9 容器生产环境
- **已定决策**：
  1. 8C16G 生产拓扑：`1 Gateway + 2~5 弹性 Worker + 2 高可用 Sandbox（每节点动态 3~12 槽，合计 6~24 槽）+ PG/Redis/Control-Plane/Caddy 底座高权重（cpu_shares: 2048）保底`。
  2. 双向动态调节逻辑：Worker 闲/Sandbox 忙 → 调大 Sandbox 并发槽位（`6→12`）且 0 误扩 Worker；Sandbox 闲/Worker 忙 → 回收 Sandbox 槽位并扩容 Worker（`worker-3..5`）；两边争抢 → 优先压 Sandbox 槽位（`→3`）→ 压 Worker 冷启动并发（`→1`）→ Gateway 返回 `503 Retry-After` 保活在线会话。
  3. 压测基准：8 大官方标准基准集（2,770 题索引 / 960 题 `verified-native` 真测试验收）+ 200 tok/s 单调时钟 SSE Mock LLM。
  4. 运维红线：保留原 `.env`、定制 `deploy/Caddyfile`、生产用户与 DeepSeek Key；压测结束后彻底卸载 `mock-llm` overlay 与全部弹性压测容器。

---

## 2. 等用户拍板

- 无阻塞（全部计划项与用户追加的浅色 6 图 Control Plane、活跃用户统计列表、统一滚动条及 100/200/500 并发阶梯均已完成并上线验收）。

---

## 3. 进行中

- 无（L3 任务 `20261230-elastic-autoscaling` 与 Control Plane 浅色 6 图升级全部收口完成）。

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| L-3 | 1,819 道依赖重型 Python 科学计算库（pandas/scipy/torch）、Go/Java/Rust 编译或 SWE-bench 独立容器的官方题无法在当前轻沙箱原生通过 | 已完整归类索引至 `benchmarks/datasets/heavy-sandbox-index.json.gz` | 后续建设独立重型沙箱节点池时直接启用 |

---

## 5. 完成

- **L-5 & 压测日配额自动解除恢复**：已收紧 [`softRebalanceIdle`](../../apps/worker/src/user-host-manager.ts) 仅迁 `wsCount === 0 && activeTurns === 0` 离线预热用户（不打断在线 WS 与 `session/create → prompt` 窗口），并在 `tests/elastic-dataplane.test.ts` 新增回归验证；同步升级 `benchmarks/cluster-e2e-load.ts` 在压测期间自动临时解除并退出恢复 `dailyRequestLimit` / `dailyTokenLimit`。

- **Block 0（跨层契约 `Contract-Change:`）**：完成 Redis 控制平面新事件与心跳指标契约，`tests/elastic-contracts.test.ts` 双跑（改前红 → 改后绿）留档（`history/log/block-0-double-run.log`）。
- **Block 1（数据面动态执行器）**：Sandbox Runner 并发槽位热更新 + 滑窗 `queueWaitP95Ms` + 512 KiB `maxHeaderSize`；Worker `maxConcurrentBoots` 信号量交接 + TOCTOU 安全 `softRebalanceIdle` + 非破坏性 `drainAll`；Gateway 单 IP/全局登录 429 + 过载 503 卸压 + 管理端豁免；Bench 模式三层 INV-6 隔离（`L-1` 已闭环），`tests/elastic-dataplane.test.ts` 通过。
- **Block 2（控制面双向协调器 + Docker Socket 扩缩容 + 9 容器 HA 编排）**：`evaluateResourcePolicy` 唯一真相、`ClusterResourceCoordinator`、`DockerSocketNodeScaler`（INV-2 硬保护 + 镜像标签过滤防误克隆 + `Binds`/`Mounts`/`Healthcheck` 完整克隆）、标准 Prometheus 0.0.4 `/metrics`、`sandbox-1/2` 双活 HA（`L-2` 已闭环）、Control Plane CSRF 与登录限流，`tests/elastic-controlplane.test.ts` 通过。
- **中场独立盲审（Round 1 & Round 2）**：修复全部 4 P0 / 6 P1 / 5 P2 与 2 R2-P2，独立 Review Subagent 正式签发 PASS（`history/findings/review-round-2.md`），本地全量 `pnpm run build && pnpm run typecheck && pnpm test` **41/41 通过**。
- **Control Plane 浅色 6 图高密度升级（`8563ef4`）**：默认浅色/亮色主题 + 暗色一键切换、统一 6px 细圆角滚动条、按 30s 桶聚合的 **2×3 六张无锯齿核心图表**（Cordis/Session/WS、CPU/归一化负载、RAM/Worker RSS、EL p99/Worker 数、沙盒并发/槽位、LLM 吞吐/PG 连接）、右上角**活跃用户统计与实时列表**、修复缩容后 PG `cluster_nodes` 幽灵离线告警。
- **Block 3（LA 8C16G 实机验收、C5 自证伪、全套压测与纯净生产复原）**：
  - C5 自证伪实跑归档（`history/evidence/falsification.log`：错密 0/1 exit=1，坏代码 `AssertionError` exit=1）；
  - Scenario C 24 路重型 NumPy 沙盒突发 **24/24 通过**，槽位 `6→8→10→12→6` 动态闭环，全程 0 误扩 Worker（INV-3/INV-4 实证）；
  - 30 → 60 → 100 → 200 → 500 并发阶梯实跑完成：60 并发非配额 **57/57 (100%)** + 自动扩缩 `worker-3` 闭环 + 0 PG 幽灵行；500 并发 **457/500 (91.4%)**、峰值 463 并发 / 419 WS / 27,885 tok/s、峰值内存仅 37.6%、0 OOM；
  - `L-1`（INV-6 `deepseek-official` 增量 = `0`）与 `L-4`（PG `session_events` 实增至 `90,681` 行）线上实证通过；
  - 压测报告归档至 `history/evidence/benchmark-report-8c16g.md` 与 `docs/BENCHMARK_REPORT.md`；
  - 线上已彻底恢复为纯净 9 容器生产环境（`https://dsh.dongdesign.uk` `HTTP/2 200`、6/6 节点健康、0 告警、`mock-llm=0`、`autoscaled=0`、Worker 零测试环境变量、原有 12 账号与 2 把 DeepSeek Key 完好）。

---

## 6. 执行规则与安全红线

| 原则 | 本任务验收结果 | 验收证据位置 |
| :--- | :--- | :--- |
| **A2 / B1 / B3** | INV-1~8 全部落地并通过单测与实机验证 | `plan.md` + `resource-coordinator.ts` |
| **A4 / A3 / B7** | 双轨与幽灵节点已清零 | Round 2 审查报告 + `8563ef4` |
| **A5** | Block 0 契约独立提交并由用户拍板 | `tests/elastic-contracts.test.ts` |
| **C1 / C2 / C3 / E1** | 41/41 行为级测试全绿，含 Round 1 与 LA 实机全部回归 | `tests/*.test.ts` + `history/log/` |
| **D2 / D7 / E2–E5** | 独立 Review Subagent Round 2 正式 PASS（0 P0 / 0 P1） | `history/findings/review-round-2.md` |
| **C5** | LA 8C16G 实机双反例均以非零码显性失败 | `history/evidence/falsification.log` |
| **安全红线** | 生产 `.env` / `Caddyfile` / 账号 / DeepSeek Key 零破坏，压测容器与测试 env 100% 清除 | `history/evidence/benchmark-report-8c16g.md` |
