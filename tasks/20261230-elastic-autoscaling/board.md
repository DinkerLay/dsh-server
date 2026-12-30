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

- **[A5 跨层契约拍板]** 请确认 [`plan.md` 第二节](./plan.md) 中的 `Contract-Change:` 范围（`ClusterControlEvent` 新增 `set_sandbox_limits` / `set_worker_boot_limit` / `soft_rebalance_idle` 3 个事件，`SandboxExecutionQueue` 新增 `updateLimits()`）：
  - 确认后即刻从 **Block 0（契约提交 + 改前必败测试）→ Block 1 → Block 2 → Block 3（独立 Review + LA 8C16G 实机 C5 自证伪 & 8 大基准集 200 tok/s 标准压测报告）** 单主线串行推进。

---

## 3. 进行中

- **当前状态**：8 大官方标准基准集（2,770 总题 / 960 `verified-native` / 1,819 `heavy-sandbox`）与 Mock LLM / 压测引擎接入正在完成本地实跑验收与提交；等待用户对第 2 节 `Contract-Change:` 拍板后立即启动弹性扩缩容 Block 0。
- **负责会话**：主会话（单主线串行）
- **阻塞依赖**：用户对第 2 节「等用户拍板」确认

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| L-1 | Bench 模式下后台起标题 `auxiliaryAutomatic` 会落到生产 `deepseek-official/deepseek-flash`（此前 60 会话消耗 464 output tokens） | 已定位（`llm-byok-bridge.ts:652`） | Block 1 修复并加回归测试 |
| L-2 | `deploy/docker-compose.yml` 当前只有单 Sandbox（`sandbox-1`），重启或更新会短暂中断工具调用 | 待处理 | Block 2 升级为 `sandbox-1` + `sandbox-2` 双活 HA |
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
