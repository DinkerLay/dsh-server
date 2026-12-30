# Plan: `20261230-elastic-autoscaling`（L3 跨层弹性扩缩容与 8C16G 压测）

> 严格遵守 `dev-rules-v2.md`（总纲：正确性 + 第一性；原则 A1–A5, B1–B7, C1–C5, D1–D8, E1–E6, F1–F4）。

---

## 一、从第一性推导出的核心语义与不变量（A2 / B1 / B3）

### 1. 三个角色的本质与唯一容量模型（8C16G 单机 + 多机无缝演进）
- **底座保底（PG / Redis / Gateway / Control-Plane / Caddy）**：保留 `~1.5 vCPU / ~3 GB RAM` 与高 CPU 权重（`cpu_shares: 2048`），永远不被业务容器饿死。
- **Worker（单核事件循环 + 有状态粘性用户池）**：单机 **2（保底 HA）~ 5（单机上限）**；扩容靠新增 Worker 节点 + **仅迁空闲用户（`activeTurns === 0`）**；缩容必须先 `drain` 到零活跃后再销毁，且**绝不触碰基础 HA 节点 `worker-1/2`**。
- **Sandbox（OS 多核 `bwrap` 子进程池 + 无状态按次路由）**：单机 **2 个高可用容器（`sandbox-1` + `sandbox-2`）** + **毫秒级动态并发槽位 `maxConcurrentGlobal`（每节点 `3 ~ 12` 槽，双节点合计 `6 ~ 24` 槽）**；跨机扩展由 Prometheus `/metrics` 对接 K8s HPA / GCP MIG。
- **Gateway（无状态 L1 入口 + 过载闸门）**：单机固定 **1 个**（多机 HA 固定 ≥ 2）；保护 `scrypt` 登录突发不拖垮转发，并在全集群 Worker 同步饱和时对非管理员新建会话/发 prompt 返回明确 `503 Retry-After: 5`。

### 2. 必须永远成立的 8 条系统不变量（Invariants）
1. **INV-1（不打断活跃对话）**：`soft_rebalance_idle` 与自动缩容**绝不**在未排水状态下驱逐 `activeTurns > 0` 的用户；正在生成的 LLM 流式回复必须正常完结并落盘 PG `session_events`。
2. **INV-2（基础 HA 不可误删）**：自动缩容 `scaleDown()` 只能销毁带 `dsh.autoscaled=true` 标签的弹性容器，绝不能停止/删除 `worker-1`、`worker-2`、`sandbox-1`、`sandbox-2`。
3. **INV-3（防误扩铁律）**：当宿主机高 CPU 是由 Sandbox 满载造成、而 Worker `eventLoopP99Ms` 正常（`< 80ms`）时，**禁止**累加 Worker 扩容计数或扩容 Worker。
4. **INV-4（双向让渡 + 争抢保命优先级）**：
   - Worker 宽裕 + Sandbox 排队/高占用 → 逐步调高 Sandbox `maxConcurrentGlobal` 吃满空核；
   - Sandbox 宽裕 + Worker 持续高载 → 回收 Sandbox 槽位至基线并扩容 Worker + 温和重平衡空闲用户；
   - 两边同时争抢（宿主机 CPU ≥ 82% 或 RAM ≥ 80%）→ **先降 Sandbox 并发槽位至保底值（让命令短暂排队），再压 Worker 冷启动并发至 1，最后由 Gateway 对新请求返回 `503 Retry-After`**，死保在线对话不掉线。
5. **INV-5（Gateway 保护底线）**：过载保护 `503` 与登录突发限流 `429` 必须携带明确 `Retry-After` 与结构化错误码，且**永不拦截** `/health`、`/ops`、`/logout`、已有 WS 保活或管理员紧急运维访问。
6. **INV-6（零外网泄流压测）**：当启用 Opt-in Bench Overlay（`DSH_MOCK_LLM_URL`）时，包括后台自动起标题（`auxiliaryAutomatic`）在内的所有模型调用必须 100% 落在 Mock LLM，生产 DeepSeek Key 消耗必须为 `0`。
7. **INV-7（单源真相，禁翻译墙）**：动态决策规则只在 `apps/control-plane/src/resource-coordinator.ts` 的纯函数 `evaluateResourcePolicy` 中唯一定义；Sandbox 动态限流直接更新 `SandboxExecutionQueue` 内部唯一状态并即时 `drain()`，不维护影子队列。
8. **INV-8（可观测与显式失败）**：任何扩容、缩容、重平衡、调槽或 Docker Socket 不可用降级，必须写入结构化审计记录并带原因暴露给 `/api/ops/autoscale` 和日志，禁止静默吞错（B5）。

---

## 二、跨层契约变动清单（A5 — 必须作为 `Contract-Change:` 独立先行批次并经用户拍板）

涉及跨包公开契约变动（仅 2 个共享包，形状最小化且向后兼容）：

1. **`packages/cluster-core/src/redis-bus.ts`**
   - `ClusterControlEvent` & `ClusterControlEventInput` 新增 3 个控制事件变体：
     - `set_sandbox_limits`: `{ type: 'set_sandbox_limits'; sandboxNodeId?: string; maxConcurrentGlobal?: number; maxConcurrentPerUser?: number; reason?: string; ts: number }`
     - `set_worker_boot_limit`: `{ type: 'set_worker_boot_limit'; nodeId?: string; maxConcurrentBoots: number; reason?: string; ts: number }`
     - `soft_rebalance_idle`: `{ type: 'soft_rebalance_idle'; sourceNodeId: string; maxUsers: number; reason?: string; ts: number }`
   - `RedisClusterBus.pickLeastLoadedNode()` 评分规则升级（纳入 `eventLoopP99Ms` 与 Sandbox 队列/槽位利用率）。
   - 受影响消费方：`apps/sandbox-runner`、`apps/worker`、`apps/control-plane`、`apps/gateway`。
2. **`packages/quota/src/index.ts`**
   - `SandboxExecutionQueue` 新增公开方法：
     - `updateLimits(patch: Partial<Pick<SandboxQueueLimits, 'maxConcurrentGlobal' | 'maxConcurrentPerUser' | 'maxQueuedGlobal' | 'queueTimeoutMs'>>): SandboxQueueLimits`
   - 受影响消费方：`apps/sandbox-runner`。

> 契约锁定方式：在 Batch 0 单独提交 `Contract-Change:`，并同步产出机器契约校验测试（`tests/elastic-contracts.test.ts`）覆盖导出签名与行为不变量。

---

## 三、分块拆解、必删旧结构/旧假设清单与验收口径（D3 / A4 / E1）

严格采用 **单主线小批次串行执行**，每块均执行：**先写改前必败用例（C1）→ 改前运行证红 → 拆旧假设 + 实现 → 改后运行证绿（E1）→ 提交**。

### Block 0：`Contract-Change:` 契约先锁与改前必败基线
- **改动范围**：`packages/cluster-core/src/redis-bus.ts`、`packages/quota/src/index.ts`、新增契约/不变量回归测试。
- **必删旧假设清单**：
  - [x] 删除 `SandboxExecutionQueue` 构造后限额不可变的静态假设（新增唯一 `updateLimits()` 并立即触发 `drain()`）；
  - [x] 删除 `pickLeastLoadedNode()` 忽略 Worker `eventLoopP99Ms` 及忽略 Sandbox `sandboxQueued`/槽位利用率的单一粗算公式。
- **行为验收**：
  - `SandboxExecutionQueue.updateLimits()` 调高并发上限后，正在排队等待的 `acquire()` 必须立即放行；
  - `pickLeastLoadedNode()` 必选低 `elP99` Worker、必选无排队/低占用 Sandbox。

### Block 1：数据面动态响应（Sandbox + Worker + Gateway + Bench 辅助模型隔离）
- **改动范围**：`apps/sandbox-runner/src/server.ts`、`apps/worker/src/{user-host-manager.ts,internal-routes.ts,server.ts}`、`apps/gateway/src/server.ts`、`packages/server-plugin/src/llm-byok-bridge.ts`。
- **必删旧结构/旧假设清单**：
  - [x] 删除 `sandbox-runner` 中 `const maxConcurrentGlobal / maxConcurrentPerUser` 不可运行时调节的静态常量；
  - [x] 删除 `UserHostManager` 中 `readonly maxConcurrentBoots` 静态限制及 `drainAll()` 对 `activeTurns===0 && wsCount>0` 零宽限即刻掐断的旧逻辑；
  - [x] 删除 Bench 模式下 `auxiliaryAutomatic` 未绑定 Mock LLM 导致外泄真实 `deepseek-flash` 调用的隐式 fallback。
- **行为验收（全走真实 HTTP / WS / Redis 闭环，禁源码文本断言 C2）**：
  - Sandbox 收到 `set_sandbox_limits`（Redis 或 `POST /internal/limits`）立即更新限额、释放队列并在心跳上报 `queueWaitP95Ms`；
  - Worker `softRebalanceIdle()` 仅驱逐 `activeTurns === 0` 用户，绝不中断正在进行中的 turn；`set_worker_boot_limit` 立即生效；
  - Gateway 登录突发超限返回 `429 Retry-After: 2`；全 Worker 过载时非管理员 `POST /api/session/create|prompt` 返回 `503 Retry-After: 5`，但 `/health`、`/logout`、管理员请求不受阻；
  - Bench 模式下 `models.catalog().auxiliaryAutomatic` 指向 `openai-compatible/<mockModel>`。

### Block 2：控制面双向资源协调器、Docker 弹性扩缩容与 `/ops` + `/metrics`
- **改动范围**：新增 `apps/control-plane/src/{docker-scaler.ts,resource-coordinator.ts}`；更新 `apps/control-plane/src/{server.ts,ui.ts}`、`deploy/docker-compose.yml`。
- **必删旧结构/旧假设清单**：
  - [x] 删除 `deploy/docker-compose.yml` 中“单 Sandbox（`sandbox-1`）无高可用、业务与数据库无 CPU 权重区分”的旧拓扑，升级为 **1 Gateway + 2~5 Elastic Worker + 2 HA Sandbox + 底座高权重（`cpu_shares: 2048`）+ Sandbox 6G 内存硬顶**；
  - [x] 删除 Control-Plane 仅做被动展示、无法动态拧水龙头/扩缩容/暴露 Prometheus `/metrics` 的旧局限。
- **行为验收**：
  - 纯函数 `evaluateResourcePolicy()` 完整覆盖 4 种工况 + 防误扩守卫（纯 Sandbox 高 CPU 绝不扩 Worker）+ 冷却防抖；
  - 真实 Control-Plane 提供 `GET/PATCH/POST /api/ops/autoscale*` 与标准 Prometheus `GET /metrics`；
  - `DockerSocketNodeScaler.scaleDown()` 拒绝删除无 `dsh.autoscaled=true` 标签的基础 HA 节点。

### Block 3：独立对抗 Review（D7 / E2）→ 8C16G 实机部署与自证伪标准压测（C5）
- **独立 Review Subagent（同级强模型，读写隔离）**：
  - 在独立只读检查中核查 D7 七项清单、跑穿边界反例、把结论（强制标注「（跑）」/「（读）」）落盘至 `history/findings/review-round-1.md`。若报 P0/P1 则修完并沉淀回归用例（C5）后同会话续聊复验（上限 3 轮熔断 E4）。
- **8C16G 实机部署与 C5 自证伪压测**：
  1. 部署至 LA 8C16G（`e2-custom-8-16384`，保留 `.env` 密钥与定制 `Caddyfile`），验证 **9 容器基线健康**（含 `sandbox-1` + `sandbox-2`）；
  2. **自证伪（C5）**：先用压测/核验脚本对故意制造的 1–2 个故障条件（如错误期待标记 / 临时压低槽位观察排队）确认脚本必报失败/必捕获信号，记录到 `history/evidence/`；
  3. **正式标准压测矩阵（不打补丁）**：
     - 场景 A（对照 2C8G）：`10 用户 × 3 会话 × 2 题 = 60 会话`（200 tok/s，`--suite=all` 分层均衡抽样覆盖全 7 个可原生执行标准基准集），同时实查 PG `session_events` 全量事件落盘 & `usage_logs` 确认外网 `deepseek-official` 调用为 **0**；
     - 场景 B（高并发与自动扩 Worker 验证）：`20 用户 × 3 会话 = 60 并发活跃会话`（或更高梯度至出现扩容触发），观察 Control-Plane 自动拉起 `worker-3`（→ `worker-4`）、温和迁移空闲用户、动态调节 Sandbox 槽位与过载保护，并验证降载后优雅排水缩容；
     - 场景 C（Sandbox 突发让渡验证）：少量用户集中跑重沙盒脚本，验证 Worker 闲时自动把 Sandbox 槽位从基线往上扩；
     - 场景 D（公网 Cloudflare 链路复验）：走 `https://dsh.dongdesign.uk` 验证 TLS / WS / `/ops`；
  4. 压测结束后彻底拆除 `mock-llm` overlay、恢复干净生产环境，输出完整标准压测报告落盘到 `history/evidence/benchmark-report-8c16g.md` 及同步更新 `docs/BENCHMARK_REPORT.md`。

---

## 四、Mock 大模型 8 大官方标准数据集现状盘点（D1 如实披露）

已通过 [`benchmarks/sync-datasets.py`](../../benchmarks/sync-datasets.py) 全量拉取、实跑探针分池并做全 7 套件 C5 负对照证伪（`7/7 PASS`），生成 [`benchmarks/datasets/catalog-manifest.json`](../../benchmarks/datasets/catalog-manifest.json)、[`verified-native.json.gz`](../../benchmarks/datasets/verified-native.json.gz) 与 [`heavy-sandbox-index.json.gz`](../../benchmarks/datasets/heavy-sandbox-index.json.gz)：

- **总收录官方题目**：**2,770 题**（8 大官方开源基准集，全部带真实官方仓库 commit / release 溯源）；
- **本次压测默认抽样池（`verified-native`）**：**960 题**（跨 **7 个套件**，**100% 真沙箱写代码 + 真官方测试套件验收**，**0 题 `script-verify` 假通过**）：
  1. `terminal-bench-pro`（`alibaba/terminal-bench-pro@874af40`）：**27 / 200** `verified-native`（173 归入重沙箱索引）
  2. `terminal-bench-3.0`（`harbor-framework/terminal-bench@v3.0.0`）：**1 / 74** `verified-native`（73 归入重沙箱索引）
  3. `terminal-bench-2.0`（`harbor-framework/terminal-bench-2@2fd12b8`）：**15 / 89** `verified-native`（6 原生 `solve.sh+pytest` + 9 精编真执行 `live-exec`）
  4. `humaneval-plus`（`evalplus/humanevalplus_release@v0.1.10`）：**156 / 164** `verified-native`
  5. `mbpp-plus`（`evalplus/mbppplus_release@v0.2.0`）：**365 / 378** `verified-native`
  6. `aider-polyglot`（`Aider-AI/polyglot-benchmark@7e0611e`）：**74 / 225** `verified-native`（Python 34 + JS 40）
  7. `bigcodebench`（`bigcode/bigcodebench@v0.1.4`）：**322 / 1,140** `verified-native`
- **重沙箱预留索引池（`requires-heavy-sandbox`）**：**1,819 题**（含 `SWE-bench/SWE-bench_Verified` 全部 **500/500**、需重型 Python 科学计算/Web 库、C++/Go/Java/Rust 编译及专用 Docker 环境的题目），完整保留在 `heavy-sandbox-index.json.gz` 供后续重型沙箱直接启用。
- **速率与形态**：200 tok/s 单调时钟 SSE（`reasoning_content` + `content` + 分片 `tool_calls` + 精确 `usage`），仅在 Step 1 官方测试夹具解包时对大体积测试数据关闭限速（同时 `reasoning` / `assistantLead` 仍严格按 200 tok/s 节流），保证实测流式速率真实无失真；`deploy/Dockerfile` 已同步补齐 `jq`、`python3-numpy`、`python3-pytest`、`python3-yaml`、`sqlite3` 与探针运行时 1:1 对齐。
