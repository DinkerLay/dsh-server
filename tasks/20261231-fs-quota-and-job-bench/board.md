# Task Board: `20261231-fs-quota-and-job-bench` (L2 — Batch 1 Only; Batch 2 Split to New Task)

## 1. 级别与已定决策
- **变更级别**：**L2**（并发文件系统配额状态机与防绕过安全边界；不改 DB Schema 与跨层 API 契约）。
- **任务范围调整（2026-12-31，用户拍板）**：
  - **本任务仅完成并上线 Batch 1 (`DinkerLay/dsh-server`)**：
    1. `packages/server-plugin/src/strict-fs-plugin.ts`：并发 singleflight 目录扫描 + 30s TTL 增量记账 + 原子 `inFlightWriteBytes` 突发预留 + 逼近/大写入/超额 fail-closed 重扫 + 并发扫描期正增量保留 + `editText(replaceAll=true)` 放大防绕过 + `moveFile` 目录偷渡防绕过 + `dirSizeCache` 有界淘汰。
    2. `tests/strict-fs-quota.test.ts`：7 组 C1/C3 并发配额与防绕过单测。
    3. `deploy/docker-compose.yml`：Worker `UV_THREADPOOL_SIZE=16`（弹性扩出的 `worker-3..5` 经 `docker-scaler.ts` 自动继承）。
    4. `deploy/docker-compose.sandbox-vm.yml`：`MOCK_LLM_REASONING_*` 环境变量透传。
  - **原 Batch 2（`mock-llm`）已彻底取消**：旧合成剧本路径作废，将在 Batch 1 完成上线后**新建独立 Task**，从第一性原理重新规划面向原生 DSH Trace 的有状态回放器。

## 2. 等用户拍板
- Batch 1 无阻塞决策；Batch 2（新 Task 的 `mock-llm` 选型与轨迹池）待 Batch 1 验收完成后由用户拍板。

## 3. 进行中
- 提交推送 Batch 1 到 `DinkerLay/dsh-server` `main` → 部署更新 GCP VM-1 (`dsh-server-vm`) → 验证 7+3 线上集群健康、`UV_THREADPOOL_SIZE=16` 生效与生产数据零破坏。

## 4. 遗留与已知问题
- 原 500c 压测实证根因：`strict-fs-plugin.ts` 每次 `write` 触发最多 50,000 文件串行 `lstat` 且写完立刻清空缓存 + 无 singleflight，打死 4 线程 libuv，单次 815B `write` 最慢达 `252.68s`（p95 `160.3s`）。（已彻底修复）
- 独立强模型 L2 对抗 Review 3 轮全记录：
  - Round 1 (`history/findings/round-1.md`)：5 P0 + 4 P1 + 2 P2 -> 全部根因修复（15/15 PoC 复验关闭 + 100 并发死锁压测通过）。
  - Round 2 (`history/findings/round-2.md`)：2 P0 + 1 P1 -> 全部根因修复（引入 `@deepseek-ai/dsh-fs-patch` 原生 `applyHunks` + 无 hunk `moveFile` CRLF 计算 + `QuotaWriteLease` 扫描后有效基数）。
  - Round 3 终审：7/7 Round-2 PoC + 7/7 新增边界探针全通过，**0 P0 / 0 P1 / 0 P2，`OVERALL VERDICT: PASS`**。

## 5. 完成
- Batch 1 代码修复 + 11/11 `strict-fs-quota.test.ts` + 独立 3 轮 L2 对抗 Review PASS（待提交推送与 GCP VM-1 线上验收）。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` L2 流程（A2 不变量、B2 修根因不加旁路、C1 改前必败→改后通过、C3 并发与安全边界、E2 独立 Review Subagent 隔离验证）。
- **核心不变量**：
  - **INV-FS-1（并发去重与增量缓存）**：同用户 N 路并发 `writeText/writeBytes/editText/patchText` 共享同一次 singleflight 目录扫描（≤1 次全量扫描），且写后按真实字节增量更新缓存（30s TTL），绝不清空重扫。
  - **INV-FS-2（配额安全 Fail-Closed 防绕过）**：当缓存估算达到配额阈值（≥85% 或预测超额）时，必须触发一次 fresh singleflight 全量重扫，确保外部 `bash` 进程直接写盘也无法绕过 `workspaceQuotaMb` 硬限制（严格抛 `FS_TOO_LARGE`）。
  - **INV-FS-3（并发安全与错误不污染）**：singleflight 扫描失败时立即清理 `pendingSizeScans`，绝不永久缓存失败 Promise；`deleteFile` / `moveFile` 同步更新/重算缓存避免虚高拒绝。
  - **INV-MLLM-1（零 E2BIG）**：任何超过 `16 KiB` 的 fixture/test 文件必须通过 `write` 工具落盘，绝不塞入 `bash argv`。
  - **INV-MLLM-2（原生 DSH 后台 Job 状态机）**：`bash` 返回 `[still running after ...; moved to background job <id>]` 且 `job_output` 可用时，自动发出 `job_output({ job_id, wait: true, timeout_ms: 120000 })`，不错误递增场景 `stepIdx`，且设置最大等待次数上限防死循环。
- **生产红线**：VM-2 保持纯内网无公网 IP（`NONE_AIRGAPPED`），压测完必须恢复干净生产环境（原有 12 用户与 2 个 DeepSeek 密钥零改动）。
