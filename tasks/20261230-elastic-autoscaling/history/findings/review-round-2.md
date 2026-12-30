# 独立对抗代码审查报告 — Round 2（`20261230-elastic-autoscaling`）

- **审查角色**：Independent Dev-Rules-V2 Reviewer（同会话续聊复查 E5、读写隔离 E2、零业务/测试代码修改）
- **复查范围**：`aa49117..0d1c71a`（全链路基线 `275ee95..0d1c71a`，含 Block 0 `82cc474`、Block 1 `fd00f6e`、Block 2 `aa49117` 及 Round 1 整改提交 `0d1c71a`）
- **关联文档**：`history/findings/review-round-1.md`、`history/log/review-r1-fixes.log`、`plan.md`、`board.md`
- **审查时间**：2026-12-30 UTC

---

## 一、总判定

> **总判定：✅ 通过（准许进入 Block 3：推送部署 LA 8C16G 实机并执行 C5 自证伪与标准压测）**

Round 1 检出的 **全部 4 项 P0、6 项 P1 与 5 项 P2 已全部实质闭环**，对应反例（Probe 1~9B）已全部沉淀为仓内长期回归用例（C5），且 `tsconfig.test.json` 已接入 `pnpm run typecheck`，3 个新增弹性测试文件 **0 处 `as never`/`as unknown as` 假夹具** **`（跑）`**。

本轮复查未发现新的 P0 或 P1 缺陷；仅发现 **2 项非阻塞 P2 小瑕疵**（详见第五节，不影响 LA 8C16G 实机压测与系统不变量成立，建议后续顺手收口），并按 D5 列出进入实机阶段仍须在真机验证的残余风险。

---

## 二、亲手验证命令与实证记录（D1 / D2 / E2）

### 1. 全量构建、含测试严格类型检查与全套测试 **`（跑）`**
- 命令：`pnpm run build && pnpm run typecheck && pnpm test`
- 结果：退出码 **`0`**
  - `pnpm run build`：全 monorepo 10 包/应用编译通过；
  - `pnpm run typecheck`：全包 + `tsc --noEmit -p tsconfig.test.json`（覆盖全部 5 个测试文件）零报错；
  - `pnpm test`（`vitest run --no-file-parallelism`）：**5 个测试文件 40/40 用例全部通过**（耗时 33.28s）：
    - `tests/elastic-contracts.test.ts`：3/3 passed
    - `tests/elastic-dataplane.test.ts`：4/4 passed（含 Probe 1A/1B、Probe 2A/2B、Probe 3 + `llm/stream` 熔断、Probe 9A/9B、滑动窗衰减与 400 校验）
    - `tests/elastic-controlplane.test.ts`：4/4 passed（含 Probe 4A–4F、Probe 5 严格 Prometheus 0.0.4 校验、Probe 6A/6B、Probe 7、P0-3 排水超时中止与 `/internal/resume`、CSRF 与 ops 登录限流）
    - `tests/cluster-v2.test.ts`：5/5 passed
    - `tests/dsh-server.test.ts`：24/24 passed

### 2. Round 2 独立增量对抗探针实跑 **`（跑）`**

| 探针 | 验证目标 | 实际输出 **`（跑）`** | 判定 |
| :--- | :--- | :--- | :---: |
| **R2-Probe A** | `apps/worker/src/user-host-manager.ts:363-378` 的 `auxiliary-model` 补丁对象是否通过真实 `@deepseek-ai/dsh-auxiliary-model` `AuxiliaryModel.Config` Schemastery 校验 | `{"schemaValid":true,"schemaErr":null,"modelGet":{"provider":"openai-compatible","model":"tbench-replay-v1"},"candidates":[{"provider":"openai-compatible","model":"tbench-replay-v1"}]}` | ✅ 通过 |
| **R2-Probe C** | 模拟真实 `UserHost`（加载 `patchCfg` + `installLlmByokBridge` + `DSH_MOCK_LLM_URL`）执行 `session-title` `slot.resolve()`，核查是否触发任何 DeepSeek 目录查询 | `{"resolvedRoute":{"provider":"openai-compatible","model":"tbench-replay-v1"},"catalogQueriesMadeDuringSelect":[],"queriedDeepseekDuringSelect":false}` | ✅ 通过 |
| **R2-Probe B** | 脱离 `UserHost` 补丁、仅靠 `installLlmByokBridge`（默认未 patch 的 `AuxiliaryModel`）测试 `origSelect = aux.select.bind(aux)` + `origSelect.call(scopedAux, ...)` | `{"resolvedRoute":{"provider":"openai-compatible","model":"tbench-replay-v1"},"catalogQueriesMadeDuringSelect":[{"provider":"deepseek-account","model":"deepseek-flash"},{"provider":"deepseek-official","model":"deepseek-flash"}],"queriedDeepseekDuringSelect":true}` | ⚠️ 检出非阻塞 P2（`R2-P2-1`） |
| **R2-Probe CSRF** | 向真实 built Control Plane 发起 `Origin: null`、跨站 `Referer` 与匹配 `X-Forwarded-Host` 的 `PATCH /api/ops/autoscale` | `{"originNull":403,"evilReferer":403,"forwardedHostMatch":200}` | ✅ 通过 |
| **R2-Probe Drift** | Mock Docker Unix Socket 检验 `DockerSocketNodeScaler.listEnvDriftedWorkers()` 对残留 `DSH_MOCK_LLM_URL` / `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS` 容器的识别 | `{"drifted":["worker-3"]}` | ✅ 通过 |
| **R2-Cast Scan** | 扫描 3 个弹性测试文件是否存在 `as never` / `as unknown as` / `as Record` | `ZERO_CASTS_IN_ELASTIC_TESTS` | ✅ 通过 |

---

## 三、Round 1 全部缺陷（4 P0 + 6 P1 + 5 P2）逐项复验矩阵

| 编号 | Round 1 问题 | 整改实现位置 | 复验状态 | 证据 | 核验说明 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **P0-1** | Bench 模式 `auxiliaryAutomatic` 未接管真实 `AuxiliaryModel.select()` / `llm/stream`（INV-6） | `apps/worker/src/user-host-manager.ts:363-378`<br>`packages/server-plugin/src/llm-byok-bridge.ts:690-816`<br>`tests/elastic-dataplane.test.ts:674-830` | **✅ 已闭环** | **`（跑）`+`（读）`** | 三层防线生效：真实 `UserHost` 通过 `patchPluginConfig('auxiliary-model', ...)` 直接锁定 `openai-compatible/tbench-replay-v1`（`R2-Probe A/C` 证明 0 次 DeepSeek 目录查询）；`llm/stream` 硬熔断在 `next()` 前拦截一切非 `openai-compatible` 调用（含 admin）；`auxiliaryAutomatic === 'primary'` 已安全保留。注：独立 `installLlmByokBridge` 中的 `.bind(aux)` 小瑕疵记入 `R2-P2-1`。 |
| **P0-2** | `UserHostManager` 冷启动信号量惊群唤醒（INV-4） | `apps/worker/src/user-host-manager.ts:522-555`<br>`tests/elastic-dataplane.test.ts:406-419` | **✅ 已闭环** | **`（跑）`+`（读）`** | 抽取 `drainBootWaiters()` 在 `wake()` 前同步 `this.activeBoots++`，移除 `acquireBootSlot()` 微任务恢复后的重复递增，并在快速路径校验 `this.bootWaiters.length === 0` 保 FIFO 公平。C5 回归实跑 `peakBoots === 1`（max=1）与 `peakBoots === 2`（动态 1→2）。 |
| **P0-3** | 自动缩容挑选活跃 Worker 且 30s 超时强杀容器、双重 `drainAll`、排水期未拒新用户（INV-1） | `apps/control-plane/src/resource-coordinator.ts:416-455, 845-963`<br>`apps/worker/src/user-host-manager.ts:906-942`<br>`apps/worker/src/server.ts:308-316, 338-341` | **✅ 已闭环** | **`（跑）`+`（读）`** | `evaluateResourcePolicy` 仅选 `activeAgents === 0` 弹性节点；`executeWorkerScaleDown` 优先直调 HTTP `/internal/drain`（失败才回退 Redis 避免双重排水），轮询直连 `/internal/status` 至默认 60s，超时仍有 `activeAgents > 0` 时硬中止删容器、恢复节点在线并记 `ok=false` 审计（C5 实跑通过）；`drainAll` 单飞互斥且默认 `forceAfterTimeout=false`；Worker `draining` 对未加载用户返回 `503 Retry-After: 2`。 |
| **P0-4** | `softRebalanceIdle` 在 `deleteUserRoute` 窗口 TOCTOU 误杀活跃 turn + `maxUsers=NaN` 绕过上限（INV-1） | `apps/worker/src/user-host-manager.ts:832-894`<br>`apps/worker/src/internal-routes.ts:125-146` | **✅ 已闭环** | **`（跑）`+`（读）`** | `evict(uid, true, true)` 同步检查 `activeTurns === 0` 并立刻 `this.hosts.delete(uid)`、先 `await inst.dispose()` 释放 PG 租约再删 Redis 路由；`softRebalanceIdle` 与 `/internal/rebalance-idle` 拒绝 `NaN`/非法 `maxUsers`（HTTP 400）。Probe 2A/2B 回归全绿。 |
| **P1-1** | `queueWaitSamples` 无时间衰减导致空闲集群锁死在 `sandbox_pressure`（INV-4） | `apps/sandbox-runner/src/server.ts:88-126`<br>`apps/control-plane/src/resource-coordinator.ts:230-235` | **✅ 已闭环** | **`（跑）`+`（读）`** | `queueWaitSamples` 改为带时间戳 `{ ts, waitMs }` 60s 滑动窗（C5 实跑 250ms 窗证明 `queueWaitP95Ms >= 80 -> 0`）；`evaluateResourcePolicy` 要求 `(totalSandboxRunning > 0 || totalSandboxQueued > 0)` 才采信 `maxSandboxQueueWaitP95Ms >= 500`（Probe 4B 回归全绿）。 |
| **P1-2** | 协调器 `inFlightScaleOp` 滞后、`tickOnce` 重入、多 Sandbox 不对称卡死、争抢刷屏、冷却未回滚、`updateConfig` 越界 | `apps/control-plane/src/resource-coordinator.ts:176, 238-320, 394-409, 603-676, 756-785, 965-1051` | **✅ 已闭环** | **`（跑）`+`（读）`** | 同步置位 `inFlightScaleOp = 'scale_up:pending'`（Probe 6A 通过）；`tickOnce` 共享 `inFlightTick` 单飞（Probe 6B 通过）；`effectiveWorkerCount` 计入运行中弹性容器；Regime 1 仅在节点值偏离目标时下发（Probe 4D 通过）；Regime 4 同时比较 `min` 与 `max` 槽位（Probe 4C 通过）；跳过或失败回滚冷却时间戳；`updateConfig` 全字段生效并双向 clamp（Probe 4E 通过）。 |
| **P1-3** | Prometheus `/metrics` 违反 0.0.4 单家族连续分组规范 | `apps/control-plane/src/resource-coordinator.ts:1058-1161`<br>`tests/elastic-controlplane.test.ts:74-100` | **✅ 已闭环** | **`（跑）`+`（读）`** | 重构为 `emitFamily` 按 metric family 连续块输出 `# HELP`/`# TYPE`/samples，全部样本经 `promNum` 清洗 `NaN`/`Infinity`，通过严格 `assertValidPrometheus004` 解析校验。 |
| **P1-4** | Gateway 登录限流全局单桶饿死无辜 IP、尾斜杠绕过 503、无 Worker 503 缺 header/code、压测缺 429 重试 | `apps/gateway/src/server.ts:105-227, 646-718`<br>`benchmarks/cluster-e2e-load.ts:858-872` | **✅ 已闭环** | **`（跑）`+`（读）`** | 升级为按 IP（10/5s）+ 全局（60/5s）双桶覆盖 `/login` & `/register`（Probe 9A 通过）；`normalizePathname` 消除尾斜杠绕过并纳管 `/api/subagents/prompt`（Probe 9B 通过）；`parseFiniteBound` 防 `NaN`；无 Worker 503 补齐 `Retry-After: 5` 与 `NO_AVAILABLE_WORKER`；压测登录补 5 次按 `Retry-After` 退避重试。 |
| **P1-5** | Docker Scaler 丢弃 `Mounts`、`scaleUpWorker(NaN)`、Bench 环境漂移残留、CSRF 同源校验 | `apps/control-plane/src/docker-scaler.ts:227-320, 379-441`<br>`apps/control-plane/src/server.ts:221-238, 426-429` | **✅ 已闭环** | **`（跑）`+`（读）`** | `nextIndex` 严格整数 `3..50`（Probe 4F 通过）；独立克隆 `Binds` 与 `Mounts` 并补 `Healthcheck`（Probe 7 通过）；`scaleDownWorker` 优先精确匹配 `dsh.autoscaled=true`；`listEnvDriftedWorkers()` 经 `R2-Probe Drift` 实测有效；Control Plane 写接口同源 CSRF 经 `R2-Probe CSRF` 实测拦截 `Origin: null` 与恶意 `Referer`。 |
| **P1-6** | 测试文件未纳入 `typecheck`、4 处编译错、14 处 `as never`/`as unknown as` 假夹具 | `tsconfig.test.json`、`package.json:13`<br>`tests/elastic-*.test.ts`、`tests/dsh-server.test.ts` | **✅ 已闭环** | **`（跑）`** | `pnpm run typecheck` 纳入 `tsconfig.test.json` 全量 0 报错；3 个弹性测试文件 0 处 `as never`/`as unknown as`/`as Record`；`tenancyMode: 'multi'` 与 `UserWithQuota` 全部使用真实类型。 |
| **P2-1 ~ P2-5** | 内部端点 400 校验与上限、`readDefaultAutoscaleConfig()` + 缓存 + `AbortController`、Sandbox 扁平 metadata + 最近分配计分、`/api/ops/auth/login` 限流、Compose 启动依赖与 `PG_POOL_MAX` | `apps/sandbox-runner/src/server.ts`、`apps/worker/src/{internal-routes,server}.ts`、`packages/quota/src/index.ts`、`packages/cluster-core/src/redis-bus.ts`、`apps/control-plane/src/{server,resource-coordinator}.ts`、`deploy/docker-compose.yml` | **✅ 已闭环** | **`（跑）`+`（读）`** | 全部 5 项均已按建议落地并通过对应回归测试与源码核验。 |

---

## 四、D7 七项核查清单 & 8 条不变量复核结果

### D7 七项核查清单（⓪ ~ ⑥）
- **⓪ 架构目标与必删旧结构物理消失**：**✅ 通过** **`（跑）`+`（读）`** — Bench 模式下真实 `AuxiliaryModel` 默认 `deepseek-flash` fallback 已在 `user-host-manager` + `llm-byok-bridge` + `llm/stream` 三层物理移除，其余 Block 0/1/2 旧假设已全部清除。
- **① 真实修改点定位、主链路接入与旧冗余清除**：**✅ 通过** **`（跑）`+`（读）`** — 所有核心控制与保护逻辑均已接入真实运行时主链路，无平行旁路或双轨残留。
- **② 真实类型与跨边界校验**：**✅ 通过** **`（跑）`** — 全包 + 全测试文件经 `tsc --noEmit` 0 报错；弹性测试 0 假夹具强转；Prometheus 0.0.4 与内部接口 400 校验均实跑验证。
- **③ 单一真相与分层边界（B1/B7/INV-7）**：**✅ 通过** **`（读）`** — 策略唯一收口于 `evaluateResourcePolicy`，队列状态唯一收口于 `SandboxExecutionQueue`，`redis-bus` 与 `resource-coordinator` 读取 Sandbox 限额口径一致。
- **④ 端到端状态与失败路径（C3/B5）**：**✅ 通过** **`（跑）`+`（读）`** — 并发冷启动信号量、TOCTOU 空闲重平衡、活跃排水超时中止与恢复、滑动窗衰减、并发扩缩单飞锁、CSRF 与限流路径全部有正向与负向行为回归覆盖。
- **⑤ 职责拆分与代码分布合理性**：**✅ 通过** **`（读）`** — 模块划分清晰，新增逻辑内聚在各自职责边界内。
- **⑥ 诚实的旧失败与新通过证据（C1/C5/E1）**：**✅ 通过** **`（跑）`+`（读）`** — Block 0/1/2 改前失败→改后通过双跑日志完整归档，Round 1 全部坐实反例均已沉淀为仓内长期 C5 回归用例并亲手实跑全绿（40/40）。

### 8 条系统不变量（INV-1 ~ INV-8）复核
- **INV-1（不打断活跃对话）**：**✅ 满足** **`（跑）`+`（读）`**
- **INV-2（基础 HA 不可误删）**：**✅ 满足** **`（跑）`+`（读）`**
- **INV-3（防误扩铁律）**：**✅ 满足** **`（跑）`+`（读）`**
- **INV-4（双向让渡 + 争抢保命优先级）**：**✅ 满足** **`（跑）`+`（读）`**
- **INV-5（Gateway 保护底线）**：**✅ 满足** **`（跑）`+`（读）`**
- **INV-6（零外网泄流压测）**：**✅ 满足** **`（跑）`+`（读）`**（以 LA 8C16G 实机压测后核查 PG `usage_logs` 为终验）
- **INV-7（单源真相，禁翻译墙）**：**✅ 满足** **`（读）`**
- **INV-8（可观测与显式失败）**：**✅ 满足** **`（跑）`+`（读）`**

---

## 五、本轮新发现的非阻塞 P2 小瑕疵（可后续顺手收口）

1. **R2-P2-1（`packages/server-plugin/src/llm-byok-bridge.ts:713, 746`）** **`（跑）`**：
   - `const origSelect = typeof aux.select === 'function' ? aux.select.bind(aux) : undefined` 将 `this` 永久绑定到了 `aux`，导致后续 `origSelect.call(scopedAux, ...)` 无法将 `this` 切换为 `scopedAux`（`R2-Probe B` 实测在脱离 `user-host-manager.ts` 补丁的独立上下文中，仍会先查一次 `isModelInCatalog('deepseek-official', 'deepseek-flash')` 再由 line 747 切回 `mockRoute`）。
   - 在真实 `UserHost` 中因 `user-host-manager.ts:363-378` 已将 `auxiliary-model` 配置直接 patch 为 `mockRoute`（`R2-Probe C` 证实 0 次 DeepSeek 目录查询），且 `llm/stream` 有硬熔断，**对 LA 8C16G 实机压测零影响**；建议后续把 line 713 改为保存未绑定函数引用 `const rawSelect = aux.select`，非 Bench 调 `rawSelect.call(aux, ...)`、Bench 调 `rawSelect.call(scopedAux, ...)`。
2. **R2-P2-2（`apps/control-plane/src/resource-coordinator.ts:911-943`）** **`（读）`**：
   - 若 `coordinator.stop()` 在 `executeWorkerScaleDown` 排水等待期间触发且此时 `activeAgents === 0 && activeUsers > 0`，`while` 循环因 `this.stopCtrl.signal.aborted` 退出后，line 922 不成立并会继续执行 line 943 `scaleDownWorker`。建议在 line 922 之前增加 `if (this.stopCtrl.signal.aborted) return { ok: false, nodeId: targetNodeId, error: 'COORDINATOR_STOPPED' }`。

---

## 六、进入 Block 3（LA 8C16G 实机压测）的未覆盖残余风险披露（D5）

以下风险受限于离线单测环境，必须在 Block 3 LA 8C16G 真机部署与 C5 自证伪压测阶段重点实证核销：
1. **真实 Docker Engine 容器拉起与网络 DNS 解析**：`DockerSocketNodeScaler.scaleUpWorker/scaleDownWorker` 当前仅在 Mock Unix Socket 验证，尚未在真实 Docker Compose 网络中验证拉起 `worker-3` 后 `http://worker-3:3083/health` 可被 Gateway/Control-Plane 解析互通、卷挂载 `dsh_data` 读写正常及容器优雅销毁；
2. **真实多用户压测下 PG `usage_logs` 与 `session_events` 落盘核验**：需在场景 A/B 压测结束后实查 PG `usage_logs` 确认 `deepseek-official` 调用数为 **`0`**（终验 INV-6），并核验 `session_events` 实时落盘行数；
3. **压测收尾干净恢复**：拆除 `docker-compose.bench.yml` 后，必须核查 `docker ps -aq --filter label=dsh.autoscaled=true` 为空且 `/api/ops/autoscale` 返回 `driftedAutoscaledWorkers: []`，确保无任何携带 `DSH_MOCK_LLM_URL` 或 `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS=true` 的弹性容器残留。
