# Board: `20261231-resource-isolation`

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

---

## 1. 级别与已定决策

- **任务级别**：**L2**（核心资源硬隔离不变量 + 网关 500+ 并发硬化 + 容器级真实 CPU 遥测分离 + 50u×10 全题库持续补位压测）
- **基线 Commit**：`dda77a4`
- **计划复查**：1 轮独立强模型 Review Subagent 隔离复查 + LA 8C16G 破坏性隔离证伪与 50u×10 持续补位压测验收
- **已定决策**：
  1. 严格区分 **固定受保护层（`dsh-protected.slice`）** 与 **动态弹性共享池（`dsh-elastic.slice`）**，总账 100% 零超卖：`1.6G (OS) + 4.5G (固定 5 容器) + 9.5G (弹性父池) = 15.6G`；物理核按真实 SMT 拓扑隔离：`物理核 0 (0,4)` 专供固定层 vs `物理核 1-3 (1-3,5-7)` 专供弹性池。
  2. `worker-1/2`、`sandbox-1/2` 属于“不可销毁的 HA 底座”，但资源配额归属 `dsh-elastic.slice` 与突发 `worker-3..5` 动态借还；`sandbox-1/2` 必须开启 `init: true` + `pids_limit: 512` + `oom_score_adj: +500`。
  3. 压测模式升级为 **50 用户 × 每人持续维持 10 running session**（随机错峰上线 + 随机补位抖动 + `503 Retry-After` 诚实统计并退避重试），直至将全量 960 道 `verified-native` 题库全部跑完。

---

## 2. 等用户拍板

- 无阻塞（用户已确认按默认推荐方案开工：`--drain-rounds=1` 严跑 960 题 + `503 Retry-After` 诚实统计退避重试）。

---

## 3. 进行中

- **独立 Review Round 2 复查**：Round 1 独立审查报告 `history/findings/review-round-1.md` 检出 1 P0 + 5 P1 + 6 P2，全部 12 项已完成修复并通过本地全量回归（5/5 文件、42/42 单测 + `P0-1`/`P1-4` 实跑证伪 + 全套 Compose/TS 校验），待同一独立 Reviewer Subagent Round 2 复验签发 `PASS`。
- **LA 8C16G 实机部署与破坏性证伪（待 Round 2 PASS 后执行）**：
  1. 部署 `setup-cgroups.sh` + `docker-compose.isolation.yml` + `bench.isolation.yml`
  2. 执行弹性池 OOM 隔离证伪、6 核 100% CPU 满载隔离证伪、动态扩缩容零逃逸核查
  3. 执行 `50u × 10` 全题库 960 题 `--mode=drain-pool` 持续补位压测 + 0 僵尸 `bwrap` 核查
  4. 卸载 `mock-llm` 恢复 9 容器隔离生产态并归档报告

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| R-1 | `sandbox-1/2` 线上各累积 ~795 个僵尸 `bwrap` 进程（缺 `init: true`） | 代码已修（待 LA 实机复核） | Batch 1 (`f604fe2`) 根治（`ISO-4`） |
| R-2 | `gateway-1` 与弹性池共抢 8 核且 PG 总连接峰值达 215/250 | 代码已修（待 LA 实机复核） | Batch 1 & 2 (`f604fe2`, `b8bcbab`) 根治（`ISO-1/2/3`） |
| R-3 | `/ops` 上报整机 CPU 导致 `gateway-1` 在 Worker 满载时误报 99.6% 告警 | 代码已修（待 LA 实机复核） | Batch 3 (`749d605`) + Round-1 修复根治（`ISO-5`） |
| R-4 | 若未来持续并发冲破 1,000+，单颗物理核承载全部 5 个固定容器将偏紧 | 架构边界记录 | 后续升 16 vCPU 或拆机实现 `gateway+caddy` 双活独立物理核 |
| R-5 | Review Round 1 检出 1 P0 + 5 P1 + 6 P2（见 `history/findings/review-round-1.md`） | 全部 12 项已修复并自验（待 Round 2 签发） | Round-1 Remediation Commit |

---

## 5. 完成

- 任务包初始化完成：`README.md`、`plan.md`、`board.md` 已落盘（`2026-12-31`）。
- **Batch 1 (`f604fe2`)**：`deploy/setup-cgroups.sh` + `deploy/docker-compose.isolation.yml` + `deploy/docker-compose.yml` 零超卖 / `init: true` / `oom_score_adj` / `pids_limit` + `docker-scaler.ts` 完整隔离继承 + C1 单测。
- **Batch 2 (`b8bcbab`)**：Gateway Keep-Alive `upstreamAgent` 连接池 + 剥离 hop-by-hop 头 + `backlog=1024` + `nofile=65535` + PG `max_connections=400` / Worker `PG_POOL_MAX=12` + WS `1500/20`。
- **Batch 3 (`749d605`)**：`telemetry.ts` 分离 `containerCpuPct` / `containerCpuCores` 与 `hostCpuPct` + `/api/ops/cluster` 告警去重防误报 + `/ops` 与 Prometheus 暴露。
- **Batch 4 (`73473a6`)**：`benchmarks/cluster-e2e-load.ts` 实现 `--mode=drain-pool`（50u×10 持续补位跑完 960 题 + `503 Retry-After` 退避重试 + 受保护层隔离遥测）。
- **Round-1 Remediation**：完成全部 12 项审查发现（`P0-1`、`P1-1`~`P1-5`、`P2-1`~`P2-6`）修复并通过 `pnpm run build && pnpm run typecheck && pnpm test`（42/42 全绿）及 `P0-1`/`P1-4` 实跑证伪。

---

## 6. 执行规则与安全红线

| 原则 | 本任务执行口径 | 验收证据位置 |
| :--- | :--- | :--- |
| **A2 / B1** | 6 条不变量 `ISO-1`~`ISO-6` 唯一定义在 `plan.md` | `plan.md` |
| **C1 / C3** | 改动前先写必败单测（`docker-scaler` 继承、`telemetry` cgroup CPU、Keep-Alive） | `tests/` |
| **C5 / D2** | 1 轮独立 Review Subagent 复查 + LA 8C16G 破坏性打爆弹性池证伪 | `history/findings/` + `history/evidence/` |
| **D3** | 按 Batch 1~4 小批次验证并提交，每批绿再推下一批 | Git commits |
| **安全红线** | 保留线上 `.env` / 定制 `Caddyfile` / 生产账号与 DeepSeek Key；压测完彻底卸载 `mock-llm` 并恢复 9 容器纯净生产态 | `history/evidence/` |
