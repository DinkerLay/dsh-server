# `dsh-server` 压力测试、双机 VPC 拆机、硬隔离验收与双向弹性容量报告

> **最新实机压测日期**：2026-12-31（GCP 洛杉矶双机 VPC 架构：**VM-1 `dsh-server-vm` 8C16G 纯应用+存储 7 容器** + **VM-2 `dsh-sandbox-vm` 8C16G 纯内网无公网 IP 重型沙盒 2 容器**，VPC 内网 NFSv4.2 `0.27ms` RTT）  
> **详细逐轮实测原始归档**：
> - **最新 · 双机 VPC 500 并发“真实用户做事”多轮长会话验收（`600/600 = 100%`）**：[`tasks/20261231-vpc-sandbox-workloads/history/evidence/dual-vm-500c-realistic-acceptance.md`](../tasks/20261231-vpc-sandbox-workloads/history/evidence/dual-vm-500c-realistic-acceptance.md)
> - 单机硬隔离破坏性证伪 & 50u×10 全题库 960 题持续补位验收（`c71b285`）：[`tasks/20261231-resource-isolation/history/evidence/la-8c16g-isolation-acceptance.md`](../tasks/20261231-resource-isolation/history/evidence/la-8c16g-isolation-acceptance.md)
> - 30→500 阶梯弹性压测基线（`e8cc8ec`）：[`tasks/20261230-elastic-autoscaling/history/evidence/benchmark-report-8c16g.md`](../tasks/20261230-elastic-autoscaling/history/evidence/benchmark-report-8c16g.md)

---

## 0. 双机 VPC 拆机 + 纯内网无公网沙盒机 500 并发“真实用户做事”实测（最新）

### 0.1 双机 VPC 生产拓扑（`VPC-1 ~ VPC-6`）
- **VM-1 (`dsh-server-vm`, `10.168.0.9`, `e2-custom-8-16384`, 8C16G)**：严格 **7 个纯应用+存储容器**（`caddy` / `gateway` / `control-plane` / `postgres` / `redis` / `worker-1` / `worker-2`，**0 本地沙盒**）；两级 systemd cgroup v2 硬隔离，弹性 6 vCPU / 9.5 GiB 100% 专供 Worker 池（`2~5` 台弹性扩缩），Control Plane 启用 `separateSandboxHost=true` 独立调谐双机压力。
- **VM-2 (`dsh-sandbox-vm`, `10.168.0.10`, `e2-custom-8-16384`, 8C16G, 60GB SSD)**：**非抢占按需 + 零公网 IP（彻底断网隔离）**；运行双活重型沙盒 `sandbox-heavy-1/2`（`Node 24 + tsc + esbuild + vite + NumPy/Pandas/SciPy/Matplotlib/pytest + g++/CMake/SQLite3 + bwrap`，每节点 `6g` / `init: true` / `pids=512` / `8~16` 槽），经 VPC 内网 NFSv4.2（`actimeo=0,lookupcache=none`）挂载共享工作区；双机 `DOCKER-USER` `/32` 锁死内网互访。
- **零压测污染设计**：`mock-llm`（严格 `200 tok/s`）与压测驱动全部运行在 VM-2，VM-1 承担 **0%** 测试脚本开销。

### 0.2 50 用户 × 10 并发 Session（500 稳态并发）跑满 600 个多轮真实会话结果

| 指标 | 实测数值（`dual-vm-500c-realistic.json`） | 说明 |
| :--- | :--- | :--- |
| **会话 / 多轮通过率** | **`600 / 600 PASSED (100.0%)`** · **`1,349 / 1,349 轮 (100.0%)`** | 覆盖 5 大真实工作流 × 84 场景（451 个 2 轮 + 149 个 3 轮）；**`0` `userInitErrors`**（`L-6` 彻底清零） |
| **5 类真实场景明细** | `frontend-html` **186/186 (468轮)** · `terminal-multistep` **148/148 (296轮)** · `repo-debug-loop` **124/124 (301轮)** · `data-analytics` **89/89 (178轮)** · `coding-multiturn` **53/53 (106轮)** | 含 3 轮前端 HTML/OpenUI、TS `tsc+esbuild`、Python DAG 3 轮 Debug Loop、C++17 `g++ -O2` 2M ops、3 万行 SQLite+Pandas+SciPy+Matplotlib SVG 报告 |
| **稳态并发与吞吐** | 稳态 **`p50=500 / p95=500 / 峰值=500`**（WS `499`）· 总耗时 **`257.45s`** | **5,678** 次 LLM 调用 · **3,729** 次真实 `bwrap` 执行 · **21.59M** Prompt / **2.17M** Completion Token（~3,619 tok/会话）· 单流 **`200.2 tok/s`** / 聚合 **`8,434.4 tok/s`** |
| **VM-1 纯应用机水位** | 稳态 CPU **`47%–60%`**（冷启动瞬峰 `90.7%`）· 内存峰值仅 **`26.4%`** · PG **`39 / 400`** 连接 | 受保护 Gateway 峰值仅 **`14.7% CPU (0.29c)`**、**`EL p99 = 23.22 ms`**、RSS `135.5 MB`；`worker-3/4/5` 自动扩缩完全不被 VM-2 满载阻塞（`P1-4` 验证通过） |
| **VM-2 无公网沙盒机水位** | CPU 峰值 **`100.0%`** · 内存峰值 **`66.1%`** · `SbxRun=24 / Q=59` · Runner RSS `87.1 MB` | 100% 吸收重计算尖峰，对 VM-1 网关/Worker 零波及；双机压后僵尸进程 **`0 / 0`**；外部 `deepseek` 增量严格 **`0`** |
| **容量与瓶颈诚实复盘** | 前 25s 冷启动波次 50 用户同挤 2 台基线 Worker 触发 956 次 Gateway 503 退避，之后 227s **0 次 503**；500 重负载下真正瓶颈在 **VM-2 8 核沙盒算力（100%）** | VM-1 仍有 >11 GiB 内存和 ~3 核余量（500 并发稳如磐石，日常 ≤300 并发甚至可缩至 `4c 16g`）；冲 **1,000 并发**只需横向再挂第 2 台无公网 8C16G 沙盒机把槽位 `24→48` 线性翻倍 |

---

## 1. 历史单机 8C16G 分布式集群与两级 cgroup v2 零超卖隔离环境

| 项目 | 实测配置 |
| :--- | :--- |
| **宿主规格** | GCP `e2-custom-8-16384`（**8 vCPU / 4 物理核 SMT `(0,4)(1,5)(2,6)(3,7)` / 15,984 MiB RAM / Swap=0**，`us-west2-b` 洛杉矶，公网 `https://dsh.dongdesign.uk`） |
| **Tier 0 固定受保护层 (`dsh-protected.slice`)** | 物理核 0（`cpuset=0,4`）、`MemoryMax=4608M`、`MemoryLow=2816M`、`MemorySwapMax=0`：`postgres` (`2g`, `max_connections=400`, `oom=-800`) · `gateway` (`1g`, Keep-Alive 池 + `nofile=65535`, `oom=-800`) · `control-plane` (`640m`, `oom=-700`) · `redis` (`512m`, `oom=-800`) · `caddy` (`384m`, `keepalive 55s`, `oom=-800`) |
| **Tier 1 动态弹性共享池 (`dsh-elastic.slice`)** | 物理核 1–3（`cpuset=1-3,5-7`）、`MemoryMax=9738M`、`MemoryLow=1024M`、`TasksMax=2048`：`worker-1/2` + 自动扩容 `worker-3..5` (`1843m`, `PG_POOL_MAX=12`, `oom=0`, `pids=512`) + `sandbox-1/2` (`4g`, `init: true`, `oom=+500`, `pids=512`)；总账 `1638M(OS) + 4608M + 9738M = 15,984 MiB` **零超卖** |
| **动态弹性范围** | Worker 池 **`2 ~ 5` 台**（Docker Socket 自动扩缩 `worker-3..5` 且强制 100% 继承 `dsh-elastic.slice` 与 `cpuset`）；Sandbox 池每节点动态 **`3 ~ 12` 槽**（双节点合计 **`6 ~ 24`** 路并发 `bwrap`） |
| **测试负载** | 统一 8 大官方基准集（**2,770 题索引 / 960 题 `verified-native`**，含 Alibaba Terminal-Bench Pro、Harbor TB-3.0/2.0、HumanEval+、MBPP+、Aider Polyglot、BigCodeBench）+ 严格 **200 tok/s** 流式推理/工具调用 + 真实 `bwrap` 白名单沙箱单测验收 |

---

## 2. 硬隔离破坏性证伪 & 50u×10 全题库 960 题持续补位实测（`c71b285`）

### 2.1 三项破坏性隔离实证（LA 8C16G 实机）
- **弹性池 OOM 隔离（`ISO-1`）**：在 `sandbox-1` 内打爆 `4 GiB` 内存，内核 `dmesg` 确认严格在 `/dsh.slice/dsh-elastic.slice/` 击杀子进程（`exit 137`，`elastic oom_kill=1`）；`dsh-protected.slice` `oom_kill=0`，5 个受保护核心容器 `restarts=0`，期间 Gateway `/health` **`20/20` 零失败**。
- **6 核 100% 烧机 + 容器级真实 CPU 分离（`ISO-2` & `ISO-5`）**：弹性 6 核（`cpu1,2,3,5,6,7`）全部打满 `99.3%–99.7%` 时，受保护物理核 0 仅占用 `37.5%–38.3%`，Gateway `/health` 延迟稳定 **`1.8–3.0 ms`**；`/api/ops/cluster` 与 Prometheus 精准区分 `sandbox-1` 自身 `containerCpu=99.1% (5.95c)` 与 `gateway-1` 自身 `containerCpu=0.2% (0.00c)` / `elP99=0.0ms`，彻底消除网关 CPU 误报。
- **动态扩容零逃逸（`ISO-3`）**：实测扩容 `worker-3/4/5` 经 `docker inspect` 与宿主机 cgroup v2 核查，100% 锁定在 `dsh-elastic.slice`、`cpuset=1-3,5-7`、`1843M`、`pids=512`、`nofile=65535`。

### 2.2 50 用户 × 10 并发持续补位跑完 960 题全题库（`--mode=drain-pool`）

| 指标 | 实测结果（`c71b285`，硬隔离态） | 说明 / 对比 |
| :--- | :--- | :--- |
| **题库覆盖与通过率** | **`943 / 960`（`98.2%`）** · 7/7 套件 × 16 分类全覆盖 | `terminal-bench-pro` `27/27 (100%)`、`TB-3.0` `1/1 (100%)`、`TB-2.0` `15/15 (100%)`、`aider-polyglot` `74/74 (100%)`、`mbpp-plus` `361/365`、`humaneval-plus` `154/156`、`bigcodebench` `311/322` |
| **稳态并发与总耗时** | 稳态 **`p50=457 / 峰值=460`** 并发 Session · **`198.18s`** 跑完全库 | WS 峰值 `453`；累计 **4,738** LLM 调用、**3,790** 次真实 `bwrap` 执行、**3.12M** Token；单流 **`200.2 tok/s`** / 聚合 **`15,763 tok/s`** |
| **Gateway 受保护表现** | 容器 CPU 峰值 **`13.5% (0.27c)`** · `EL p99` **`22.77 ms`** · RSS `132.9 MB` | 整机 CPU 飙至 `97.4%` 时网关稳如磐石；`4,094` 请求 **`0` 503 / `0` 429 / `0` failover / `0` 重启** |
| **Postgres & Slice 内存** | PG 峰值连接 **`58 / 400`**（14.5%）· 固定层 `1,056 / 4,608 MB` · 弹性池 `2,861 / 9,738 MB` | 对比升级前 PG 峰值 `215 / 250`（86%）大幅降压；全程 **0 新增 OOM** |
| **僵尸 `bwrap` 与外部泄漏** | `sandbox-1/2` 压后僵尸 **`0 / 0`** · `deepseek` 调用增量 **`0`** | 升级前双沙箱合计累积 **1,598** 个僵尸 `bwrap`（`795 + 803`），启用 `init: true` 后彻底清零 |
| **诚实暴露的 17 项失败** | 12 题 + 4 用户初始化源于 `worker-3` 刚上线时 `softRebalanceIdle` 驱逐近期活跃热用户（`L-6`）；5 题为 `bigcodebench` `VERIFIED_FAIL` | 已归档跟踪，后续给 `softRebalanceIdle` 加 `15s` 活跃宽限期即可消弭 |

---

## 3. 历史并发阶梯基线（`e8cc8ec`，30 → 60 → 100 → 200 → 500 并发 Session）

| 并发阶梯 | 负载规模 | 实测通过率 | 峰值并发 Session / WS | 每流 / 聚合吐字 | TTFT p50 / p95 | 峰值 CPU / RAM | Worker 峰值 RSS | EL p99 | Sandbox 运行 / 排队 | 弹性伸缩与过载保护 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **30 并发** | 10u × 3s = 30 | **30/30 (100.0%)** | 30 / 30 | 200.2 / **9,913 tok/s** | 1.07s / 1.32s | 71.3% / **19.9%** | 436 MB | 436 ms | Run 9 / Q 1 | `w1:15, w2:15` · 触发扩 `worker-3` · 0 503 |
| **60 并发** | 20u × 3s = 60 | **60/60 (100.0%)** | 60 / 60 | 200.2 / **22,444 tok/s** | 1.14s / 2.34s | 99.8% / **24.2%** | 483 MB | **98 ms** | Run 12 / Q 3 | `w1:21, w2:21, w3:18` · 扩 `worker-4` · 0 503 |
| **100 并发** | 25u × 4s = 100 | **100/100 (100.0%)** | 100 / 100 | 200.2 / **25,459 tok/s** | 2.14s / 3.87s | 98.7% / **30.3%** | 517 MB | 573 ms | Run 6 / Q 22 | `w1:28, w2:32, w3:24, w4:16` · 扩 `worker-5` · 0 503 |
| **200 并发** | 40u × 5s = 200 | **200/200 (100.0%)** | 200 / 199 | 200.1 / **29,421 tok/s** *(1.41M tok)* | 4.23s / 7.86s | 100.0% / **35.7%** | 576 MB | 1,317 ms | Run 7 / Q 48 | `w1:55, w2:45, w3:30, w4:25, w5:45` (5 台) · 0 503 |
| **500 并发** | 50u × 10s = 500 | **313/500 (准入 313/314 = 99.7%)** *(186 次 Gateway `503` 主动卸压)* | **371 / 308** | 200.1 / **26,038 tok/s** *(2.01M tok)* | 8.58s / 18.88s | 100.0% / **39.0%** | **674 MB** *(5 节点 511–674M)* | 872 ms | Run 6 / **Q 59** | 5 台全员负载 · **503=`186`** · **0 WS 断连 / 0 OOM**；压测结束 **65s 内 5→2 全自动缩容回 0**（0 PG 幽灵行） |

---

## 4. 双向弹性沙盒突发实证（Scenario C）

24 路重型 Python/NumPy `bwrap` 作业并发压入 `sandbox-1` + `sandbox-2`（Worker 空闲 `EL p99 ≈ 20ms`）：
- **24/24 全通过**；
- 双节点并发槽位自动按 **`6 → 8 → 10 → 12`**（合计 **12 → 24**）扩容消化队列，空闲后自动 **`12 → 10 → 8 → 6`** 回落；
- 即使 `t=+5s` CPU 冲至 **99.5%**，因 Worker 事件循环健康，**全程 0 次误扩 Worker（INV-3）**。

---

## 5. 关键架构收益与单机/集群建议

- **两级 systemd cgroup v2 零超卖硬隔离 + 原生 C 沙盒代理（`dsh-sandbox-proxy`, ~0.66 MB RSS）**：固定层（物理核 0，`4.5 GiB`）与弹性池（物理核 1–3，`9.5 GiB`）物理隔离，弹性池打爆 OOM 或 6 核 100% 满载均不影响 Gateway（实测 460 路持续并发下 Gateway 自身 CPU 仅 `13.5%`、`EL p99=22.77ms`、`RSS=132.9 MB`）。
- **PostgreSQL 16 实时落盘 + INV-6 隔离**：PG 连接峰值压至 `58 / 400`（原 `215 / 250`），`sandbox-1/2` 启用 `init: true` 后僵尸 `bwrap` 从 `1,598` 彻底归零；全程 `usage_logs` 对生产 `deepseek` 调用增量严格为 **`0`**。
- **单机 8C16G 推荐生产水位**：**≤ 200 并发活跃会话**可依托弹性 2→5 Worker 池实现 **100% 零失误承接**（其中 ≤60 并发 TTFT ~1.1s 体验最佳）；持续 **460–500 路并发**（50 用户 × 10 running session 持续补位）在硬隔离保护下可稳定 3.3 分钟跑完 960 题全库（`98.2%` 通过率，网关 0 抖动、0 503、0 OOM）；若需长期超低延迟承接 1,000+ 并发，建议升配 16 vCPU 或拆机部署独立 `gateway+caddy` 物理核。

---

## 6. 历史微基准参考（4 vCPU / 15 GiB RAM 组件调优）

- **PG 16 单语句 CTE 原子落盘（100 活跃 Agent）**：`7,083 ev/s` · P95 `556.82ms` · 0 错误。
- **Auth + RBAC 热路径**：`18,825 req/s` · P95 `0.01ms`。
- **并发 `bwrap` 沙箱隔离（10 用户 × 10 并发 = 100 路）**：总耗时 `677ms` · 0 失败 · 0 跨用户越权泄露。
- **安全与权限验收**：`pnpm run build && pnpm run typecheck && pnpm test` 全部 **42/42** 自动化测试通过（覆盖防伪造头、双网关 Token 吊销、RBAC 默认拒绝、Keep-Alive 超时链对齐与非幂等 POST 防重放、cgroup v2 容器级 CPU 解析、Docker Scaler 隔离零逃逸继承与漂移检测、Control Plane CSRF 与登录限流）。
