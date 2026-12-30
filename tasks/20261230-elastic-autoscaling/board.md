# Board: `20261230-elastic-autoscaling`

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。未验证项绝不进入「完成」区。

---

## 1. 级别与已定决策

- **任务级别**：**L3**（跨层契约变动 + 动态弹性资源协调状态机 + 多容器拓扑升级 + 8C16G 实机压测验收）
- **基线 Commit**：`a015105`（LA VM 已升配至 `e2-custom-8-16384` 8C16G，静态 IP `34.94.211.6`，PG 实时 `session/event` 落盘 `ee31cbd` 已上线）
- **中场检查点**：Block 2 完成后由独立强模型 Review Subagent 对全部代码与双跑证据做干净上下文盲审（D7 / E2）
- **终验检查点**：LA 8C16G 实机部署 + C5 自证伪 + 全套标准压测（含 PG `session_events` 落盘与零外网 LLM 核验）+ 恢复干净生产环境
- **已定决策**：
  1. 8C16G 目标拓扑：`1 Gateway + 2~5 弹性 Worker + 2 高可用 Sandbox（每节点动态 3~12 槽，合计 6~24 槽）+ PG/Redis/Control-Plane/Caddy 底座高权重保底`。
  2. 双向动态调节逻辑：Worker 闲/Sandbox 忙 → 调大 Sandbox 并发槽位；Sandbox 闲/Worker 忙 → 回收 Sandbox 槽位并扩容 Worker + 仅迁空闲用户（`activeTurns === 0`）；两边争抢 → 优先压 Sandbox 槽位 → 压 Worker 冷启动并发 → Gateway 返回 `503 Retry-After` 保活在线会话。
  3. 压测定位：使用 **8 大官方标准基准集（2,770 题索引 / 960 题 `verified-native` 100% 真测试验收，跨 Alibaba TB-Pro、TB-3.0、TB-2.0、HumanEval+、MBPP+、Aider Polyglot、BigCodeBench；0 题 `script-verify`；另 1,819 题归档在 `heavy-sandbox-index.json.gz` 含 SWE-bench Verified 500 题）**，配合 200 tok/s 仿真推理+工具流 Mock LLM 分层均衡抽样，产出标准压测报告。
  4. 运维授权：用户明确授权 VM / `gcloud` / 生产部署直接执行，无需逐条确认命令；但绝不覆盖 `.env` 密钥与定制 `deploy/Caddyfile`，绝不清空生产库。

---

## 2. 等用户拍板

- 无阻塞（用户已批准 A5 `Contract-Change:` 与 4 块 L3 计划，正在按单主线串行推进）。

---

## 3. 进行中

- **当前状态**：Round 1 独立盲审（`history/findings/review-round-1.md`）检出的 **4 项 P0 + 6 项 P1 + 5 项 P2** 已全部修复，并将全部反例探针（Probe 1~9B）沉淀为 C5 回归用例；新增 `tsconfig.test.json` 将全部 5 个测试文件纳入 `pnpm run typecheck`，实跑 `pnpm run build && pnpm run typecheck && pnpm test` 零报错 **40/40 全绿**（日志已归档 `history/log/review-r1-fixes.log`）。正在续聊同一独立 Review Subagent 执行 **Round 2 复查（D7 / E3 / E4）**。
- **负责会话**：主会话 + 独立 Review Subagent（同一会话续聊复查，纯只读验证）
- **阻塞依赖**：待 Round 2 复查出具通过判定（`history/findings/review-round-2.md`）后再推送 GitHub 并部署 LA 8C16G 实机压测

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| L-1 | Bench 模式下后台起标题 `auxiliaryAutomatic` 会落到生产 `deepseek-official/deepseek-flash` | **已在 Round 1 整改中三层收口**：`user-host-manager` 补丁 `auxiliary-model` + `llm-byok-bridge` 接管真实 `AuxiliaryModel.select()`/`previewAutomatic` + `llm/stream` Bench 硬熔断，并经真实 Cordis + `AuxiliaryModel` 回归验证 | 待 Round 2 复查 & Block 3 实机压测核查 `usage_logs` 为 0 |
| L-2 | `deploy/docker-compose.yml` 当前只有单 Sandbox（`sandbox-1`），重启或更新会短暂中断工具调用 | **已在 Block 2 升级为 `sandbox-1` + `sandbox-2` 双活 HA + `mem_limit: 6g` + 底座 `cpu_shares: 2048`**（Round 1 整改中解除 Worker 冷启动对 `sandbox-2` 的强依赖） | 待 Block 3 LA 8C16G 部署实机验证 9 容器健康 |
| L-3 | 1,819 道依赖重型 Python 科学计算库（pandas/scipy/torch）、C++/Go/Java/Rust 编译或 SWE-bench 独立容器的官方题无法在当前轻沙箱原生通过 | 已完整归类索引至 `heavy-sandbox-index.json.gz`（含具体依赖原因） | 后续上线重型沙箱池后直接启用 |
| L-4 | LA 8C16G 上 `ee31cbd` 的 PG `session_events` 实时落盘尚未在真实多用户压测下核验行数 | 待实机验证 | Block 3 实机压测验收必查项 |

---

## 5. 完成

- 暂无（严格遵守 F4：弹性扩缩容 L3 各 Block 在未完成独立验证与证据归档前不得进入「完成」区）。

---

## 6. 执行规则与安全红线

| 原则 | 本任务执行方式 | 验收证据位置 |
| :--- | :--- | :--- |
| **A2 / B1 / B3** | 全部不变量（INV-1~8）写死在 `plan.md`，策略函数只在 `resource-coordinator.ts` 唯一定义 | `plan.md` + `resource-coordinator.ts` |
| **A4 / A3 / B7** | 每块清空对应「必删旧假设/旧结构清单」，禁止双轨或影子状态 | 各块 commit diff + D7 审计报告 |
| **A5** | Block 0 单独提交 `Contract-Change:`，拍板前不展开跨层编码 | Block 0 commit + `tests/elastic-contracts.test.ts` |
| **C1 / C2 / C3 / E1** | 每块先写行为级改前必败用例，在基线/改前 commit 跑红、在实现 commit 跑绿并留日志 | `history/log/block-*-double-run.log` |
| **D2 / D7 / E2–E5** | Block 2 完成后派发干净上下文、同级强模型独立 Review Subagent（纯只读/隔离跑测试），每条结论标「（跑）」/「（读）」，最多 3 轮熔断 | `history/findings/review-round-*.md` |
| **C5** | 8C16G 实机验收脚本必须先故意注入故障证明必红（自证伪），再无补丁重跑出正式压测报告 | `history/evidence/falsification.log` + `history/evidence/benchmark-report-8c16g.md` |
| **安全红线** | 不覆盖生产 `.env` / 定制 `Caddyfile`；不清空生产 PG；压测后必拆 `mock-llm` 并关闭 `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS`；`scaleDown` 绝不删基础 HA 容器 | 终验生产核查命令输出归档至 `history/evidence/` |
