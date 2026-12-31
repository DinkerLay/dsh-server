# Task `20261231-resource-isolation`

- **级别**：**L2**（核心资源隔离不变量 + 网关 500+ 并发硬化 + 跨模块容器级 CPU 遥测 + 持续补位全题库压测模式）
- **基线 Commit**：`dda77a4`（`main`）
- **目标硬件基线**：Los Angeles GCP `e2-standard-8`（AMD EPYC 7B12，4 物理核 × 2 SMT = 8 vCPU，SMT 配对 `(0,4)(1,5)(2,6)(3,7)`；15.61 GiB RAM，Swap = 0；Docker 29.10.2 `systemd` + `cgroup2fs`）

## 目录索引

- [plan.md](./plan.md) — 严格零超卖资源总账、不变量（`ISO-1` ~ `ISO-6`）、4 批改造方案、50u×10 持续补位压测设计及实机破坏性验收标准
- [board.md](./board.md) — 唯一活台账（`dev-rules-v2.md` F3 六段固定结构）
- `history/findings/` — 独立 Review Subagent 复查报告
- `history/evidence/` — LA 8C16G 破坏性隔离证伪日志 & 50u×10 全题库持续补位压测报告
