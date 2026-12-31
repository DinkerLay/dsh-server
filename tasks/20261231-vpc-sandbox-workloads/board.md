# Board: `20261231-vpc-sandbox-workloads`

> 唯一活台账，遵循 `dev-rules-v2.md` F3 六段固定结构。

---

## 1. 级别与已定决策

- **任务级别**：**L2**
- **基线 Commit**：`56a3085`
- **已定决策**：
  1. 保留现有 LA 8C16G (`dsh-server-vm`, `10.168.0.9`) 作为纯应用机（Gateway + Control Plane + PG + Redis + Caddy + 纯 Worker 池），彻底去掉本地 `sandbox-1/2`。
  2. 新开同区 `us-west2-b` VPC 8C16G 机器 (`dsh-sandbox-vm`, `e2-custom-8-16384`, 60GB SSD) 作为独立重型共享沙盒计算节点，经 VPC 内网 NFSv4 共享用户工作区 + Redis 沙盒池直连。
  3. 同步修复上轮发现的 `L-6`（`softRebalanceIdle` 15s 热用户保护），并新建 5 类“真实用户做事”多轮长会话压测套件（前端 HTML/OpenUI + 多步排障 TerminalBench + 多文件 Debug Loop + 重数据分析报告 + 经典多轮 Coding），先以 500 并发口径实测双机 VPC 集群。

---

## 2. 等用户拍板

- 无阻塞（用户已确认新开 8C16G VPC 沙盒机并按 500 并发拆机落地）。

---

## 3. 进行中

- 任务已全部完成并验收归档（准备提交最终文档与证据并推送 `origin/main`）。

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| L-6 | `softRebalanceIdle` 缺少近期活跃宽限期与在途 HTTP RPC 保护，导致新 Worker 上线时误驱逐热用户 | **已彻底关闭**（Batch 2 `6248eaf` + Round-2 PASS + 实机 500 并发 `userInitErrors=0`） | 已归档 |
| N-1 | VPC 内网 NFSv4.2 适合 1–3 台沙盒机现阶段拆机；未来扩到 5–10 台沙盒机跑海量 `npm install` 时需升级独立存储机 / Remote-FS Seam + 本地 NVMe | 架构演进记录 | 后续 L2 任务 |
| N-2 | 50 用户全在初始 18s 同时挤入 2 台基线 Worker 时，前 25s 触发 956 次 Gateway 503 退避（之后 227s 为 0）；若常规基线需承载瞬时 500 并发冷启动突发，可将基线 Worker 调为 3 台或开启预热扩容 | 容量规划建议 | 生产调优参考 |

---

## 5. 完成

- 任务包初始化：`README.md`、`plan.md`、`board.md` 已创建。
- **Infra Prep + Air-Gap 改造**：在 `avid-stratum-455413-m8 / us-west2-b` 创建非抢占按需 `dsh-sandbox-vm`（8C16G `e2-custom-8-16384`, 60GB PD-SSD, VPC `10.168.0.10`），摘除 `external-nat` 公网 IP 变为**纯内网完全断网隔离沙盒机**（实测外网不可达、VM-1 跳板 SSH 可管），配齐 NFSv4.2 `actimeo=0,lookupcache=none` 强一致性挂载与双机 `/32` `DOCKER-USER` 防火墙。
- **Batch 1~3 + Round-1 修复 + Round-2 Independent L2 Review `PASS` (`389d84e`)**：双机 Compose（`app-only`/`sandbox-vm`/`bench.vpc`）、重型全栈沙盒镜像（`Dockerfile.sandbox-heavy`）、`L-6` 修复与 C1/C5 单测、Control Plane 分机 `separateSandboxHost` 独立调谐、5 类 108 个“真实用户做事”多轮长会话套件及 `bwrap-runner.sh` 生产适配（`MPLBACKEND=Agg`/`/etc/matplotlibrc`/`/etc/fonts`/`PYTHONDONTWRITEBYTECODE=1`/`OPENBLAS_NUM_THREADS=1`）。
- **双机 VPC 500 并发“真实用户做事”压测验收 (`dual-vm-500c-realistic-acceptance.md`)**：50 用户 × 10 并发 Session 稳态满载 **500/500** 跑完 **600/600 多轮会话（100.0%）、1,349/1,349 轮对话（100.0%）、0 `userInitErrors`、0 僵尸进程、0 外部 DeepSeek 泄漏**；VM-1 稳态仅占 `47%–60% CPU / 26.4% RAM`，Gateway 峰值 `14.7% CPU / EL p99=23.22ms`。
- **双机纯净生产复原 (`VPC-6`)**：VM-1 严格 7 纯应用容器 + VM-2 严格 2 重型沙盒容器（`mock-llm`、弹性测试 Worker 及临时账号/Key 全部清除），`https://dsh.dongdesign.uk` 健康检查 `200 OK`。

---

## 6. 执行规则与安全红线

| 原则 | 执行口径 |
| :--- | :--- |
| **安全红线** | 保留 VM-1 `.env`、定制 `deploy/Caddyfile`、生产 12 账号与 DeepSeek Key；Redis `6379` 与 NFS `2049` 仅放行 VM-2 内网 IP `/32`；VM-2 沙盒端口仅绑定内网 VPC IP，零公网暴露；压测后彻底卸载 `mock-llm` 与临时测试账号/Key。 |
| **测试与审查** | `L-6` 严格走 C1（改前必红 → 改后全绿）；所有代码提交合并前必须通过独立只读 L2 Review Subagent `PASS`。 |
| **零污染实测** | 压测期 `mock-llm` 与压测驱动不占用 VM-1 任何 CPU/RAM，诚实汇报 100% 实跑指标。 |
