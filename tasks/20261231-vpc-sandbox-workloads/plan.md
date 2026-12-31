# Plan: `20261231-vpc-sandbox-workloads`（双机 VPC 重型沙盒拆机 + L-6 修复 + 真实“做事”压测）

## 1. 不变量清单（唯一真相，对应 `dev-rules-v2` A2 / B1）

| 编号 | 不变量定义 | 验证方式（C1 / C5） |
| :--- | :--- | :--- |
| **`VPC-1`（零本地沙盒 & 纯 Worker 释放）** | VM-1 (`dsh-server-vm`) 以 `docker-compose.app-only.yml` 运行时，**0 个本地 `sandbox-*` 容器**，弹性 6 vCPU (`1-3,5-7`) 与 `9.5 GiB` 内存 100% 专供 Worker 池；`worker-1/2` 无硬编码 `depends_on: sandbox-1` 阻塞启动。 | `docker compose config` + LA VM-1 `docker ps` 严格 7 容器 + `docker inspect` |
| **`VPC-2`（跨机内网安全边界与共享工作区）** | VM-2 (`dsh-sandbox-vm`) 的 `sandbox-heavy-1/2` 仅绑定 VPC 内网 IP（零公网端口暴露），通过 HMAC-SHA256 `DSH_INTERNAL_SECRET` 鉴权接收 VM-1 Worker 隧道请求；VM-1 `redis:6379` 与 `nfs:2049` 仅放行 VM-2 内网 IP `/32`；Worker 写入的文件在 VM-2 `bwrap` 沙箱内立即可见且严格隔离跨租户目录。 | `iptables`/`exports` 核查 + 跨机端到端文件读写与跨用户隔离实测 |
| **`VPC-3`（重型沙盒全栈工具链与零僵尸）** | `deploy/Dockerfile.sandbox-heavy` 与 `deploy/docker-compose.sandbox-vm.yml` 内置全栈前端 (`node 24`, `typescript`, `esbuild`, `vite`) + Python 科学计算 (`numpy`, `pandas`, `scipy`, `matplotlib`, `pytest`) + C/C++/系统工具链 (`gcc/g++/cmake/gdb/sqlite3/jq/git/rg`)；`sandbox-heavy-1/2` 启用 `init: true` + `pids_limit: 512` + `mem_limit: 6g` + `oom_score_adj: +500`，高压后僵尸 `bwrap` 严格为 `0`。 | 镜像工具链自检 + 压测后 VM-2 `ps -eo stat` 僵尸数 = `0` |
| **`VPC-4`（`L-6` `softRebalanceIdle` 热用户保护）** | `UserHostManager.softRebalanceIdle()` 除现有 `activeTurns === 0 && wsCount === 0` 外，**必须**同时满足 `inFlightHttpRequests === 0` 且 `Date.now() - lastActivityAt >= minIdleGraceMs`（默认 `15_000ms`，可配置），彻底杜绝新 Worker 刚上线时驱逐正在 `workspace/initializeDefault` 或 `session/create → WS` 间隙的热用户。 | C1 改前必红 → 改后必绿单测（`tests/elastic-dataplane.test.ts`）+ 500 并发压测 `userInitErrors = 0` |
| **`VPC-5`（真实用户“做事”多轮长会话工作负载）** | 新增 `--workload=realistic` 套件（`benchmarks/realistic-workloads.ts`），覆盖 5 类真实交付工作流（前端 HTML/CSS/JS/React+esbuild+OpenUI ~30%、多步排障型硬核 TerminalBench ~25%、多文件工程 Debug Loop ~20%、重型 Python/NumPy/Pandas/SQLite 数据分析与 HTML 报告 ~15%、经典 Coding 多轮追问 ~10%），每 Session 真实执行 **2~3 轮连续用户对话 + 人类 Think Time + 200 tok/s 全代码真实限速（不跳过 Agent 代码限速）+ VM-2 真实沙箱校验**。 | `tsc --strict` + 真实双机端到端烟测 + C5 故障注入证伪 |
| **`VPC-6`（双机零污染压测与生产复原）** | 压测期将 `mock-llm` 与压测驱动隔离运行于 VM-2（零占用 VM-1 任何 CPU/内存），精准测出 VM-1 纯 Gateway+Worker 500 并发真实水位；压测结束后彻底卸载 `mock-llm`、清理临时账号/Key、恢复双机纯净生产态（VM-1 7 容器 + VM-2 2 重型沙盒容器），`deepseek` 外部调用增量严格为 `0`。 | `usage_logs` 增量=0 + 双机 `docker ps` + `https://dsh.dongdesign.uk` 实测 |

---

## 2. 分批实施计划（D3 小批次）

1. **Infra Prep（VM-2 建机与 VPC 组网）**：创建 `dsh-sandbox-vm`（8C16G, `us-west2-b`, 60GB SSD），安装 Docker + `nfs-common`；在 VM-1 安装 `nfs-kernel-server` 仅向 VM-2 内网 IP 导出 `deploy_dsh_data`，配置 `DOCKER-USER` 防火墙仅放行 VM-2 访问 VM-1 Redis `6379`。
2. **Batch 1（双机 Compose + 重型沙盒镜像）**：新增 `deploy/Dockerfile.sandbox-heavy`、`deploy/docker-compose.app-only.yml`、`deploy/docker-compose.sandbox-vm.yml`，并在 `deploy/docker-compose.yml` 让 `worker-1/2` 兼容远端沙盒模式。
3. **Batch 2（修复 `L-6` + C1 单测）**：修改 `apps/worker/src/user-host-manager.ts` + `apps/worker/src/server.ts` 追踪 `inFlightHttpRequests` 与 `minIdleGraceMs=15_000`；在 `tests/elastic-dataplane.test.ts` 先写必败单测再修复验证全绿。
4. **Batch 3（“真实用户做事”多轮长会话套件）**：新增 `benchmarks/realistic-workloads.ts`，扩展 `benchmarks/mock-llm-server.ts` 与 `benchmarks/cluster-e2e-load.ts` 支持 `--workload=realistic`（多轮对话、Think Time、大段 HTML/代码真实 200 tok/s 限速、前端/多步 TB/Debug Loop/重数据分析 5 类场景与详细分场景报表）。
5. **Independent L2 Review**：派发独立只读 Review Subagent 对上述所有代码改动做对抗复查，拿到 `PASS` 后方可部署实测。
6. **Dual-VM Live Deployment & 500-Concurrency Realistic Benchmark**：部署 VM-1（7 容器纯 App）+ VM-2（2 重型沙盒），先跑跨机隔离/文件互通烟测，再把 `mock-llm` + 压测驱动放在 VM-2 上对 VM-1 发起 500 并发（及阶梯对照）真实做事压测，最后复原双机纯净生产态并归档完整报告。
