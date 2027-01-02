# Task: `20270102-stress-exec-long-horizon-sse` (L2/L3)

## 范围与目标
配合 `DinkerLay/mock-llm#1` 压测体系重构，解决 `dsh-server` 侧影响“真实工具 100% 准确可执行”和“100–200 轮长会话 SSE/WS 承载稳定性验证”的底层缺陷与观测盲区：
1. 修复 `packages/cluster-core/src/sandbox-profile.ts` 漏掉 16 个 `heavy`-only 包/命令导致的 `light` 沙盒误路由 `ModuleNotFoundError` / `command not found`；
2. 补齐 `apps/worker/src/scoped-web-server.ts` HTTP 写背压及 Gateway/Worker `server.requestTimeout = 0` 长流防护；
3. 更新 bench 编排默认 `DSH_MOCK_LLM_CONTEXT_WINDOW=500000`（400K–500K 区间）与 `MOCK_LLM_PROFILE`；
4. 升级 `benchmarks/cluster-e2e-load.ts` 支持 100–500 轮长会话模式、分轮段退化曲线、无 32 KiB 截断的 `[SSE_OK]` 完整性断言、逐轮工具成功率统计及周期性 WS 重连快照探针。

## 关联 Issue & 分支
- `DinkerLay/dsh-server` Issue: https://github.com/DinkerLay/dsh-server/issues/2 (`dev` -> `main` PR)
- `DinkerLay/mock-llm` Issue: https://github.com/DinkerLay/mock-llm/issues/1 (`dev` -> `main` PR)

## 基线 Commit（开工前冻结）
- `DinkerLay/dsh-server`: `7972fa82d2d95512c7eaa0f04f49fde7cee5329e` (`main`)
- `DinkerLay/mock-llm`: `83d8f81961adad074360529f6ca755a1fcf33f1c` (`main`)

## 入口索引
- [plan.md](./plan.md) — 锁定契约（A5）、核心不变量（A2: `INV-S6..INV-S9`）与验收标准
- [board.md](./board.md) — 唯一活台账（`dev-rules-v2.md` F3 六段固定结构）
- `history/{findings,evidence,log}/` — C1 改前必败日志、C5 验收证据与独立对抗复查报告
