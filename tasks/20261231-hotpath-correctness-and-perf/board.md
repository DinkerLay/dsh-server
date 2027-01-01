# Task Board: `20261231-hotpath-correctness-and-perf` (L2/L3 — First-Principles Hot-Path & Correctness Refactor)

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨模块热路径重构 + SQL 索引迁移 `0007_hotpath_index_cleanup.sql` + Redis Pub/Sub 缓存失效协议扩展 + `mock-llm` UTF-16 安全分片 + VM-1 cgroup v2 分核隔离）。
- **第一性原理与正确性定调（2026-12-31，用户拍板）**：
  - **守住两道绝对红线**：
    1. 保留 `Per-User Cordis UserHost` 强隔离架构（不魔改重写上游 DSH 单用户核心，确保按构造成立的多租户隔离与上游可升级性）；
    2. 保留上游 `dsh-session-checkpoint-policy` 耐久检查点语义与 DB `owner_fence` 防脑裂语义（让检查点变快到 1–2ms，而非关闭检查点）。
  - **核心改动清单**：
    1. **UTF-16 代理对安全与防毒丸卡死（`INV-HP-1`）**：
       - `DinkerLay/mock-llm` `src/protocols/pacer.ts`：`splitIntoChunks` 按 Unicode code point 切分，绝不劈开 4 字节 Emoji 代理对。
       - `DinkerLay/dsh-server` `packages/storage-pg/src/session-persistence.ts` & `kv-storage.ts`：引入 C++ 快速路径的 `sanitizePgJsonString` / `serializePgJson`（清洗 `\u0000` 与任意孤立高/低 UTF-16 代理对为 `\ufffd`，兼顾键名与键值、正确处理转义反斜杠）。
       - `apps/worker/src/seams/session-persistence-pg-plugin.ts`：修复毒丸 batch 导致 `drainPaused = true` 永久锁死会话落库的正确性 Bug（可重试传输错误退避调度；不可恢复 PG `22*` 数据异常自动二分隔离毒丸事件而不卡死后续事件）。
    2. **纯读鉴权 + 事件驱动即时失效缓存（`INV-HP-2`）**：
       - `packages/storage-pg/src/repositories.ts`：`findUserById`（15s TTL）与 `resolveEffectiveProviderKey`（20s TTL，含负缓存）加入 `TimedLruCache`；彻底剥离热读路径上的同步 `UPDATE provider_keys SET last_used_at = NOW()` 写锁，改为 60s 节流批量 `UNNEST` 更新 + 优雅退出 `flushPendingWrites()`。
       - `packages/cluster-core/src/redis-bus.ts` + `control-plane` + `worker` + `gateway`：扩展 `ClusterControlEvent`（`invalidate_user`、`invalidate_provider_key`）；所有用户/配额/密钥变更点广播失效事件，各节点即时失效对应缓存（并在 Worker 同步刷新已加载 `UserHost` 配额）。
    3. **精确配额缓存与合批 `usage_logs`（`INV-HP-3`）**：
       - `packages/quota/src/index.ts`：`checkDailyBudget` 改为读取同文件已有的 `getDailyUsageCached`（10s TTL + UTC 跨日自动重置 + `bumpCachedUsage` 本地实时累加），消除每步全表 `SUM(usage_logs)`。
       - `packages/storage-pg/src/repositories.ts`：`recordUsage` 升级为微批合并（`DSH_USAGE_BATCH_MS`，默认 `250ms` / 100 行批量 `UNNEST` INSERT），读方法（`getDailyUsage` / `getOverviewStats` / `getUserUsageSummary`）与优雅退出自动先 flush，保证强读己写一致性。
    4. **纯 Append-Only `session_events` + 单次序列化 + 单定时器续约（`INV-HP-4`）**：
       - `sql/migrations/0007_hotpath_index_cleanup.sql`：删除查询计划从未命中的同步 GIN 索引 `idx_session_events_search_tsv` 与零查询的 `idx_session_events_type`。
       - `packages/storage-pg/src/repositories.ts` & `cluster-inventory.ts`：`total_events` 改为 `SELECT COALESCE(SUM(event_count), 0) FROM session_meta`，消除全表 `COUNT(*)`。
       - `apps/worker/src/seams/session-persistence-pg-plugin.ts` & `packages/storage-pg/src/session-persistence.ts`：入队时单次序列化为不可变 `PreparedPgEvent` 替代同步 `structuredClone(event)`；消除 `session/flush` 双重链等待；支持单语句 CTE `set_config('synchronous_commit', 'off', true)`（受 `DSH_PG_EVENT_SYNC_COMMIT` 控制，默认 `off`，Worker 崩溃 0 丢已提交事务）；合并每用户 30s `renewLeases` 为 Worker 进程级单一定时器单条批量 SQL。
    5. **Worker / Gateway / Redis 热路径加速（`INV-HP-5`）**：
       - `packages/server-plugin/src/llm-byok-bridge.ts`：Per-User `UserHost`（已绑定 `defaultUserContext`）消除 `while` 内每 SSE chunk 的 `runWithUserContext` 切换与对象分配；无 `defaultUserContext` 时循环外预分配复用 `streamUserCtx`。
       - `apps/worker/src/seams/storage-pg-plugin.ts`：`storage_kv` 按 `(table, key)` 做 200ms last-write-wins 写合并（`loadAll` / `deleteRecord` / `deleteRecords` / `close` 严格保序与清理）。
       - `apps/worker/src/seams/remote-sandbox-plugin.ts`：`isNativeSandboxProxyAvailable` 30s 缓存消除每命令 `fs.accessSync`。
       - `packages/cluster-core/src/redis-bus.ts`：`listLiveNodes` 1s singleflight 快照缓存（心跳/节点变更/控制事件即时失效）；`resolveOrAssignWorker` 2s 本地粘性路由缓存 + 超过 5 分钟才异步续期 Redis TTL（从 4 次 Redis 命令含 1 次写降至 0 次缓存命中）。
    6. **`UserHost` 瘦身 + VM-1 cgroup v2 核配比分离（`INV-HP-6`）**：
       - `apps/worker/src/user-host-manager.ts`：`buildUserHostPatches` 禁用 `UserHost` 内无用的前端 `ui-*`、`product-analytics`、`otel`、`session-telemetry-otel`（全部保留在 `SharedShell`）；增加 `DSH_DISABLE_AUTO_SESSION_TITLE` 可选开关。
       - `deploy/setup-cgroups.sh` & `deploy/docker-compose.isolation.yml` & `deploy/docker-compose.yml`：独立 `dsh-db.slice` 将 `postgres` 从 `dsh-protected.slice`（物理核 0）解耦，使低延迟入口（`gateway` / `redis` / `caddy` / `control-plane`）独享物理核 0，零 PG 索引/磁盘抢核干扰。

## 2. 等用户拍板
- 无（方案已拍板，按 L2/L3 规范闭环实现、独立 Review、部署并做 100→200→500 同口径对比压测）。

## 3. 进行中
- 无（任务已完整闭环并通过真机三档对比压测与干净生产态恢复校验）。

## 4. 遗留与已知问题（后续演进建议，不在本任务范围）
- **实测物理上限清晰暴露**：热路径重构后，500 并发下 `PostgreSQL (0.35c) + Redis (0.04c) + Gateway (0.18c) + Control Plane (0.27c)` 合计仅占 **0.82 核**（整机 10%）；剩余 **84% 算力（4.42 核均值）** 已纯粹集中在 5 个单线程 Node.js Worker 内部（上游 DSH Agent Runtime 与 Per-User Cordis `UserHost` 自身）。
- **500c 突发建连粘性倾斜**：冷启动突发期 `worker-2` 分到 138 会话（峰值 218% CPU）而 `worker-3` 仅分到 50 会话，造成 500c 突发 356 次 503 退避重试（均平滑重试完成，最终 E2E p50 仍快 8.3s、通过率升至 304/500）。后续若冲刺 500–1,000 并发低延迟，建议：① 水平扩展 Worker 节点（增加第 2 台 8C16G 无状态 Worker 机或升配 16C）；② 在冷启动窗口优化 `resolveOrAssignWorker` 的用户数均衡分布。

## 5. 完成（CLOSED — 2027-01-01 08:06 UTC）
- 完成全链路源码审计并确立 6 项核心不变量（`INV-HP-1` ~ `INV-HP-6`），完整保留 `Per-User Cordis UserHost` 强隔离与 `dsh-session-checkpoint-policy` 耐久检查点 / `owner_fence` 防脑裂语义。
- 完成 `DinkerLay/mock-llm`（`c7c0828`）与 `DinkerLay/dsh-server`（`4d75267` + 真机调优 `d1cd7fa`：0ms 领沿微任务+在途 KV 合批 `putRecordJson` 及 8 核机 Worker 独占 6 核 cgroup 隔离）全部热路径重构与 SQL 迁移 `0007_hotpath_index_cleanup.sql`。
- 完成 Round-1 独立对抗评审（`history/findings/round-1.md`）全部 **4 P0 / 8 P1 / 4 P2** 根因修复，通过 Round-2 独立对抗评审（`history/findings/round-2.md`）：**`PASS (0 P0 / 0 P1 / 0 P2)`**；双仓全量测试 100% 通过（`mock-llm` 26/26、`dsh-server` 9/9 文件 **83/83** 用例）。
- 完成 GCP 双机集群部署与 `100c → 200c → 500c` 同种子对比压测（证据见 `history/evidence/hotpath-before-after-benchmark.md`）：
  - **正确性清零**：820 条长会话 / 40,271 次 LLM 调用 / 43,707 次沙盒工具 / 27.83M tokens 下，**PG UTF-16 代理对报错 `43 → 0`**、**PG 全量报错 `0`**、**5 个 Worker 日志报错 `0`**。
  - **全阶梯通过率与延迟改善**：`100c` `96→97/120`（`sessionCreate p95 -23.4%`, `E2E p50 -14.0s`）、`200c` `161→163/200`（`0` 503, `sessionCreate p95 -14.2%`, `E2E p50 -6.2s`, `Worker EL99 p50 51.5ms`）、`500c` `300→304/500`（`sessionCreate p50/p95 -48.9%/-47.8%`, `E2E p50 -8.3s`, 吞吐 `17,448→17,778 tok/s`）。
- 已恢复干净生产态并通过全项核验：VM-2 卸除 `mock-llm` 保持 3 沙盒 + 严格 `NONE_AIRGAPPED`；VM-1 卸除 `bench` 叠加层与弹性 Worker，保持 7 容器健康、`DSH_MOCK_LLM_URL=<UNSET>`、`users=12`、`deepseek keys=2` 完好、`https://dsh.dongdesign.uk/health` HTTP 200。
