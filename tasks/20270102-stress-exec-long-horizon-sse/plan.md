# Plan: `dsh-server` Sandbox Routing Parity & 100–200 Turn Long-Horizon SSE Verification

> 严格遵循 `dev-rules-v2.md`（总纲：正确性 + 第一性；原则 A1–A5, B1–B7, C1–C5, D1–D8, E1–E6, F1–F4）。
> 跨仓关联计划：`DinkerLay/mock-llm/tasks/20270102-stress-exec-long-horizon-sse/plan.md`（Issue `#1` ↔ `#2`）。

## 1. 不变量清单（唯一真相，对应 `dev-rules-v2` A2 / B1）
- **`INV-S6`（Light / Heavy 沙盒路由与镜像包清单 100% 一致）**：
  - `packages/cluster-core/src/sandbox-profile.ts` 必须将所有仅安装于 `deploy/Dockerfile.sandbox-heavy` 而未安装于 `deploy/Dockerfile.sandbox-light` 的包与 CLI 工具分类为 `'heavy'`：
    `openpyxl`、`docx` / `python-docx`、`pptx` / `python-pptx`、`reportlab`、`fitz` / `pymupdf`、`pypdf`、`pdfplumber`、`pdftoppm`、`pdfinfo`、`pdftotext`、`flask`、`fastapi`、`httpx`、`lxml`（以及已有科学计算/编译/前端打包工具链）。
  - 纯 Shell/Git/SQLite/Python stdlib/Node 标准命令仍路由至 `'light'`，避免过度挤占 `heavy` 节点槽位。
- **`INV-S7`（Worker HTTP 流写背压 + Gateway/Worker 长流超时防护）**：
  - `apps/worker/src/scoped-web-server.ts` 的 `writeFetchResponse` 在 `res.write(chunk.value)` 返回 `false` 时必须 `await` `drain`（同时监听 `abort`/`close`/`error` 防挂死与监听器泄漏）。
  - `apps/gateway/src/server.ts` 与 `apps/worker/src/server.ts` 显式设置 `server.requestTimeout = 0`，避免长会话场景触发 Node 300s 默认请求超时。
- **`INV-S8`（400K–500K 长会话压测上下文窗口）**：
  - `deploy/docker-compose.bench.yml` 与 `deploy/docker-compose.bench.vpc.yml` 透传 `DSH_MOCK_LLM_CONTEXT_WINDOW`（默认 **`500000`**）与 `MOCK_LLM_PROFILE`（支持 `stress-exec`），在压缩前压实 1.5–2 MB 大上下文并在 100–200 轮合理触发 1–4 次 DSH 自动 Compaction。
- **`INV-S9`（100–200 轮长会话压测观测与 SSE 完整性断言）**：
  - 抽取可单测的纯逻辑模块 `benchmarks/long-horizon-metrics.ts`（单一真相 B1，供 `cluster-e2e-load.ts` 与 `tests/stress-long-horizon.test.ts` 共用）：
    - 分轮段退化分桶（`T1–20 / T21–50 / T51–100 / T101–150 / T151–200`）统计 TTFT、单轮 E2E、最大帧间停顿 `maxInterFrameGapMs`、流式帧数、工具错误率与 Worker RSS 漂移；
    - 端到端 `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` 校验器（配合滑动尾部窗口，消除 `observedText < 32_768` 截断 Bug）；
    - 逐轮工具执行事件统计（`tool/call` vs `tool/result` 错误率）。
  - `benchmarks/cluster-e2e-load.ts`：放开 `--chain-turns` 至 `500`、新增 `--mode=long-horizon`、`--verify-sse-integrity`、`--ws-reconnect-every=N`、`--stress-mode=task-per-turn|stateful-project`，修正显式 `--chain-turns > 1` 时不被默认 `multiTurnRatio=0.35` 冲掉的问题，并按需临时抬高并无损恢复 `workspaceQuotaMb`。

## 2. 分块与验收计划
- **Block 0**：建 Task 包 + 编写 `tests/stress-long-horizon.test.ts` 改前必败用例（在基线 `7972fa8` 上验证失败并归档 `history/evidence/pre-fail-baseline.log`）。
- **Block 2**：落地 `sandbox-profile.ts`、`scoped-web-server.ts`、Gateway/Worker `requestTimeout = 0`、bench compose 500K 窗口、`benchmarks/long-horizon-metrics.ts` 与 `benchmarks/cluster-e2e-load.ts`，全仓编译与单测全绿。
- **Block 3**：与 `mock-llm` 联合进入独立强模型对抗评审（Round 1..N 直至 0 P0 / 0 P1 PASS）并将反例转正为永久单测。
- **Block 4**：推送 `dev` 分支并创建关联 Issue `#2` 的 PR。
