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

- **Batch 3 收尾与独立 L2 Review**：全量单测验证后提交 Batch 3，并派发独立只读 Review Subagent（按 `dev-rules-v2` E2 复核 `VPC-1..VPC-6`），获得 `PASS` 后执行双机 VPC 部署与 500 并发“真实做事”压测。

---

## 4. 遗留与已知问题

| 编号 | 问题描述 | 当前状态 | 去向 |
| :--- | :--- | :--- | :--- |
| L-6 | `softRebalanceIdle` 缺少近期活跃宽限期与在途 HTTP RPC 保护，导致新 Worker 上线时误驱逐 5 名热用户 | **已在 Batch 2 (`6248eaf`) 修复并通过 C1 改前必红→改后必绿验证** | 待双机 500 并发实测确认 `userInitErrors=0` |
| N-1 | VPC 内网 NFSv4 适合现阶段共享工作区零改造拆机；未来若需海量 `npm install` 并发小文件 IO，应升级 Remote-FS Seam + 本地 NVMe | 架构演进记录 | 后续 L2 任务 |

---

## 5. 完成

- 任务包初始化：`README.md`、`plan.md`、`board.md` 已创建。
- **Infra Prep（已完成）**：在 `avid-stratum-455413-m8 / us-west2-b` 创建 `dsh-sandbox-vm`（8C16G `e2-custom-8-16384`, 60GB PD-SSD, VPC `10.168.0.10`），完成 Docker 29.10.2 (systemd cgroup v2)、VPC 内网 NFSv4.2 双向同步验证（`0.267ms` ping / `VPC_NFS_BIDIRECTIONAL_SYNC_OK`）及 VM-1/VM-2 `iptables` `/32` 内网隔离加固。
- **Batch 1 (`892f706` + VPC 槽位/基准配置补齐)**：完成 `deploy/Dockerfile.sandbox-heavy`、`deploy/docker-compose.app-only.yml`、`deploy/docker-compose.sandbox-vm.yml`、`deploy/docker-compose.bench.vpc.yml` 及全部 `docker compose config` 静态校验。
- **Batch 2 (`6248eaf`)**：完成 `L-6`（`UserHostManager.beginHttpRequest()` + `rebalanceIdleGraceMs=15_000`）修复及 C1 先红后绿单元测试。
- **Batch 3**：完成 5 类 108 个“真实用户做事”多轮长会话套件（`benchmarks/realistic-workloads.ts`）、`mock-llm-server.ts` 多轮 `[WORK|...]` 支持、`cluster-e2e-load.ts` 多轮会话驱动与双机独立指标统计。

---

## 6. 执行规则与安全红线

| 原则 | 执行口径 |
| :--- | :--- |
| **安全红线** | 保留 VM-1 `.env`、定制 `deploy/Caddyfile`、生产 12 账号与 DeepSeek Key；Redis `6379` 与 NFS `2049` 仅放行 VM-2 内网 IP `/32`；VM-2 沙盒端口仅绑定内网 VPC IP，零公网暴露；压测后彻底卸载 `mock-llm` 与临时测试账号/Key。 |
| **测试与审查** | `L-6` 严格走 C1（改前必红 → 改后全绿）；所有代码提交合并前必须通过独立只读 L2 Review Subagent `PASS`。 |
| **零污染实测** | 压测期 `mock-llm` 与压测驱动不占用 VM-1 任何 CPU/RAM，诚实汇报 100% 实跑指标。 |
