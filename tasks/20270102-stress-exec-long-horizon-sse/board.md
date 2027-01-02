# Task Board: `20270102-stress-exec-long-horizon-sse` (L2/L3)

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨仓沙盒路由一致性修复、Worker/Gateway 长流与背压加固、400K–500K 压测窗口与 100–200 轮长会话 SSE 承载验证器）。
- **已定决策（2027-01-02，用户拍板）**：
  1. 压测默认 `DSH_MOCK_LLM_CONTEXT_WINDOW` 设为 **`500000`**（400K–500K 合理水平）。
  2. 通过 GitHub Issue（`dsh-server#2` ↔ `mock-llm#1`）+ 独立 `dev` 分支开发并提 PR 交付。
  3. 严格按 `dev-rules-v2.md` 执行 C1 改前必败、C5 反例转正与 E2 独立对抗评审。

## 2. 等用户拍板
- 待用户评审并合入 `dev` -> `main` Pull Request（及回应用户此前暂存的一个问题）。

## 3. 进行中
- 提交 `dev` 分支推送与 GitHub Pull Request 创建。

## 4. 遗留与已知问题
- **环境说明**：当前远程开发机未安装 `bwrap` 且未启动本地 PostgreSQL（`127.0.0.1:5432`），因此既有环境依赖型集成套件（`sandbox-tiers-queue` 中 3 条 bwrap 用例与 `arch-hardening-v2` PG 用例）需在带 Docker/bwrap/PG 的集群或 CI 环境中执行；本次涉及的 12 个 workspace package 构建、全量 TypeScript 检查、benchmark 严格类型检查与 17 项 Vitest 单元/回归测试均 100% 通过。
- Round-1 审计发现的全部 P1/P2 与 Round-2 附带的 R2-P2-2（过滤 `thought` 思考增量）均已修复并回归通过。

## 5. 完成
- **Issue 与分支初始化**：创建 [`DinkerLay/dsh-server#2`](https://github.com/DinkerLay/dsh-server/issues/2)（关联 [`DinkerLay/mock-llm#1`](https://github.com/DinkerLay/mock-llm/issues/1)），切出 `dev` 分支（基线 `7972fa8`）并初始化任务包。
- **Block 0（C1 改前必败基线）**：归档 `history/evidence/pre-fail-baseline.log`（未修改基线 `7972fa8` 上 6 失败 / 1 通过）。
- **Block 2（`dsh-server` 传输加固与长会话压测改造）**：
  - `packages/cluster-core/src/sandbox-profile.ts`：补齐全部重型 Python/Office/PDF 依赖、全部 13 个 `poppler-utils` 二进制与 `fonts-dejavu-core` 字体路由规则，消除 `light` 沙盒误路由导致的 `ModuleNotFoundError`/`command not found`。
  - `apps/worker/src/scoped-web-server.ts`、`apps/worker/src/server.ts`、`apps/gateway/src/server.ts`：实现 `writeFetchResponse` 异步 `drain` 背压与错误/异常/`HEAD` 流防泄漏清理，并将 Gateway/Worker `server.requestTimeout = 0` 以解除 300 秒长流强杀。
  - `deploy/docker-compose.{bench,bench.vpc,sandbox-vm}.yml`：默认 `DSH_MOCK_LLM_CONTEXT_WINDOW` 设为 `500000`，透传 `MOCK_LLM_ROLLING_GC_TURNS`、`MOCK_LLM_STATEFUL_PROJECT_RATIO`、`MOCK_LLM_SSE_INTEGRITY_MARKER`、`MOCK_LLM_MAX_REQUEST_BYTES`。
  - `benchmarks/long-horizon-metrics.ts` & `benchmarks/cluster-e2e-load.ts`：新增 `--mode=long-horizon`、`--chain-turns` 支持至 500、`--stress-mode`（`stateful-project` 合成计划避免无谓采样）、`--verify-sse-integrity` + preflight 检查、滑动窗口 tail buffer、分轮次退化表（`T1-20`..`T151-200`）、`--ws-reconnect-every`、`workspaceQuotaMb` 临时提升与自动回滚、稳态并发采样与默认 503 重试。
  - 验证：`pnpm run build`（12 packages）+ `pnpm run typecheck` + `tsc --noEmit`（benchmarks）+ Vitest **17/17 PASS**（归档 `history/evidence/dsh-server-tests.log`）。
- **Block 3（E2/E5/D7 独立对抗审计）**：
  - Round-1（`FAIL`: 0 P0 / 6 P1 / 5 P2，归档 `history/findings/round-1.md`）-> 全量修复并补充 C5 反例回归测试。
  - Round-2（**`PASS`: 0 P0 / 0 P1**，归档 `history/findings/round-2.md`）-> 顺带清零 R2-P2-2（过滤 `thought` 帧）并重跑验证 17/17 PASS。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` 全流程（A2/A5/B1/C1/C5/D7/E1–E6/F3）。
- **分支红线**：全部变更提交于 `dev` 分支并通过 PR 交付，绝不直接推送 `main`。
- **生产红线**：不破坏任何现有多租户隔离、RBAC、配额与沙盒 Containment 语义。
