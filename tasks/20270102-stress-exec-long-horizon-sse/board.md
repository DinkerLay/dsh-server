# Task Board: `20270102-stress-exec-long-horizon-sse` (L2/L3)

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨仓沙盒路由一致性重构、Worker/Gateway 长流与背压加固、400K–500K 压测窗口与 100–200 轮长会话 SSE 承载验证器）。
- **已定决策（2027-01-02，用户拍板）**：
  1. 压测默认 `DSH_MOCK_LLM_CONTEXT_WINDOW` 设为 **`500000`**（400K–500K 合理水平）。
  2. 通过 GitHub Issue（`dsh-server#2` ↔ `mock-llm#1`）+ 独立 `dev` 分支开发并提 PR（`dsh-server#3`、`mock-llm#2`）交付。
  3. 严格按 `dev-rules-v2.md` 执行 C1 改前必败、C5 反例转正与全新干净上下文对抗审计；对多次审计未收敛的模块从**第一性原理与正确性**重构架构。

## 2. 等用户拍板
- 待用户评审并合入 PR [`DinkerLay/dsh-server#3`](https://github.com/DinkerLay/dsh-server/pull/3) 与 [`DinkerLay/mock-llm#2`](https://github.com/DinkerLay/mock-llm/pull/2)（`dev` -> `main`）。

## 3. 进行中
- 无（全部改造、第一性 Fail-Closed 架构重构与双仓验证均已完成，待推送 `dev` 并更新 PR 说明）。

## 4. 遗留与已知问题
- **环境说明**：当前远程开发机未安装 `bwrap` 且未启动本地 PostgreSQL/Redis，因此既有环境依赖型集成套件（`sandbox-tiers-queue` 中 3 条 `bwrap` 用例与 PG/Redis 实时连接用例）需在集群/CI 环境复验；本次涉及的 12/12 workspace packages 编译、全量 TypeScript 检查、benchmark 严格类型检查、25/25 Vitest 单元测试及 `sandbox-tiers-queue` 全部非 bwrap 分类器测试均 100% 通过。
- **架构收敛说明**：针对 Round 5–11 集中在 `sandbox-profile.ts` 手写黑名单 Bash/env 词法解析器上的冷门绕过问题，按第一性原理（`light ⊂ heavy`，走 `heavy` 恒正确）彻底重构为**严格 Fail-Closed 正向白名单架构**，从根源消灭整类解析绕过风险。

## 5. 完成
- **Issue 与 PR 初始化**：创建 [`DinkerLay/dsh-server#2`](https://github.com/DinkerLay/dsh-server/issues/2) / PR [`#3`](https://github.com/DinkerLay/dsh-server/pull/3)（关联 [`DinkerLay/mock-llm#1`](https://github.com/DinkerLay/mock-llm/issues/1) / PR [`#2`](https://github.com/DinkerLay/mock-llm/pull/2)），切出 `dev` 分支并初始化任务包。
- **Block 0（C1 改前必败基线）**：归档 `history/evidence/pre-fail-baseline.log`（基线 `7972fa8` 上 6 失败 / 1 通过）。
- **Block 2（`dsh-server` 传输加固、Fail-Closed 沙盒路由与长会话压测改造）**：
  - `packages/cluster-core/src/sandbox-profile.ts`：**第一性 Fail-Closed 正向白名单架构**（默认 `'heavy'`）：补齐全部重型 Python/Office/PDF 依赖、13 个 `poppler-utils` 与 `fonts-dejavu-core`；仅对短脚本且静态可证明安全的轻量命令（含 `ls`/`jq`/`git`/`sqlite3`/`tar`/`sha256sum`/`python3 -c`/`python3 - <<'EOF'`/`node -e`/Rolling GC）放行 `'light'`；凡含 `env -S`/wrapper/嵌套 shell/`BASH_ENV`/`--rcfile`/`<(...)`/反引号/`$'...'`/无引号 heredoc/`case`/`function`/引用或通配符命令名/非 `-c` Python/未闭合语法者一律 O(N) Fail-Closed 至 `'heavy'`。
  - `apps/gateway/src/server.ts`、`apps/worker/src/server.ts`、`apps/worker/src/scoped-web-server.ts`：Node 22 超时策略（`server.timeout = 0` 保障长流 + `headersTimeout = requestTimeout = 60_000` 防 Slowloris）；Gateway `proxyHttpOnce` 对 SSE 禁用 120s 上游超时（`proxyReq.setTimeout(0)` + `flushHeaders()`）、上游异常/提前关闭统一 `res.destroy()`、客户端断连同步销毁 `activeProxyRes`/`proxyReq` 且跳过已关闭 `res` 的回退写入；Worker `ScopedWebServer.writeFetchResponse` 异步 `drain` 背压、多值 `Set-Cookie`、`res.once('close'/'error')` 取消上游 reader、`writeHead`/写入错误传播与防预关闭泄漏。
  - `apps/control-plane/src/docker-scaler.ts` & `deploy/docker-compose.{bench,bench.vpc,sandbox-vm}.yml`：默认 `DSH_MOCK_LLM_CONTEXT_WINDOW=500000`，`listEnvDriftedWorkers` 增补 `DSH_MOCK_LLM_CONTEXT_WINDOW` 漂移检测，透传 `MOCK_LLM_*` 压测参数。
  - `benchmarks/{long-horizon-metrics,adaptive-timeout,cluster-e2e-load}.ts`：严格对齐实装 `@deepseek-ai/dsh-*@0.4.0-rc.2` 线协议（`assistant-stream` `frame.chunk` & `start` 重置、非正文 chunk 过滤、`assistant/message`、`tool/result` 前台 bash 与后台 `job_output` 失败标记、`SurfaceOp` compaction `replace` 跳过、`StateStreamGuard` 跨流防竞争与轮间 idle/seq 追踪、关闭 SSE 校验时可空 `sseIntegrityPassPct: null`、`--mode=long-horizon` 与 `--chain-turns` 最高 500、分轮次退化表 `T1-20`..`T151-200`）。
- **Block 3（E2/E5/D7 独立干净上下文对抗审计与架构收敛，Round 1–11）**：
  - 全量归档于 `history/findings/round-{1,2}.md` 及 `round-{3..11}-clean-context.md`；Gateway/Worker/Benchmarks/DSH 0.4.0 连续 3 轮（Round 9–11）`0 P0 / 0 P1`，`sandbox-profile.ts` 完成第一性 Fail-Closed 架构重写。
  - **最终验证**：`pnpm run build`（12/12 packages）+ `pnpm run typecheck` + `tsc --noEmit`（benchmarks）+ Vitest **25/25 PASS** + `sandbox-tiers-queue` 非 bwrap 分类器测试 PASS（归档 `history/evidence/dsh-server-tests.log`）。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` 全流程（A2/A5/B1/C1/C5/D7/E1–E6/F3）。
- **分支红线**：全部变更提交于 `dev` 分支并通过 PR 交付，绝不直接推送 `main`。
- **生产红线**：不破坏任何现有多租户隔离、RBAC、配额与沙盒 Containment 语义。
