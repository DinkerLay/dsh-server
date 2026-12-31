# Task `20261231-vpc-sandbox-workloads` — 双机 VPC 沙盒物理拆机 + L-6 热驱逐修复 + 真实用户“做事”多轮长会话压测

- **任务级别**：**L2**（双机 VPC 网络/共享存储拆机部署 + 核心 `softRebalanceIdle` 热用户保护 + 真实多轮工作负载压测套件）
- **基线 Commit**：`56a3085`
- **目标主机拓扑（GCP `us-west2-b` 洛杉矶同区 VPC `default`）**：
  - **VM-1 (`dsh-server-vm`, `10.168.0.9`, `e2-custom-8-16384`, 8C16G)**：公网入口机，彻底剥离本地 `sandbox-1/2`，仅跑 `Caddy + Gateway + Control Plane + PostgreSQL 16 + Redis 7`（物理核 0 `dsh-protected.slice`）+ **纯 `Worker` 弹性池**（物理核 1–3 `dsh-elastic.slice`）。
  - **VM-2 (`dsh-sandbox-vm`, 新建同区 VPC `e2-custom-8-16384`, 8C16G / 60GB SSD)**：重型共享计算沙盒机，不挂 `https-server` 公网标签，服务端口严格绑定 VPC 内网 IP，经 VPC 内网 NFSv4 挂载共享 `/var/lib/dsh-server/users` 与 Redis 沙盒池（`sandbox-heavy-1/2`），配备全栈重型工具链（Node 24 / TS / `esbuild` / `vite` + Python `numpy`/`pandas`/`scipy`/`matplotlib`/`pytest` + `gcc`/`g++`/`cmake`/`gdb`/`sqlite3`/`jq`/`git`/`rg`）。
- **任务包文档**：
  - [`plan.md`](./plan.md) — 唯一架构与不变量规格（`VPC-1` ~ `VPC-6`）
  - [`board.md`](./board.md) — 唯一活台账
  - `history/findings/` — 独立 L2 Review 审查报告
  - `history/evidence/` — 双机 VPC 隔离实证与 500 并发“真实做事”压测证据
