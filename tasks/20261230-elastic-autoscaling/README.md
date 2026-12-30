# Task: `20261230-elastic-autoscaling` — 动态弹性扩缩容、双向资源互让、过载保护与 8C16G 标准压测

- **规范依据**：`dev-rules-v2.md`（v2.0，2026-12-22 起现行）
- **变更分级**：**L3**（跨层契约变动 + 核心调度/弹性状态机 + 容器编排拓扑改造 + 实机自证伪压测）
- **基线 Commit**：`a015105`（已验证：29/29 测试全绿、8C16G 洛杉矶生产集群 `e2-custom-8-16384` 已运行 `ee31cbd`）
- **目标生产环境**：GCP 洛杉矶 `dsh-server-vm`（`us-west2-b`，8 vCPU AMD EPYC 7B12 / 16 GB RAM，静态 IP `34.94.211.6`，公网入口 `https://dsh.dongdesign.uk`）

## 目录索引（按 F2 规范）

| 文件 / 目录 | 职责 | 阅读时机 |
| :--- | :--- | :--- |
| [`README.md`](./README.md) | 任务范围、基线 commit 与入口索引 | 首次进入任务时读 |
| [`plan.md`](./plan.md) | 不变量、跨层契约改动（`Contract-Change:`）、分块计划、每块「必删旧假设/旧结构清单」、行为验收口径 | 接棒与开工前必读 |
| [`board.md`](./board.md) | 唯一活台账（固定六段：已定决策 / 等用户拍板 / 进行中 / 遗留 / 完成 / 执行规则与红线） | 新会话接棒只读 `plan.md` + `board.md` |
| [`history/findings/`](./history/findings/) | 独立 Review Subagent 对抗复查报告（强制标明「（跑）」/「（读）」） | 复查与追责时读 |
| [`history/evidence/`](./history/evidence/) | 8C16G 实机自证伪（C5）日志、标准压测报告、PG `session_events` 落盘核验证据 | 终验与交付时读 |
| [`history/log/`](./history/log/) | 改前必败 / 改后必过双跑自证日志（E1） | 按需追查 |
