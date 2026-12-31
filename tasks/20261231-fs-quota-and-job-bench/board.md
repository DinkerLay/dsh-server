# Task Board: `20261231-fs-quota-and-job-bench` (L2 — Batch 1 Only; Batch 2 Split to New Task)

## 1. 级别与已定决策
- **变更级别**：**L2**（并发文件系统配额状态机与防绕过安全边界；不改 DB Schema 与跨层 API 契约）。
- **任务范围调整（2026-12-31，用户拍板）**：
  - **本任务仅完成并上线 Batch 1 (`DinkerLay/dsh-server`)**：
    1. `packages/server-plugin/src/strict-fs-plugin.ts`：死锁免疫 FIFO 路径锁（`withPathLocks` / `withLockedTarget` / `withLockedTargetPair`）+ singleflight 并发去重扫描（`activeScans` 正增量跨扫描保留、`LSTAT_BATCH_CONCURRENCY=8`、30s TTL、`MAX_DIR_SIZE_CACHE_ENTRIES=10_000`）+ 原子 `inFlightWriteBytes` 突发预留与 `QuotaWriteLease` 扫描后基数钳制 + CRLF 感知 `editText(replaceAll)` + 原生 `@deepseek-ai/dsh-fs-patch@0.4.0-rc.2` `applyHunks` 精确估算 + `moveFile` 跨根/带 hunk/源文件保留记账 + `workspace + userTmp` 对称配额域 + NFS `DT_UNKNOWN` `lstat` 回退 + 超 `50,000` 条目 fail-closed。
    2. `tests/strict-fs-quota.test.ts`：11 组 C1/C3/C5 并发配额与防绕过单测（覆盖 Round 1 & Round 2 全部 PoC）。
    3. `deploy/docker-compose.yml` & `apps/control-plane/src/docker-scaler.ts`：Worker `UV_THREADPOOL_SIZE=16`（主 `worker-1/2` 与弹性 `worker-3..5` 一致继承并纳入环境漂移检测）。
    4. `deploy/docker-compose.sandbox-vm.yml` & `deploy/docker-compose.bench.yml`：`MOCK_LLM_REASONING_*` 环境变量透传。
  - **原 Batch 2（`mock-llm`）已彻底取消**：旧合成剧本路径作废，将在 Batch 1 完成上线后**新建独立 Task**，从第一性原理重新规划面向原生 DSH Trace 的有状态回放器。

## 2. 等用户拍板
- Batch 1 已全部闭环上线；新 Task（`mock-llm` 原生 DSH Trace 有状态回放器）的引擎选型与初始轨迹池待用户确认。

## 3. 进行中
- 无（本任务已结单）。

## 4. 遗留与已知问题
- 原 500c 压测实证根因：`strict-fs-plugin.ts` 每次 `write` 触发最多 50,000 文件串行 `lstat` 且写完立刻清空缓存 + 无 singleflight，打死 4 线程 libuv，单次 815B `write` 最慢达 `252.68s`（p95 `160.3s`）。（已彻底修复并上线）
- 独立强模型 L2 对抗 Review 3 轮全记录：
  - Round 1 (`history/findings/round-1.md`)：5 P0 + 4 P1 + 2 P2 -> 全部根因修复（15/15 PoC 复验关闭 + 100 并发死锁压测通过）。
  - Round 2 (`history/findings/round-2.md`)：2 P0 + 1 P1 -> 全部根因修复（引入 `@deepseek-ai/dsh-fs-patch` 原生 `applyHunks` + 无 hunk `moveFile` CRLF 计算 + `QuotaWriteLease` 扫描后有效基数）。
  - Round 3 终审：7/7 Round-2 PoC + 7/7 新增边界探针全通过，**0 P0 / 0 P1 / 0 P2，`OVERALL VERDICT: PASS`**。

## 5. 完成
- **代码提交与推送**：`DinkerLay/dsh-server` `main` 提交 `423eb16`（本地 `pnpm run build` 12/12 PASS、`pnpm run typecheck` 0 errors、`vitest` 4 文件 31/31 PASS、`docker compose config` 双机叠加验证 PASS）。
- **GCP VM-1 (`dsh-server-vm`, `34.94.211.6`, `us-west2-b`) 上线验收（2026-12-31 18:18 UTC）**：
  - `/opt/dsh-server` fast-forward 至 `423eb16`（线上 `deploy/Caddyfile` 保留未受影响），重新构建 `dsh-server:v2`（`pnpm install --frozen-lockfile && pnpm run build` 12/12 PASS）并滚动重建 `gateway` / `control-plane` / `worker-1` / `worker-2`（`postgres` / `redis` / `caddy` 零中断）。
  - **7+3 集群健康**：VM-1 全部 7 容器 `Up (healthy)`；VM-2（`dsh-sandbox-vm`, `10.168.0.10`）3 个生产沙箱（`sandbox-light-1`、`sandbox-heavy-1`、`sandbox-heavy-2`）在 Redis 在线心跳正常（`bwrapAvailable=true`），外网 IP 严格 `NONE_AIRGAPPED`。
  - **线上生效核验**：`worker-1` 与 `worker-2` 均实测 `UV_THREADPOOL_SIZE=16`；容器内 `/app/packages/server-plugin/dist/strict-fs-plugin.js` 与 `/app/apps/control-plane/dist/docker-scaler.js` 均已包含新符号；公网 `https://dsh.dongdesign.uk/health` 返回 HTTP 200（`onlineWorkers: 2, onlineSandboxes: 3`），`/ops` 返回 HTTP 302。
  - **生产数据零破坏**：PostgreSQL 只读核验 `users = 12`、`provider_keys (deepseek) = 2` 完好无损。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` L2 流程（A2 不变量、B2 修根因不加旁路、C1 改前必败→改后通过、C3 并发与安全边界、E2 独立 Review Subagent 隔离验证）。
- **核心不变量（Batch 1 全部落地验证）**：
  - **INV-FS-1（并发去重与增量缓存）**：同用户 N 路并发 `writeText/writeBytes/editText/patchText` 共享同一次 singleflight 目录扫描（≤1 次全量扫描），且写后按真实字节增量更新缓存（30s TTL），绝不清空重扫。
  - **INV-FS-2（配额安全 Fail-Closed 防绕过）**：当缓存估算达到配额阈值（≥85% 或预测超额）时，必须触发一次 fresh singleflight 全量重扫，确保外部 `bash` 进程直接写盘也无法绕过 `workspaceQuotaMb` 硬限制（严格抛 `FS_TOO_LARGE`）。
  - **INV-FS-3（并发安全与错误不污染）**：singleflight 扫描失败时立即清理 `pendingSizeScans`，绝不永久缓存失败 Promise；`deleteFile` / `moveFile` 同步更新/重算缓存避免虚高拒绝。
- **生产红线**：VM-2 保持纯内网无公网 IP（`NONE_AIRGAPPED`），生产数据（原有 12 用户与 2 个 DeepSeek 密钥）零改动。
