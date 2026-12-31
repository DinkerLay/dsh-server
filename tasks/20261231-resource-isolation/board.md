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

- **`Batch 1`（进行中）**：systemd slice 硬隔离 (`deploy/setup-cgroups.sh`) + `deploy/docker-compose.yml` & `deploy/docker-compose.isolation.yml` + `docker-scaler.ts` 强制继承弹性 slice + Sandbox `init: true` & `pids_limit: 512`。
- **`Batch 2`（待开始）**：Gateway `nofile`/Keep-Alive 连接池 + PG `max_connections=400` / Worker `PG_POOL_MAX=12`。
- **`Batch 3`（待开始）**：`telemetry.ts` 分离 `containerCpuPct` vs `hostCpuPct` + `/ops` 展示修正。
- **`Batch 4`（待开始）**：`benchmarks/cluster-e2e-load.ts` 新增 `--mode=drain-pool`（50u×10 持续补位）+ 独立 Review + LA 8C16G 破坏性证伪与终验。

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| R-1 | `sandbox-1/2` 线上各累积 ~795 个僵尸 `bwrap` 进程（缺 `init: true`） | 已定位 | 本 Task Batch 1 根治（`ISO-4`） |
| R-2 | `gateway-1` 与弹性池共抢 8 核且 PG 总连接峰值达 215/250 | 已定位 | 本 Task Batch 1 & 2 根治（`ISO-1/2/3`） |
| R-3 | `/ops` 上报整机 CPU 导致 `gateway-1` 在 Worker 满载时误报 99.6% 告警 | 已定位 | 本 Task Batch 3 根治（`ISO-5`） |
| R-4 | 若未来持续并发冲破 1,000+，单颗物理核承载全部 5 个固定容器将偏紧 | 架构边界记录 | 后续升 16 vCPU 或拆机实现 `gateway+caddy` 双活独立物理核 |

---

## 5. 完成

- 任务包初始化完成：`README.md`、`plan.md`、`board.md` 已落盘（`2026-12-31`）。

---

## 6. 执行规则与安全红线

| 原则 | 本任务执行口径 | 验收证据位置 |
| :--- | :--- | :--- |
| **A2 / B1** | 6 条不变量 `ISO-1`~`ISO-6` 唯一定义在 `plan.md` | `plan.md` |
| **C1 / C3** | 改动前先写必败单测（`docker-scaler` 继承、`telemetry` cgroup CPU、Keep-Alive） | `tests/` |
| **C5 / D2** | 1 轮独立 Review Subagent 复查 + LA 8C16G 破坏性打爆弹性池证伪 | `history/findings/` + `history/evidence/` |
| **D3** | 按 Batch 1~4 小批次验证并提交，每批绿再推下一批 | Git commits |
| **安全红线** | 保留线上 `.env` / 定制 `Caddyfile` / 生产账号与 DeepSeek Key；压测完彻底卸载 `mock-llm` 并恢复 9 容器纯净生产态 | `history/evidence/` |
