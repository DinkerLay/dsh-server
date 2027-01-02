# Task Board: `20270102-stress-exec-long-horizon-sse` (L2/L3)

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨仓沙盒路由校准、Worker/Gateway 长流与背压加固、400K–500K 压测窗口与 100–200 轮长会话 SSE 承载验证器）。
- **已定决策（2027-01-02，用户拍板）**：
  1. 压测默认 `DSH_MOCK_LLM_CONTEXT_WINDOW` 设为 **`500000`**（400K–500K 合理水平，环境变量可覆写）。
  2. 通过 GitHub Issue（`dsh-server#2` ↔ `mock-llm#1`）+ 独立 `dev` 分支开发并提 PR（`dsh-server#3`、`mock-llm#2`）交付，绝不直接推送 `main`。
  3. 严格按 `dev-rules-v2.md` 执行 C1 改前必败、C5 反例转正与全新干净上下文对抗审计；并与最新 `origin/main@f7f4cd9`（内核 cgroup v2 隔离 + 统一 `dsh-sandbox-heavy:v2` 镜像 + VM-2 物理绑核）无损融合。

## 2. 等用户拍板
- 待用户评审并合入 PR [`DinkerLay/dsh-server#3`](https://github.com/DinkerLay/dsh-server/pull/3) 与 [`DinkerLay/mock-llm#2`](https://github.com/DinkerLay/mock-llm/pull/2)（`dev` -> `main`，均已解决与最新 `main` 的冲突）。

## 3. 进行中
- 无（冲突解决、全量编译含原生 C proxy、测试验证与 findings 精简均已完成，可合并 PR）。

## 4. 遗留与已知问题
- **环境说明**：当前远程开发机未安装 `bwrap` 且未启动本地 PostgreSQL/Redis，因此既有环境依赖型集成套件（`sandbox-kernel-isolation.test.ts` Test 3 及 `sandbox-tiers-queue.test.ts` 中 `bwrap` 用例与 PG/Redis 实时连接用例）需在集群/CI 环境复验；本次 12/12 workspace packages 编译（含原生 C `apps/sandbox-runner/dist/dsh-sandbox-proxy`）、全量 TypeScript 检查、benchmark 严格类型检查、25/25 压测/超时/header 单测、4/4 非 bwrap `sandbox-kernel-isolation` 单测及 3/3 `sandbox-tiers-queue` 分类器/调度单测均 100% 通过。
- **架构对齐说明**：由于最新 `origin/main` 已将 `sandbox-light-1` 切换为统一 `dsh-sandbox-heavy:v2` 镜像并启用内核 cgroup v2 隔离与 3s MLFQ 降权，`sandbox-profile.ts` 采纳 `origin/main` 按单核实测耗时校准的 CPU-cost 分类器，仅择优合入安全边界补丁，避免把轻量命令误溢出至 5 核 Heavy 池。另注：`deploy/Dockerfile.sandbox-light` 仍遗留在 `main` 仓库中，后续如不再使用建议显式标记废弃或移除。

## 5. 完成
- **Issue 与 PR 初始化**：创建 [`DinkerLay/dsh-server#2`](https://github.com/DinkerLay/dsh-server/issues/2) / PR [`#3`](https://github.com/DinkerLay/dsh-server/pull/3)（关联 [`DinkerLay/mock-llm#1`](https://github.com/DinkerLay/mock-llm/issues/1) / PR [`#2`](https://github.com/DinkerLay/mock-llm/pull/2)），切出 `dev` 分支并初始化任务包。
- **Block 0（C1 改前必败基线）**：归档 `history/evidence/pre-fail-baseline.log`（基线 `7972fa8` 上 6 失败 / 1 通过）。
- **Block 2（`dsh-server` 传输加固、压测窗口与长会话承载验证器）**：
  - `apps/gateway/src/server.ts`、`apps/worker/src/server.ts`、`apps/worker/src/scoped-web-server.ts`：Node 22 超时策略（`server.timeout = 0` 保障长流 + 遵循 `keepAliveTimeout < headersTimeout <= requestTimeout` 约束：Gateway `130s / 131s / 180s`、Worker `65s / 66s / 120s`，兼顾 Slowloris 防护、大附件上传与 `elastic-dataplane.test.ts`）；Gateway `proxyHttpOnce` 对 SSE 禁用 120s 上游超时（`proxyReq.setTimeout(0)` + `flushHeaders()`）、上游异常/提前关闭统一 `res.destroy()`、客户端断连同步销毁 `activeProxyRes`/`proxyReq` 且跳过已关闭 `res` 的回退写入；Worker `ScopedWebServer.writeFetchResponse` 异步 `drain` 背压、多值 `Set-Cookie`、`res.once('close'/'error')` 取消上游 reader、`writeHead`/写入错误传播与防预关闭泄漏。
  - `apps/control-plane/src/docker-scaler.ts` & `deploy/docker-compose.{bench,bench.vpc,sandbox-vm}.yml`：默认 `DSH_MOCK_LLM_CONTEXT_WINDOW=500000`，`listEnvDriftedWorkers` 增补 `DSH_MOCK_LLM_CONTEXT_WINDOW` 漂移检测，透传 `MOCK_LLM_*` 压测参数。
  - `benchmarks/{long-horizon-metrics,adaptive-timeout,cluster-e2e-load}.ts`：严格对齐实装 `@deepseek-ai/dsh-*@0.4.0-rc.2` 线协议（`assistant-stream` `frame.chunk` & `start` 重置、非正文 chunk 过滤、`assistant/message`、`tool/result` 前台 bash 与后台 `job_output` 失败标记、`SurfaceOp` compaction `replace` 跳过、`StateStreamGuard` 跨流防竞争与轮间 idle/seq 追踪、关闭 SSE 校验时可空 `sseIntegrityPassPct: null`、`--mode=long-horizon` 与 `--chain-turns` 最高 500、分轮次退化表 `T1-20`..`T151-200`）。
- **Block 4（合并最新 `origin/main@f7f4cd9` 冲突解决与架构融合）**：
  - `packages/cluster-core/src/sandbox-profile.ts`：采纳 `origin/main` 统一镜像 CPU-cost 分类器（保持 `<250ms` Light vs `>=300ms` Heavy 实测标定），仅择优叠加安全边界补丁（`BASH_ENV`/`PYTHONSTARTUP`、`find -exec`、Python `-RW`/`-RX`/`-Rmpytest`/版本化 `python3.x`/`--`、bash `-o`/`-O`/`--`、`/bin/env` 及重型传递依赖 `mpmath`/`pdfminer`/`pypdfium2`/`flask`/`werkzeug`/`jinja2`/`pydantic`/`pydantic_core`）。
  - `benchmarks/cluster-e2e-load.ts` & `benchmarks/adaptive-timeout.ts`：无损融合 `origin/main` 的 `[MOCK_LLM_TOOL_INFRA_FAILURE]` -> `sandbox_infra_error` 判定与 `dev` 的 `StateStreamGuard` / `TailWindowBuffer` / SSE 完整性验证。
  - `deploy/docker-compose.sandbox-vm.yml`：100% 保留 `origin/main` 物理绑核（`0-1`/`2-6`/`7`）、单 Heavy 拓扑与 `dsh-sandbox-heavy:v2`，仅追加 4 行 `MOCK_LLM_*` 透传变量。
  - 精简 `history/findings/round-{3..11}-clean-context.md` 为 `history/findings/clean-context-audit-summary.md`。
  - **最终验证**：`pnpm run build`（12/12 packages + 原生 C `dsh-sandbox-proxy`）+ `pnpm run typecheck` + `tsc --noEmit`（benchmarks）+ Vitest **25/25 PASS** + `sandbox-kernel-isolation` **4/4 非 bwrap PASS** + `sandbox-tiers-queue` **3/3 单元 PASS**（归档 `history/evidence/dsh-server-tests.log`）。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` 全流程（A2/A5/B1/C1/C5/D7/E1–E6/F3）。
- **分支红线**：全部变更提交于 `dev` 分支并通过 PR 交付，绝不直接推送 `main`。
- **生产红线**：不破坏任何现有多租户隔离、RBAC、配额与沙盒 Containment 语义。
