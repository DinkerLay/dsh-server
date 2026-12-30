# 独立对抗代码审查报告 — Round 1（`20261230-elastic-autoscaling`）

- **审查角色**：Independent Dev-Rules-V2 Reviewer（干净上下文、读写隔离 E2、零业务代码修改）
- **审查范围**：`275ee95..aa49117`
  - Block 0 (`82cc474`)：`Contract-Change: add elastic control events, queue updateLimits, and load-aware node scoring`
  - Block 1 (`fd00f6e`)：`feat(dataplane): add dynamic sandbox limits, worker soft rebalance, gateway 429/503 guards, and bench aux isolation`
  - Block 2 (`aa49117`)：`feat(control-plane): add bidirectional resource coordinator, Docker elastic scaler, Prometheus /metrics, and 2-sandbox HA compose`
  - 双跑日志：`tasks/20261230-elastic-autoscaling/history/log/block-{0,1,2}-double-run.log`
- **审查基准**：`dev-rules-v2.md`（总纲、A1–A5、B1–B7、C1–C5、D1–D8、E1–E6）+ `tasks/20261230-elastic-autoscaling/plan.md`（INV-1 ~ INV-8）
- **审查时间**：2026-12-30 UTC

---

## 一、总判定

> **总判定：❌ 不通过（暂不准许进入 LA 8C16G 实机压测）**

尽管 `pnpm run build && pnpm run typecheck && pnpm test`（5 个测试文件 39/39）当前全绿 **`（跑）`**，但对抗性代码审计与 9 组边界反例实跑证明，当前实现存在 **4 项 P0 致命缺陷** 与 **6 项 P1 高危缺陷**（另含 5 项 P2 建议改进），直接击穿 **INV-1（不打断活跃对话）**、**INV-4（争抢保命与双向让渡）**、**INV-6（零外网泄流压测）** 以及 **D7①/②/④/⑥** 验收红线。

若未经修复直接部署 LA 8C16G 压测，将必然触发：
1. **生产 DeepSeek Key 真实外泄计费**（`dsh-session-title-llm` 走 `AuxiliaryModel.select()` 而非 `modelController.catalog().auxiliaryAutomatic`）**`（跑）`**；
2. **高并发冷启动限流击穿**（`UserHostManager` 信号量在唤醒循环中不递增 `activeBoots`，一次唤醒全部排队用户）**`（跑）`**；
3. **活跃对话中途强杀**（`executeWorkerScaleDown` 30s 超时后无条件删容器 + `softRebalanceIdle` 在 `deleteUserRoute` 异步窗口中杀掉新开始的 turn）**`（跑）`**；
4. **单次沙盒排队后状态机永久锁死**（`queueWaitSamples` 永不衰减，空闲时仍永久卡死在 `sandbox_pressure`，导致弹性 Worker 永远无法缩容、`bootLimit` 无法恢复）**`（跑）`**。

### 必改 P0 / P1 总览表

| 编号 | 级别 | 涉及不变量 / 规则 | 精确位置 | 证据 | 一句话问题 |
| :--- | :---: | :--- | :--- | :---: | :--- |
| **P0-1** | **P0** | INV-6, A3, D7①② | `packages/server-plugin/src/llm-byok-bridge.ts:652-664`<br>`apps/worker/src/user-host-manager.ts:343-364` | **`（跑）`** | 只改了 UI 展示预览 `mc.catalog().auxiliaryAutomatic`，未接管真实运行时 `AuxiliaryModel.select()` / `llm/stream`，Bench 模式仍 100% 泄漏调用 `deepseek-official/deepseek-flash` |
| **P0-2** | **P0** | INV-4, C3 | `apps/worker/src/user-host-manager.ts:503-531` | **`（跑）`** | `releaseBootSlot()` 与 `setMaxConcurrentBoots()` 的 `while` 循环在同步阶段未递增 `activeBoots`，导致惊群一次性唤醒全部等待者，彻底击穿 `maxConcurrentBoots` |
| **P0-3** | **P0** | INV-1, INV-8 | `apps/control-plane/src/resource-coordinator.ts:368-401, 700-735`<br>`apps/worker/src/server.ts:308` | **`（跑）`+`（读）`** | `evaluateResourcePolicy` 允许选中 `activeAgents > 0` 的弹性 Worker 缩容，且 `executeWorkerScaleDown` 仅等 30s 后无视 `activeAgents > 0` 无条件删容器；且重复触发两次并发 `drainAll` |
| **P0-4** | **P0** | INV-1, C3 | `apps/worker/src/user-host-manager.ts:804-814, 835-860`<br>`apps/worker/src/internal-routes.ts:115` | **`（跑）`** | `softRebalanceIdle` 在 `await deleteUserRoute` 窗口存在 TOCTOU 竞态会误杀刚启动的活跃 turn；且 `maxUsers` 为 `NaN`（如 `"abc"`）时绕过上限清空整机全部空闲用户 |
| **P1-1** | **P1** | INV-4, D7④ | `apps/sandbox-runner/src/server.ts:94-112, 390-396`<br>`apps/control-plane/src/resource-coordinator.ts:197-199, 320-338` | **`（跑）`** | `queueWaitSamples` 无滑动时间窗口衰减，历史一次排队导致 `queueWaitP95Ms >= 500` 永久驻留，空闲集群永久锁死在 `sandbox_pressure`，自动缩容与 `bootLimit` 恢复彻底瘫痪 |
| **P1-2** | **P1** | INV-4, INV-8, C3 | `apps/control-plane/src/resource-coordinator.ts:214-270, 344-359, 510-550, 619-645, 742-807` | **`（跑）`** | 协调器多重竞态与状态 bug：`inFlightScaleOp` 滞后于 3 次 `await` 致并发重复扩 `worker-3`；`tickOnce` 冷启动可重入；多 Sandbox 不对称槽位卡死；争抢态每 5s 刷屏审计；冷却提前提交且失败不回滚；`updateConfig` 允许 `min > max` |
| **P1-3** | **P1** | D7②, 外部标准 | `apps/control-plane/src/resource-coordinator.ts:829-896` | **`（跑）`** | `renderPrometheusMetrics` 将 12 个 `# HELP`/`# TYPE` 集中堆砌顶部并按节点交错输出样本，违反 Prometheus 0.0.4 单组连续规范，会被严格采集器拒收 |
| **P1-4** | **P1** | INV-5, C3 | `apps/gateway/src/server.ts:105, 136-165, 585-598, 616, 645` | **`（跑）`** | 登录限流为全局单桶（无按 IP 隔离），单 IP 洪泛锁死全站登录且 >25 用户压测直接 429 报错；`/api/session/create/` 尾斜杠绕过 503 过载闸门；阈值 env 未防 `NaN`；无 Worker 503 缺 `Retry-After`/`code` |
| **P1-5** | **P1** | INV-2, INV-6, 安全 | `apps/control-plane/src/docker-scaler.ts:226-228, 278-287, 302-319, 375-379`<br>`deploy/docker-compose.yml:304` | **`（跑）`+`（读）`** | 模板同时有 `Binds` 与 `Mounts` 时静默丢弃 `Mounts`；`scaleUpWorker(NaN)` 生成 `worker-NaN`；压测扩出的弹性 Worker 拆 Bench Overlay 后残留 `DSH_MOCK_LLM_URL` & `ALLOW_PRIVATE_LLM_ENDPOINTS=true`；`control-plane` root 直挂 `docker.sock` 无 CSRF/Origin 校验 |
| **P1-6** | **P1** | D7②, C1, C2 | `tests/elastic-contracts.test.ts:16`<br>`tests/elastic-dataplane.test.ts:189-240, 498-555`<br>`tests/elastic-controlplane.test.ts:95, 252` | **`（跑）`** | 3 个新测试文件未被 `pnpm run typecheck` 覆盖，手工 `tsc --noEmit` 检出 4 处真实类型错误（含非法枚举 `'shared-pool'` 与不存在字段 `UserRecord.quota`），并存在 14 处 `as never`/`as unknown as` 假夹具（直接掩盖了 P0-1） |

---

## 二、亲手验证命令与实证记录（D1 / D2 / E2）

### 1. 基线构建、类型检查与全量测试 **`（跑）`**
- 命令：`pnpm run build && pnpm run typecheck && pnpm test`
- 结果：退出码 `0`，5 个测试文件 **39/39 通过**（耗时 28.85s）。
- 重要附带观察 **`（跑）`**：
  - `tests/cluster-v2.test.ts` 与 `tests/elastic-controlplane.test.ts` 运行过程中，默认开启的 `ClusterResourceCoordinator` 读取了真实宿主机 CPU（`98.5%` / `94.7%`），自动触发了 `[contention]` 广播 `set_sandbox_limits` 与 `set_worker_boot_limit`。
  - `package.json:14` 在 Block 2 将 `test` 改为 `vitest run --no-file-parallelism`，原因为 `tests/dsh-server.test.ts:67` 执行 `TRUNCATE ... users ... CASCADE` 污染并发跑的 `tests/elastic-controlplane.test.ts`（见 `block-2-double-run.log:222` 的 `403`）。

### 2. 边界与反例实跑结果汇总 **`（跑）`**
（均以只读内联 `tsx -e` / `node --input-type=module -e` / `tsc --noEmit` / `curl --unix-socket` 执行，执行后 `git status -sb` 为干净工作树）

| 探针 | 验证目标 | 实际输出 **`（跑）`** |
| :--- | :--- | :--- |
| **Probe 1** | `UserHostManager` 冷启动信号量并发上限（`releaseBootSlot` & `setMaxConcurrentBoots`） | `PROBE1_RELEASE_BOOT_SLOT: {"configuredMax":1,"observedPeakConcurrentBoots":4}`<br>`PROBE1_SET_MAX_BOOTS: {"configuredMax":2,"observedPeakConcurrentBoots":6}` |
| **Probe 2A** | `softRebalanceIdle` 在 `deleteUserRoute` 异步窗口遭遇新 turn 启动 | `PROBE2A_TOCTOU_RACE: {"evicted":["u-race"],"turnsAtDispose":1,"disposedWhileActive":true}` |
| **Probe 2B** | `softRebalanceIdle(Number("abc"))` 传入 `NaN`（`/internal/rebalance-idle` 同路径） | `PROBE2B_NAN_CAP_BYPASS: {"inputMaxUsers":"abc->NaN","evictedCount":5,"evictedNaN":["u5","u4","u3","u2","u1"]}` |
| **Probe 3** | 真实 `@deepseek-ai/dsh-auxiliary-model` + `installLlmByokBridge` 在 `DSH_MOCK_LLM_URL` 下解析 `session-title` | `PROBE3_REAL_AUX_MODEL_RESOLVE: {"DSH_MOCK_LLM_URL":"http://mock-llm:4900/v1","primaryModel":{"provider":"openai-compatible","model":"tbench-replay-v1"},"actualResolvedAuxiliaryRoute":{"provider":"deepseek-official","model":"deepseek-flash"},"leakedToDeepseekOfficial":true}` |
| **Probe 4A** | `evaluateResourcePolicy` 对有活跃会话的 `worker-3` 缩容判定 | `PROBE4A_SCALEDOWN_ACTIVE_WORKER: {"scaleWorker":"down","drainTargetNodeId":"worker-3","victimActiveAgents":2}` |
| **Probe 4B** | 空闲集群携带历史 `queueWaitP95Ms=600` 连续 4 tick 策略演化 | 4/4 tick 全为 `{"regime":"sandbox_pressure","scaleWorker":"none","sandboxTargetGlobal":8,"workerBootLimit":null,"lowWorkerTicks":0}` |
| **Probe 4C** | 双 Sandbox 不对称槽位（`sandbox-1=6, sandbox-2=3`）在空闲态能否收敛 | `PROBE4C_ASYMMETRIC_SBX: {"regime":"balanced","sandboxTargetGlobal":null,"sbx1":6,"sbx2":3}` |
| **Probe 4D** | `contention` 已收敛到 `3` 槽 + `bootLimit=1` 后是否仍发控制事件 | `PROBE4D_CONTENTION_SPAM: {"regime":"contention","sandboxTargetGlobal":3,"workerBootLimit":1}` |
| **Probe 4E** | `updateConfig({ minWorkers: 5, sandboxMinSlots: 10 })` 跨字段边界 | `PROBE4E_INVALID_BOUNDS: {"minWorkers":5,"maxWorkers":3,"sandboxMinSlots":10,"sandboxBaseSlots":6}` |
| **Probe 4F** | `DockerSocketNodeScaler.scaleUpWorker(Number.NaN)` | `PROBE4F_DOCKER_NAN_INDEX: {"ok":false,"nodeId":"worker-NaN",...}` |
| **Probe 5** | `renderPrometheusMetrics` 真实多节点输出结构 | 12 组 `# HELP`/`# TYPE` 连续输出后样本按节点交错输出 |
| **Probe 6A** | 并发双调 `manualScaleWorker("up")` | `PROBE6A_CONCURRENT_SCALEUP_RACE: {"scaleUpCalls":[3,3],"r1":{"ok":true,"nodeId":"worker-3"},"r2":{"ok":true,"nodeId":"worker-3"}}` |
| **Probe 6B** | 冷启动并发双调 `tickOnce()` | `PROBE6B_TICK_REENTRANCY: {"concurrentTickCalls":2,"observedListLiveNodesCalls":2}` |
| **Probe 7** | Mock Unix Socket 实测 `DockerSocketNodeScaler.scaleUpWorker(3)` 请求体 | `droppedTemplateMountsWhenBindsPresent: true, hasHealthcheck: false, inheritedMockUrl: "DSH_MOCK_LLM_URL=http://mock-llm:4900/v1"` |
| **Probe 8** | `tsc --noEmit` 实测 3 个新增测试文件 | 4 处编译错误：`tenancyMode: 'shared-pool'`、`resource-coordinator` 无重叠类型强转、`UserRecord.quota` 不存在（×2） |
| **Probe 9A/9B** | 实起 built Gateway 实测单 IP 耗尽登录配额 & 尾斜杠绕过 503 | `PROBE9A_GLOBAL_LOGIN_STARVATION: {"attacker1":200,"attacker2":200,"innocentOtherIp":429}`<br>`PROBE9B_LOADSHED_TRAILING_SLASH: {"normalCreate":503,"trailingSlashCreate":200}` |
| **Docker 实测** | 本地 Docker Engine `29.10.0` (API `1.57`, min `1.40`) 无版本前缀接口兼容性 | `GET /_ping -> HTTP 200 OK`；`GET /containers/json?all=1 -> HTTP 200` |

---

## 三、D7 七项核查清单逐项判定

| 清单项 | 判定 | 证据 | 审计结论 |
| :--- | :---: | :---: | :--- |
| **⓪ 阶段架构目标与必删旧结构是否已物理消失** | **❌ 不通过** | **`（跑）`+`（读）`** | Block 0/2 的静态队列限制、粗略节点评分、单 Sandbox 编排已清除 **`（读）`**；但 Block 1 清单中「删除 Bench 模式下 `auxiliaryAutomatic` 未绑定 Mock LLM 导致外泄真实 `deepseek-flash` 调用的隐式 fallback」**并未在真实运行时清除**，真实 `AuxiliaryModel` 的默认 `candidates` 仍为 `deepseek-official/deepseek-flash` **`（跑）`**。 |
| **① 真实修改点定位、主链路接入与旧冗余清除（A3）** | **❌ 不通过** | **`（跑）`+`（读）`** | **P0-1** 是典型的未定位真实运行路径（A3 违背）：仅修改了 UI 预览接口 `modelController.catalog().auxiliaryAutomatic`，完全漏掉真实运行主链路 `dsh-session-title-llm -> AuxiliaryModel.select()`。其余主链路（Sandbox 队列更新、Worker 控制事件、Control-Plane 定时循环、Compose 9 容器拓扑）已接入主链路 **`（读）`**。 |
| **② 真实类型与跨边界校验（禁用伪造字段 / `as unknown as` 假夹具）** | **❌ 不通过** | **`（跑）`** | 实跑 `tsc --noEmit`（Probe 8）检出 4 处真实类型错误（`tests/elastic-contracts.test.ts:16` 伪造枚举 `'shared-pool'`；`tests/elastic-dataplane.test.ts:541,553` 引用不存在的 `UserRecord.quota`）；`tests/elastic-dataplane.test.ts` 含 14 处 `as never`/`as unknown as`，其中 `stubCtx as never` 伪造了不含 `AuxiliaryModel` 的假上下文，直接造成假绿；Prometheus 输出未通过 0.0.4 格式校验（Probe 5）**`（跑）`**。 |
| **③ 单一真相与分层边界（B1 / B7 / INV-7）** | **✅ 通过（局部存瑕）** | **`（读）`** | 双向资源决策唯一定义于 `apps/control-plane/src/resource-coordinator.ts` 的纯函数 `evaluateResourcePolicy`，Sandbox 动态限流直接更新 `SandboxExecutionQueue` 内部状态并触发 `drain()`，无影子队列和双向翻译墙 **`（读）`**。（注：`redis-bus.ts:264` 与 `resource-coordinator.ts:112` 读取 Sandbox limit 的 metadata 路径略有差异，归入 P2-3。） |
| **④ 端到端状态与失败路径（C3 / B5）** | **❌ 不通过** | **`（跑）`** | 多条核心状态与失败路径存在严重缺陷：`UserHostManager` 并发冷启动信号量惊群（P0-2）、`softRebalanceIdle` 异步窗口误杀活跃 turn 与 `NaN` 上限失效（P0-4）、`executeWorkerScaleDown` 排水超时强杀活跃容器（P0-3）、`queueWaitSamples` 永不衰减锁死状态机（P1-1）、`inFlightScaleOp` / `tickOnce` 并发重入与冷却提前提交（P1-2）、`/internal/limits` 与 `/internal/boot-limit` 对非法输入静默返回 `200 ok: true`（P2-1）**`（跑）`**。 |
| **⑤ 职责拆分与代码分布合理性** | **✅ 通过** | **`（读）`** | 包/应用分层清晰：`cluster-core` 负责事件契约与负载评分，`quota` 负责信号量队列，`sandbox-runner`/`worker`/`gateway` 负责数据面执行，`control-plane` 拆分为 `docker-scaler.ts`（容器操作）与 `resource-coordinator.ts`（纯策略 + 编排器 + Prometheus 渲染），模块边界清晰，无跨层循环依赖 **`（读）`**。 |
| **⑥ 逐条诚实的旧失败 / 变异失败与新通过证据（C1 / E1）** | **❌ 不通过** | **`（读）`+`（跑）`** | 三份 `block-{0,1,2}-double-run.log` 诚实记录了改前基线失败（含 Block 2 暴露出的平行跑 403 问题与改串行后的 39/39 全绿）**`（读）`**；但 Block 1 的改前/改后测试在关键不变量上未覆盖真实路径与并发反例（Test 4 仅验证假 stub `mc.catalog()`、Test 2 未测试并发 `acquireBootSlot` 与 `softRebalanceIdle` 竞态）、Block 2 未测试 `scaleUpWorker` 和活跃节点缩容排水超时路径，因此当前双跑证据不足以支撑 INV-1 / INV-4 / INV-6 的真实性声明 **`（跑）`**。 |

---

## 四、8 条系统不变量（INV-1 ~ INV-8）逐条核验

| 不变量 | 核验判定 | 证据 | 核验说明 |
| :--- | :---: | :---: | :--- |
| **INV-1（不打断活跃对话）** | **❌ 违反** | **`（跑）`** | (1) `evaluateResourcePolicy` 选中 `activeAgents=2` 的 `worker-3` 缩容（Probe 4A），`executeWorkerScaleDown` 等待 30s 后无视 `activeAgents > 0` 无条件删容器（P0-3）；(2) `softRebalanceIdle` 在 `await deleteUserRoute` 期间新 turn 启动仍继续 `dispose()` 强杀（Probe 2A，P0-4）。 |
| **INV-2（基础 HA 不可误删）** | **✅ 满足（含一处边界风险）** | **`（跑）`+`（读）`** | `DockerSocketNodeScaler.scaleDownWorker` 对 `PROTECTED_BASE_NODES`（含 `worker-1/2`, `sandbox-1/2`, `gateway-1`, `control-plane-1`）、非 `^worker-\d+$` 命名及缺失 `dsh.autoscaled=true` 标签均硬拒绝，且现有单元测试与源码双核验成立 **`（跑）`+`（读）`**。（P1-5 提示 `all.find` 在重名未打标容器与打标容器并存时应优先按标签精确匹配。） |
| **INV-3（防误扩铁律）** | **✅ 满足** | **`（跑）`+`（读）`** | `evaluateResourcePolicy:220-232` 在宿主机高 CPU 且 `!workerGenuinelyBusy` 时将 `highWorkerTicks` 归零、返回 `scaleWorker: 'none'` 并优先压低 Sandbox 槽位和 `bootLimit=1`，经 `elastic-controlplane.test.ts` 与源码核验成立 **`（跑）`+`（读）`**。 |
| **INV-4（双向让渡 + 争抢保命优先级）** | **❌ 违反** | **`（跑）`** | 策略层 4 工况框架存在，但执行层与状态机存在两处致命失效：(1) 争抢态压 `workerBootLimit=1` 时，`UserHostManager` 信号量惊群唤醒全部冷启动等待者（Probe 1，P0-2）；(2) 一次沙盒排队后 `queueWaitSamples` 永不衰减，导致空闲集群永久锁死在 `sandbox_pressure`，既无法回收 Sandbox 槽位、也无法恢复 `bootLimit` 或缩容弹性 Worker（Probe 4B，P1-1）；(3) 双 Sandbox 槽位不对称时无法在 `balanced` 收敛（Probe 4C，P1-2）。 |
| **INV-5（Gateway 保护底线）** | **⚠️ 部分满足** | **`（跑）`+`（读）`** | `/health`、`/ops`、`/logout`、WS Upgrade、Admin `POST /api/session/create|prompt` 均正确绕过 503 过载闸门 **`（跑）`+`（读）`**；但存在三处缺陷：(1) 登录 429 为全局桶，单 IP 洪泛锁死全站正常用户及 `/login` 入口（Probe 9A）；(2) `POST /api/session/create/` 尾斜杠绕过 503（Probe 9B）；(3) 所有 Worker 不可用时 `apps/gateway/src/server.ts:645` 返回 503 未带 `Retry-After` 和结构化 `code` **`（读）`**。 |
| **INV-6（零外网泄流压测）** | **❌ 违反** | **`（跑）`** | 真实 `@deepseek-ai/dsh-auxiliary-model` 在 `DSH_MOCK_LLM_URL` 激活时仍将 `session-title` 解析为 `deepseek-official/deepseek-flash`（Probe 3，P0-1）；此外压测扩出的弹性 `worker-3..5` 拆 Bench Overlay 后若未清理会残留 `DSH_MOCK_LLM_URL` 与 `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS=true`（P1-5）。 |
| **INV-7（单源真相，禁翻译墙）** | **✅ 满足** | **`（读）`** | 决策规则唯一收口于 `evaluateResourcePolicy`，Sandbox 限流直接更新 `SandboxExecutionQueue` 并即时 `drain()`，无影子队列 **`（读）`**。 |
| **INV-8（可观测与显式失败）** | **⚠️ 部分满足** | **`（跑）`+`（读）`** | Docker Socket 缺失时显式降级上报、主要动作写入 `recentActions` 与 PG `audit_logs` **`（跑）`+`（读）`**；但存在三处扣分：(1) `contention` 态每 5s 重复刷审计将 `recentActions`（上限 50）洗空（Probe 4D，P1-2）；(2) `/metrics` 格式不合规（Probe 5，P1-3）；(3) `/internal/limits`、`/internal/boot-limit`、`updateConfig` 对非法/不支持字段静默忽略返回 `200 ok: true`（P1-2, P2-1）。 |

---

## 五、分严重度缺陷详细清单（P0 / P1 / P2）

### P0（阻塞上线与压测，必须全部修复并沉淀 C5 回归用例）

#### P0-1：Bench 模式 `auxiliaryAutomatic` 未接管真实运行时路径，`session-title-llm` 仍泄漏调用生产 `deepseek-official/deepseek-flash`（违反 INV-6 / A3 / D7①）
- **证据**：**`（读）` + `（跑）`**
- **位置**：
  - `packages/server-plugin/src/llm-byok-bridge.ts:652-664`
  - `apps/worker/src/user-host-manager.ts:343-364`
  - `tests/elastic-dataplane.test.ts:473-566`
- **根因**：
  - 核查上游真实源码 `@deepseek-ai/dsh-api-settings-controller/lib/index.js`、`@deepseek-ai/dsh-session-title-llm/lib/index.js:118-192` 与 `@deepseek-ai/dsh-auxiliary-model/lib/index.js:118-131, 257-290` **`（读）`**：
    - `modelController.catalog().auxiliaryAutomatic` 仅调用 `auxiliary.previewAutomatic(...)` 供前端设置页展示，**不会被任何后台推理任务读取**；
    - 后台自动起标题的真实调用链为 `executeSessionTitleLlm() -> AuxiliaryModel.bindSlot('session-title') -> AuxiliaryModel.select()`，遍历 `AuxiliaryModel.config.candidates`（写死默认 `[{ provider: 'deepseek-account', model: 'deepseek-flash' }, { provider: 'deepseek-official', model: 'deepseek-flash' }]`）并调用 `ctx.llm.isModelInCatalog(provider, model)`。
  - 在生产 8C16G 环境中，PG 平台密钥池里同时存在真实 `deepseek` Key 与临时 `openai-compatible` Mock Key，`isModelInCatalog('deepseek-official', 'deepseek-flash')` 返回 `true`，因此后台起标题 100% 路由至 `deepseek-official/deepseek-flash` 并走公网消耗真实 DeepSeek Key。
- **复现 / 触发路径**：
  - 实跑 Probe 3：在真实 `Context` 上挂载真实 `AuxiliaryModel`（默认配置）与 `installLlmByokBridge`，设置 `DSH_MOCK_LLM_URL=http://mock-llm:4900/v1`，调用 `slot.resolve({ provider: 'openai-compatible', model: 'tbench-replay-v1' })`，实测返回 `{"provider":"deepseek-official","model":"deepseek-flash"}`（`leakedToDeepseekOfficial: true`）**`（跑）`**。
- **建议修法**：
  1. 在 `apps/worker/src/user-host-manager.ts:343-364` 的 `DSH_MOCK_LLM_URL` 分支同时追加 `patchPluginConfig('auxiliary-model', { model: { provider: 'openai-compatible', model: mockModel }, candidates: [{ provider: 'openai-compatible', model: mockModel }] })`（对应 `dsh-base/cordis.patch.yml` 中 `id: auxiliary-model`）；
  2. 在 `packages/server-plugin/src/llm-byok-bridge.ts:708` 的 `llm/stream` 拦截器增加 Bench 模式硬熔断防线：当 `process.env.DSH_MOCK_LLM_URL?.trim()` 非空时，若 `options?.provider !== 'openai-compatible'` 直接拦截返回 `FORBIDDEN` 错误（绝不允许任何未知插件外泄调用真实公网 LLM）；同时确保非 Bench 生产环境（`DSH_MOCK_LLM_URL` 未设置）零影响；
  3. 同步修正 `llm-byok-bridge.ts:665-673` 对 `base.auxiliaryAutomatic === 'primary'`（字符串而非对象）的类型兼容；
  4. 在 `tests/elastic-dataplane.test.ts` 中替换 `stubCtx as never`，用真实 `AuxiliaryModel` + `llm/stream` 补写 C5 回归用例。

---

#### P0-2：`UserHostManager` 冷启动并发信号量存在惊群过度唤醒，`maxConcurrentBoots` 限流完全失效（违反 INV-4）
- **证据**：**`（读）` + `（跑）`**
- **位置**：`apps/worker/src/user-host-manager.ts:503-531`
- **根因**：
  ```ts
  // apps/worker/src/user-host-manager.ts:506-530
  while (this.activeBoots < this.maxConcurrentBoots && this.bootWaiters.length > 0) {
    const wake = this.bootWaiters.shift()
    if (wake) wake() // <--- 仅 schedule 微任务，this.activeBoots 未递增！
  }
  ...
  private async acquireBootSlot(): Promise<void> {
    if (this.activeBoots < this.maxConcurrentBoots) { this.activeBoots++; return }
    await new Promise<void>((resolve) => { this.bootWaiters.push(resolve) })
    this.activeBoots++ // <--- 微任务恢复时才 ++，已晚！
  }
  ```
  `releaseBootSlot()`（Block 1 新改的 `while` 循环）和 `setMaxConcurrentBoots()` 在同步循环中唤醒 `bootWaiters` 时未提前递增 `this.activeBoots`，导致循环条件在整个队列排空前恒为 `true`，一次把队列中**全部等待者**同时唤醒。
- **复现 / 触发路径**：
  - 实跑 Probe 1 **`（跑）`**：
    - `maxConcurrentBoots=1` 下 5 个并发 `acquire()`，第 1 个完成后其余 4 个同时启动，峰值并发达 **`4`**；
    - `maxConcurrentBoots` 从 `1` 升至 `2`（1 运行 + 5 排队），其余 5 个被瞬间全部唤醒，峰值并发达 **`6`**。
  - 在 8C16G 压测争抢工况（Regime 1 将 `workerBootLimit` 压到 `1`）下，第一个冷启动完成后剩余全部排队用户会在同一 tick 瞬间并发 boot Cordis 容器，引发事件循环假死与 OOM。
- **建议修法**：
  - 改为同步移交槽位所有权：在 `setMaxConcurrentBoots()` 和 `releaseBootSlot()` 的 `while` 循环中先执行 `this.activeBoots++` 再调用 `wake()`，并删除 `acquireBootSlot()` 中 `await new Promise(...)` 之后的 `this.activeBoots++`（同步抽取出私有 `drainBootWaiters()` 复用）。
  - 补充 C5 回归用例验证高并发下峰值并发严格 `<= maxConcurrentBoots`（含动态调高/调低全路径）。

---

#### P0-3：自动缩容 `executeWorkerScaleDown` 排水超时后无视活跃对话强杀容器，且 `evaluateResourcePolicy` 允许选中仍有 `activeAgents > 0` 的节点缩容（违反 INV-1 / INV-8）
- **证据**：**`（读）` + `（跑）`**
- **位置**：
  - `apps/control-plane/src/resource-coordinator.ts:368-401`
  - `apps/control-plane/src/resource-coordinator.ts:700-735`
  - `apps/worker/src/server.ts:308, 368-371`
  - `apps/worker/src/internal-routes.ts:78-89`
- **根因**：
  1. `evaluateResourcePolicy:372` 允许 `totalAgents <= config.minWorkers * 2`（最多 4 个活跃对话），选择 `victim`（line 384-386）只按 `activeAgents` 排序，未要求 `victim.activeAgents === 0`；
  2. `executeWorkerScaleDown:717-724` 仅等待 30s（远低于单轮 coding agent turn 的 45–120s 耗时，也低于 Worker 侧 `drainAll(60_000)` 的 60s 宽限），**30s 到期后没有任何 `activeAgents === 0` 校验，直接执行 `scaler.scaleDownWorker(targetNodeId)` 停删容器**；
  3. `executeWorkerScaleDown:707-714` 同时通过 Redis `drain_node` 和直连 HTTP `POST /internal/drain` 通知 Worker，导致 Worker 并发执行两次 `userHostManager.drainAll(60_000)`（无单飞防重入）；
  4. Worker 在 `nodeStatus === 'draining'` 期间，`apps/worker/src/server.ts:308` 与 `UserHostManager.acquire()` 均未拦截新用户接入（Gateway 在 5s 心跳刷新前仍可能路由请求到正在排水的 Worker 并重新创建 `UserHost`）。
- **复现 / 触发路径**：
  - 实跑 Probe 4A **`（跑）`**：`worker-1/2` 空闲、`worker-3` 有 `activeAgents: 2, activeUsers: 2`，连续 2 tick 后策略返回 `{"scaleWorker":"down","drainTargetNodeId":"worker-3","victimActiveAgents":2}`；随后 `executeWorkerScaleDown` 等待 30s 后若 2 个长 turn 未结束，直接 `stop + DELETE` 物理销毁 `worker-3`。
- **建议修法**：
  1. `evaluateResourcePolicy` 中自动缩容候选优先仅选 `activeAgents === 0` 的弹性 Worker（或仅当 `autoscaledOnline` 中存在 `activeAgents === 0` 的节点才触发自动缩容）；
  2. `executeWorkerScaleDown` 在排水等待循环结束后必须**二次确认**目标节点 `activeAgents === 0`（最好直接探活 `GET /internal/status` 消除 5s Redis 心跳延迟）；若超时后仍有活跃 turn（`activeAgents > 0`），**必须中止删容器**，发 `resume_node` 恢复在线状态，并记录 `ok: false` 的显式审计（INV-1 + INV-8）；
  3. `UserHostManager.drainAll()` 加单飞互斥（已在 drain 时复用同一 promise），且在 Worker `nodeStatus === 'draining'` 且用户未加载时返回 `503` 让 Gateway 立即 failover 至在线 Worker。

---

#### P0-4：`UserHostManager.softRebalanceIdle` 存在异步窗口 TOCTOU 竞态误杀活跃 turn，且 `maxUsers=NaN` 绕过上限清空全部用户（违反 INV-1）
- **证据**：**`（读）` + `（跑）`**
- **位置**：
  - `apps/worker/src/user-host-manager.ts:804-814, 835-860`
  - `apps/worker/src/internal-routes.ts:113-123`
- **根因**：
  1. `softRebalanceIdle:850` 检查 `host.activeTurns > 0` 后调用 `await this.evict(host.userId, true)`；`evict:807` 先 `await this.opts.bus.deleteUserRoute(userId)` 产生网络异步间隙。由于 `this.hosts` 与用户已连接的 WS 均未摘除，此间隙内到达的 `session.prompt` 会将 `activeTurns` 置为 `1`，而 `deleteUserRoute` 返回后 line 812 无条件 `await inst.dispose()`，当场中断活跃流式对话（同时若删除了 Redis 路由却未 dispose，又会造成跨 Worker 脑裂）；
  2. `softRebalanceIdle:836` 计算 `const cap = Math.max(0, Math.floor(maxUsers))` 与 `internal-routes.ts:115` 计算 `Math.max(0, Math.min(50, Math.floor(Number(body.maxUsers ?? 2))))` 均未检查 `Number.isFinite`：当传入非数字字符串（如 `{ "maxUsers": "abc" }`）或 `NaN` 时 `cap` 为 `NaN`，`cap === 0` 为 `false` 且 `evicted.length >= NaN` 恒为 `false`，上限完全失效。
- **复现 / 触发路径**：
  - 实跑 Probe 2A **`（跑）`**：`{"evicted":["u-race"],"turnsAtDispose":1,"disposedWhileActive":true}`；
  - 实跑 Probe 2B **`（跑）`**：传入 `"abc" -> NaN`，预期拒收或驱逐 0 个，实际驱逐全部 5/5 用户 `["u5","u4","u3","u2","u1"]`。
- **建议修法**：
  1. `softRebalanceIdle` 入口校验 `if (!Number.isFinite(maxUsers)) return []`（同时 `internal-routes.ts:115` 对非法 `maxUsers` 返回 `400`）；
  2. 调整空闲驱逐顺序消除 TOCTOU 与脑裂：同步确认 `host.activeTurns === 0` 后，**立刻同步从 `this.hosts.delete(userId)` 摘除**并调用 `inst.dispose()`（先关闭 WS 与 flush/release PG `owner_fence`，再删除 Redis 路由），全程无「检查 `activeTurns === 0` → 异步 `await` → 再 `dispose`」的漏洞窗口。

---

### P1（高严重度缺陷，必须修复后再进 8C16G 实机压测）

#### P1-1：`sandbox-runner` `queueWaitSamples` 无滑动时间窗口衰减，历史一次排队后永久锁死协调器于 `sandbox_pressure` 态（违反 INV-4）
- **证据**：**`（读）` + `（跑）`**
- **位置**：
  - `apps/sandbox-runner/src/server.ts:94-112, 390-396`
  - `apps/control-plane/src/resource-coordinator.ts:197-199, 320-338`
- **根因**：
  - `queueWaitSamples` 只按固定条数 `100` 裁剪、永不过期（包含超时 30000ms 的失败样本）。突发结束后即使 `running === 0 && queued === 0`，`getQueueWaitP95Ms()` 依然永久返回 `>= 500`；
  - `evaluateResourcePolicy:197-199` 中 `sandboxNeedsMoreSlots` 将 `maxSandboxQueueWaitP95Ms >= 500` 独立作为 `||` 条件且不要求当前有运行或排队任务，同时 Regime 3 排在 Regime 4 之前，导致每 tick 永久落入 `sandbox_pressure`：空闲时把 Sandbox 槽位升满至 12、`lowWorkerTicks` 每 tick 被重置为 `0`（自动缩容永久失效）、`workerBootLimit` 永远无法恢复。
- **复现 / 触发路径**：
  - 实跑 Probe 4B **`（跑）`**：100% 空闲集群（3 Worker + 1 Sandbox，`running=0, queued=0`）仅带历史 `queueWaitP95Ms: 600`，连续 4 tick 全部输出 `regime: "sandbox_pressure", sandboxTargetGlobal: 8, workerBootLimit: null, lowWorkerTicks: 0`。
- **建议修法**：
  1. `sandbox-runner` 改为存储 `{ ts: number; waitMs: number }`，在 `getQueueWaitP95Ms()` 与 `recordQueueWait()` 中剔除超过 60s（可配）的过期样本；
  2. `evaluateResourcePolicy:199` 改为 `(totalSandboxQueued > 0 || maxSandboxUtil >= 0.7 || ((totalSandboxRunning > 0 || totalSandboxQueued > 0) && maxSandboxQueueWaitP95Ms >= 500))`。

---

#### P1-2：`ClusterResourceCoordinator` 多重并发竞态、状态机卡死与配置越界
- **证据**：**`（读）` + `（跑）`**
- **位置**：`apps/control-plane/src/resource-coordinator.ts:214-270, 344-359, 510-550, 592-645, 742-807`
- **具体子问题**：
  1. **`inFlightScaleOp` 锁置位过晚（并发双扩同一节点）** **`（跑）`**：`executeWorkerScaleUp()` 在 line 644 才设置 `this.inFlightScaleOp`，此前已有 3 次 `await`（lines 624/630/641）。Probe 6A 实测并发双调 `manualScaleWorker('up')` 均通过锁检查，重复调用 `scaleUpWorker(3)`（`scaleUpCalls: [3, 3]`）。
  2. **`tickOnce()` 冷启动重入漏洞** **`（跑）`**：line 743 写 `if (this.ticking && this.lastDecision) return this.lastDecision`，首次 `lastDecision === null` 时并发调用会双重进入。Probe 6B 实测 `concurrentTickCalls: 2 -> observedListLiveNodesCalls: 2`。
  3. **多 Sandbox 不对称槽位在 `balanced` 态永不收敛** **`（跑）`**：Regime 4（line 348）只检查 `currentSandboxMaxGlobal !== config.sandboxBaseSlots`；当 `sandbox-1=6, sandbox-2=3` 时 `max=6`，Probe 4C 实测返回 `sandboxTargetGlobal: null`，`sandbox-2` 永久卡在 3 槽。
  4. **Regime 1 争抢态持续刷屏广播与 PG 审计** **`（跑）`**：当所有 Sandbox 已处于 `3` 槽、所有 Worker 已是 `bootLimit=1` 时，lines 225/227/263/265 仍每 5s 返回非 `null` 目标值（Probe 4D），引发高频无效 Redis 广播、全节点强制 heartbeat（PG UPSERT）与每分钟 24 条重复 PG 审计写入，2 分钟内冲掉 `recentActions`（上限 50）全部有效扩缩历史。
  5. **冷却时间戳提前提交、失败不回滚、手工扩容不更新冷却、启动中容器未计入 `maxWorkers`** **`（读）`**：`this.policyState = decision.nextState` 在 `inFlightScaleOp` 阻塞跳过执行或 `scaleUpWorker` 失败时仍锁定冷却 45s/120s；`manualScaleWorker('up')` 不更新 `lastWorkerScaleUpAt`；`scaleUpWorker` 返回后 `inFlightScaleOp` 即刻清空，但新容器需 5–15s 才出首条心跳，期间 `onlineWorkers.length` 未含新容器可突破 `maxWorkers`。
  6. **`updateConfig()` 边界越界与部分字段静默忽略** **`（跑）`+`（读）`**：Probe 4E 实测 `updateConfig({ minWorkers: 5, sandboxMinSlots: 10 })` 产生 `minWorkers(5) > maxWorkers(3)`、`sandboxMinSlots(10) > sandboxBaseSlots(6)`；且 `sandboxPerUserMin/Max`、`workerScaleUp/DownCooldownMs`、`hostContentionCpuPct/MemPct` 6 个字段在 `PATCH /api/ops/autoscale` 中被静默忽略。
- **建议修法**：
  - 在 `manualScaleWorker` / `executeWorkerScaleUp` 入口第一个 `await` 前同步置位 `inFlightScaleOp`；`tickOnce` 改为共享 `inFlightTickPromise`；
  - Regime 1 与 Regime 4 仅在至少一个节点当前限额 `!==` 目标限额时才下发 `sandboxTargetGlobal` / `workerBootLimit`；Regime 4 同时比较 `currentSandboxMinGlobal` 与 `currentSandboxMaxGlobal`；
  - 将 `scaleWorker` 动作成功/跳过与冷却更新解耦（仅实际执行成功时写入 `lastWorkerScaleUpAt`/`lastWorkerScaleDownAt`，手工操作同样更新），计容时取 `Math.max(onlineWorkers.length, baseMin + runningAutoscaled.length)`；
  - `updateConfig` 双向 clamp `minWorkers <= maxWorkers`、`sandboxMinSlots <= sandboxBaseSlots <= sandboxMaxSlots` 并补全其余字段校验。

---

#### P1-3：Prometheus `GET /metrics` 输出不符合 Exposition Format 0.0.4 规范（分组与头位置非法）
- **证据**：**`（读）` + `（跑）`**
- **位置**：`apps/control-plane/src/resource-coordinator.ts:829-896`
- **根因**：lines 835-858 一次性堆砌 12 组 `# HELP`/`# TYPE`，随后 lines 860-883 按节点循环交错输出不同 metric family 的时间序列。根据 Prometheus Text Exposition Format 0.0.4，同一 metric family 的 `# HELP`、`# TYPE` 与全部样本必须作为**单一连续块**输出，严禁交错。此外 `Number(x) || 0` 对 `Infinity` 仍输出非法字面量 `Infinity`。
- **复现 / 触发路径**：实跑 Probe 5 已输出完整交错文本；接入真实 Prometheus / Grafana Agent / `promtool check metrics` 时会报 metric family 重复/交错错误。
- **建议修法**：改为按 metric family 分桶收集，每个 family 紧跟自身的 `# HELP` 与 `# TYPE` 连续输出全部节点样本（无样本的 family 可省略或仅输出头）；数值统一走 `const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)`。

---

#### P1-4：Gateway 登录突发限流缺少按 IP 隔离（单 IP DoS 锁死全站 & 压测误杀）且 503 过载闸门存在尾斜杠绕过
- **证据**：**`（读）` + `（跑）`**
- **位置**：
  - `apps/gateway/src/server.ts:105, 136-165, 585-598, 616, 645`
  - `benchmarks/cluster-e2e-load.ts:860-866`
- **根因**：
  1. `admitLoginBurst()` 仅用单一全局时间戳数组（默认 25 次 / 5s），完全不区分来源 IP：单一异常/攻击 IP 5 秒内发 25 次错误登录即可锁死全站正常用户（含 `/login` 管理员登录）；同时 `benchmarks/cluster-e2e-load.ts` 在默认 `--user-stagger-ms=4000` 下若压测 `--users >= 26`，第 26+ 个用户全部吃 429 且脚本不重试直接计为失败；另同为 `scrypt` 重计算的 `POST /api/dsh-server/auth/register` 未纳管；
  2. `LOAD_SHED_MUTATING_PATHS.has(pathname)` 未规范化尾斜杠，且漏掉 `/api/subagents/prompt`；
  3. 环境变量解析 `Math.max(1, Number(process.env.DSH_GATEWAY_LOGIN_BURST_PER_5S ?? 25))` 若配置非数字变为 `NaN`，会静默禁用限流（若 `loginBurstWindowMs` 为 `NaN` 更会导致数组无限增长内存泄漏）；
  4. Line 645 所有 Worker 不可用返回 503 时未附带 `Retry-After` 与结构化 `code`（不满足 INV-5 统一口径）。
- **复现 / 触发路径**：
  - Probe 9A **`（跑）`**：`198.51.100.1` 连发 2 次后，全新 IP `203.0.113.99` 立刻收到 `429`；
  - Probe 9B **`（跑）`**：过载时 `POST /api/session/create` 返回 `503`，而 `POST /api/session/create/` 返回 `200`。
- **建议修法**：
  1. 登录/注册限流升级为「按客户端 IP 独立限流（如 `x-real-ip` / `socket.remoteAddress`，默认 10/5s）+ 更高全局 CPU 保护总阀（如 40–60/5s，并定期清理过期 IP 键防内存泄漏）」，确保单 IP 无法饿死其他 IP，同时在 `benchmarks/cluster-e2e-load.ts` 增加 429/503 按 `Retry-After` 退避重试或记录统计；
  2. 对 `pathname` 规范化去尾斜杠后再匹配 `LOAD_SHED_MUTATING_PATHS`（并纳入 `/api/subagents/prompt`）；
  3. 对所有数值 env 增加 `Number.isFinite` 兜底；line 645 补齐 `{ 'retry-after': '5' }` 与 `code: 'NO_AVAILABLE_WORKER'`。

---

#### P1-5：`DockerSocketNodeScaler` 挂载/参数边界缺陷与 Bench 弹性容器残留安全风险
- **证据**：**`（跑）` + `（读）`**
- **位置**：
  - `apps/control-plane/src/docker-scaler.ts:226-228, 278-287, 302-319, 375-379`
  - `deploy/docker-compose.yml:304`
- **根因**：
  1. **模板同时含 `Binds` 与 `Mounts` 时丢弃 `Mounts`** **`（跑）`**：line 280 条件 `hostBinds.length === 0 && template.HostConfig?.Mounts` 导致 Probe 7 中模板的额外 `Mounts` 被静默丢弃；且新建容器未继承或配置 `Healthcheck`；
  2. **`scaleUpWorker(NaN)` 生成非法名与端口** **`（跑）`**：line 226 未校验 `Number.isFinite(nextIndex)`，Probe 4F 实测拼出 `nodeId: "worker-NaN"`、`port: NaN`；
  3. **Bench 压测弹性容器拆除 Overlay 后安全配置污染（高危）** **`（读）`**：`scaleUpWorker` 全量克隆 `worker-1` 的 `Config.Env`（包括 `docker-compose.bench.yml` 注入的 `DSH_MOCK_LLM_URL` 与 `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS=true`），但弹性容器没有 `com.docker.compose.service` 标签。压测结束后若仅执行 `docker compose -f deploy/docker-compose.yml up -d`（未加 `--remove-orphans` 且未先清理全部 `dsh.autoscaled=true` 容器），`worker-3..5` 会以**关闭 SSRF 防护 + 指向已下线 `mock-llm` 的状态**残留于生产集群中！
  4. **`scaleDownWorker` 容器查找顺序** **`（读）`**：line 375 `all.find(...)` 按数组顺序匹配名称或标签，若存在未打标同名容器排在前面可能遮蔽合法 `dsh.autoscaled=true` 容器；
  5. **`control-plane` root 直挂 `docker.sock` 安全边界** **`（读）`**：`deploy/Dockerfile` 无 `USER` 指令（以 UID 0 运行）且直挂宿主 `/var/run/docker.sock`（等效宿主 root 权限），`/api/ops/autoscale/workers/scale` 虽有 `SameSite=Lax` Cookie 鉴权但无 `Origin`/`Referer` 校验，建议对破坏性 `/api/ops/*` 写接口补 `Origin` 同源校验，并在部署文档中明确单机 `docker.sock` 信任边界（及后续引入 `docker-socket-proxy` 的演进路径）。
- **建议修法**：
  1. `scaleUpWorker` 入口校验 `if (!Number.isInteger(nextIndex) || nextIndex < 3 || nextIndex > 50)` 返回 `{ ok: false }`；
  2. 独立克隆 `HostConfig.Binds` 与 `HostConfig.Mounts`（不再互斥），并补充与 `worker-1` 一致的 `Healthcheck`（`curl -fsS http://127.0.0.1:${port}/health`）；
  3. `scaleDownWorker` 先优先查找 `c.Labels?.['dsh.autoscaled'] === 'true' && c.Labels?.['dsh.node_id'] === nodeId`，仅在找不到时检查是否存在未打标同名容器并返回 `REFUSED_PROTECTED_BASE_NODE`；
  4. `ClusterResourceCoordinator` 在启动或 tick 中检测弹性 Worker 镜像/关键安全环境变量（如 `DSH_MOCK_LLM_URL`、`DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS`）若与当前 `worker-1` 模板漂移，应标告警或触发优雅排水重建；同时在 Block 3 清理流程强制执行 `docker ps -aq --filter label=dsh.autoscaled=true` 清零核查。

---

#### P1-6：新增测试未被 `typecheck` 覆盖且大量使用 `as never` / `as unknown as` 假夹具（违反 D7② / C1 / C2）
- **证据**：**`（跑）`**
- **位置**：
  - `tests/elastic-contracts.test.ts:16, 51`
  - `tests/elastic-dataplane.test.ts:189-240, 379, 498-555`
  - `tests/elastic-controlplane.test.ts:95, 252`
- **根因**：
  - 实跑 Probe 8（`tsc --noEmit` 检查 3 个测试文件）报 **4 处真实 TS 编译错误**：
    - `tests/elastic-contracts.test.ts:16`：`tenancyMode: 'shared-pool'`（合法枚举为 `'multi' | 'single'`）；
    - `tests/elastic-dataplane.test.ts:541, 553`：`regularUser.quota` 在 `UserRecord` 上不存在（测试运行期传入的是 `undefined`）；
    - `tests/elastic-controlplane.test.ts:95`：动态 `import` 强转与真实导出类型不兼容；
  - `tests/elastic-dataplane.test.ts` 共 14 处 `as never`/`as unknown as`，其中 Test 4 的 `stubCtx as never` 伪造了不含 `AuxiliaryModel` 的假上下文，直接造成 P0-1 漏检。
- **建议修法**：
  - 删除全部 `as never` / `as unknown as` 伪造夹具，改用真实类型静态导入；修复 `tenancyMode: 'multi'` 与真实 `quota` 读取；将 `tests/` 纳入 `pnpm run typecheck`（如添加 `tsconfig.test.json`）防止测试类型腐化。

---

### P2（建议优化项，非阻塞但建议一并处理）

1. **P2-1（B5 显式失败）** `apps/sandbox-runner/src/server.ts:230-239` & `apps/worker/src/internal-routes.ts:102-111` **`（读）`**：
   - `POST /internal/limits` 与 `POST /internal/boot-limit` 收到非法值（`<= 0`、非数字、`{}`）时静默忽略并返回 `200 { ok: true }`，且 `POST /internal/limits` / `SandboxExecutionQueue.updateLimits` 无上限校验（可设为 `999999`）。建议加合理上限（如 `maxConcurrentGlobal <= 64`）并对无效参数返回 `400`。
2. **P2-2（生命周期与性能细节）** `apps/control-plane/src/resource-coordinator.ts:33-52, 552-557, 667-691` **`（读）`+`（跑）`**：
   - `DEFAULT_AUTOSCALE_CONFIG` 在模块 import 时求值 env，测试中难以通过 `process.env.DSH_AUTOSCALE_ENABLED='false'` 动态关闭，导致 `tests/cluster-v2.test.ts` 运行时后台自动读宿主机高 CPU 并向测试集群广播 `contention` 控制事件 **`（跑）`**；建议改为工厂函数 `readDefaultAutoscaleConfig()` 在构造时读取；
   - `GET /metrics` 每次抓取通过 `coordinator.getStatus()` 同步发起两次 Docker Unix Socket 调用，建议在 `/metrics` 直接读缓存快照或为 `getStatus()` 增加 3–5s TTL；
   - `executeWorkerScaleUp:668` 后台 25s 等待新节点就绪的异步循环未绑定 `stop()` 取消信号，应在 `stop()` 时通过 `AbortController` 终止。
3. **P2-3（Sandbox 突发路由与字段统一）** `packages/cluster-core/src/redis-bus.ts:264, 430` **`（读）`**：
   - `scoreOf` 仅读 `metadata.limits.maxConcurrentGlobal`（未兜底扁平 `metadata.maxConcurrentGlobal`）；且当两个 Sandbox 初始负载相差 1 槽位时，5s 心跳窗口内的瞬时并发命令会集中在较低负载节点，可考虑像 Worker 一样增加短窗口 `recentAssignments` 计分。
4. **P2-4（Control-Plane 登录限流对称性）** `apps/control-plane/src/server.ts:315-342` **`（读）`**：
   - Gateway 保护了 `/api/dsh-server/auth/login`，但 Control-Plane 直连的 `/api/ops/auth/login`（同样调用 `scrypt`）未加按 IP 突发限流。
5. **P2-5（Compose 冷启动依赖与死环境变量）** `deploy/docker-compose.yml:178-181, 190, 215-221, 229` **`（读）`**：
   - `worker-1/2` 同时强依赖 `sandbox-1` 和 `sandbox-2` `service_healthy`，任一 Sandbox 异常会导致冷启动时全集群 Worker 无法拉起（虽然双活运行期故障转移不受影响）；
   - `PG_POOL_MAX: 20` 在 `apps/worker/src/server.ts:431-444` 未被读取（实际固定用 25；5 Worker × 25 + 其他组件 = 165 < PG 250 暂不爆连接，建议接通 `process.env.PG_POOL_MAX` 消除配置漂移）。

---

## 六、3 份双跑日志审计（`history/log/block-{0,1,2}-double-run.log`）

1. **`block-0-double-run.log`** **`（读）`**：
   - 改前基线 `275ee95`：2 failed / 1 passed（`updateLimits` 未定义、`pickLeastLoadedNode` 选错高 `elP99` 节点；第 3 条 Pub/Sub 运行期透传 JSON 本就通过，属实）。改后 3/3 通过。流程诚实规范，但未检查测试文件自身 TS 类型（藏有 `'shared-pool'`）。
2. **`block-1-double-run.log`** **`（读）`**：
   - 改前基线 `82cc474`：4/4 failed，改后 7/7 passed。日志诚实，但测试设计偏离真实运行时路径（C1/C2/D7②）：Test 2 未测试并发冷启动信号量与 `softRebalanceIdle` 并发竞态；Test 4 使用伪造 `stubCtx as never` 仅断言 UI 预览字段，导致 INV-6 漏网。
3. **`block-2-double-run.log`** **`（读）`**：
   - 改前基线 `fd00f6e`：3/3 failed；改后诚实记录了首次 `/_ping` 404 与并行跑 `TRUNCATE` 导致 403 的过程，改为 `--no-file-parallelism` 后 39/39 通过。但完全缺失对 `DockerSocketNodeScaler.scaleUpWorker`、活跃节点 `executeWorkerScaleDown` 排水超时、历史 `queueWaitP95Ms` 衰减及 Prometheus 0.0.4 格式分组的验证。

---

## 七、Round 2 复查准入条件（E3 / E4 / E5 / C5）

请主会话按 `dev-rules-v2.md` **E3 / E5 / C5** 完成以下整改后，以**续聊同一 Review Subagent** 方式送审 Round 2：
1. **全部 4 项 P0 与 6 项 P1 必须全部修复**（不允许将 P0/P1 单方面降级跳过，E3）；
2. **全部坐实的 P0/P1 反例必须沉淀为仓内长期回归用例（C5）**，至少包含：
   - 真实 `AuxiliaryModel` + `llm/stream` 在 `DSH_MOCK_LLM_URL` 下的零 DeepSeek 泄漏回归用例（对应 P0-1）；
   - `UserHostManager` 并发冷启动峰值 `<= maxConcurrentBoots`（含动态升/降）回归用例（对应 P0-2）；
   - `ClusterResourceCoordinator` 拒绝销毁仍在跑 `activeAgents > 0` 的弹性 Worker 并在超时后 `resume` 审计回归用例（对应 P0-3）；
   - `softRebalanceIdle` 在并发新 turn 到来时不误杀 + `NaN` 拒收回归用例（对应 P0-4）；
   - `sandbox-runner` 排队样本时间窗衰减 + 空闲态不锁死 `sandbox_pressure` 回归用例（对应 P1-1）；
   - `ClusterResourceCoordinator` 并发 `manualScaleWorker` / `tickOnce` 单飞锁 + 多 Sandbox 不对称收敛 + `contention` 不刷屏 + `updateConfig` 边界校验回归用例（对应 P1-2）；
   - Prometheus `/metrics` 0.0.4 连续分组格式校验回归用例（对应 P1-3）；
   - Gateway 按 IP 独立登录限流不互饿 + 尾斜杠过载保护回归用例（对应 P1-4）；
   - `DockerSocketNodeScaler.scaleUpWorker`（含 `Binds`+`Mounts` 共存、`Healthcheck`、`NaN` 拒收）回归用例（对应 P1-5）；
3. `tests/` 纳入 `typecheck` 并 0 错误通过（对应 P1-6），且 `pnpm run build && pnpm run typecheck && pnpm test` 全绿。
