# LA 8C16G 硬隔离破坏性证伪 & 50u×10 全题库持续补位压测验收报告

- **任务包**：`20261231-resource-isolation`（L2）
- **实测版本**：`c71b285`（Round 2 独立 L2 Review `PASS` 后部署；代码提交 `0304857`）
- **实测主机**：GCP `e2-custom-8-16384`（`34.94.211.6`，AMD EPYC 7B12，4 物理核 × 2 SMT = 8 vCPU，拓扑 `(0,4),(1,5),(2,6),(3,7)`，15,984 MiB RAM，Swap=0，Kernel `7.0.0-1022-gcp`，Docker `29.10.2` systemd cgroup v2）
- **原始 JSON 证据**：[`la-8c16g-drain50x10-report.json`](./la-8c16g-drain50x10-report.json)

---

## 1. 两级 systemd cgroup v2 零超卖落盘实测（`setup-cgroups.sh`）

宿主机实测总内存 `15,984 MiB`：`1,638 MiB (OS) + 4,608 MiB (固定层) + 9,738 MiB (弹性父池) = 15,984 MiB`（**100% 零超卖**）。

| Slice / 层级 | Linux Cgroup v2 路径 | `cpuset.cpus.effective` | `memory.max` | `memory.low` | `pids.max` | 归属容器 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 0 固定受保护层** | `/sys/fs/cgroup/dsh.slice/dsh-protected.slice` | `0,4`（物理核 0） | `4,831,838,208` (`4608M`) | `2,952,790,016` (`2816M`) | 无限制（单容器限额） | `postgres` (`2g`, `oom=-800`, `max_connections=400`), `gateway` (`1g`, `oom=-800`), `control-plane` (`640m`, `oom=-700`), `redis` (`512m`, `oom=-800`), `caddy` (`384m`, `oom=-800`) |
| **Tier 1 动态弹性共享池** | `/sys/fs/cgroup/dsh.slice/dsh-elastic.slice` | `1-3,5-7`（物理核 1–3） | `10,211,033,088` (`9738M`) | `1,073,741,824` (`1024M`) | `2048` | `worker-1/2` + 自动扩容 `worker-3..5` (`1843M`, `PG_POOL_MAX=12`, `oom=0`, `pids=512`), `sandbox-1/2` (`4g`, `init=true`, `oom=+500`, `pids=512`), 压测期 `mock-llm` (`512m`, `oom=+300`, `pids=256`) |

---

## 2. 三项破坏性隔离证伪（C5 实机实证）

### Test A（`ISO-1`）：弹性池打爆 OOM 隔离证伪
- **操作**：在 `deploy-sandbox-1-1` 内运行 Python 进程连续分配 `6 GiB` 内存（超过容器 `4 GiB` 限额），同时后台以 `250ms` 间隔连续探测 `http://127.0.0.1:3080/health` 20 次。
- **实测结果（`（跑）`）**：
  - Python 内存打爆进程退出码 **`137`**（`SIGKILL`）；内核 `dmesg` 精确记录：
    `oom_memcg=/dsh.slice/dsh-elastic.slice/docker-d258...scope, task=python3, anon-rss:4160112kB, oom_score_adj:500`
  - `dsh-elastic.slice/memory.events`：`oom_kill` `0 → 1`；
  - `dsh-protected.slice/memory.events`：`oom_kill` **`0 → 0`**；
  - 5 个受保护核心容器（`postgres`, `gateway`, `control-plane`, `redis`, `caddy`）及 `sandbox-1` PID 1 全部 `running=true, restarts=0`；
  - 期间 Gateway `/health` 探测 **`20/20` 全部 `200 OK`（0 失败）**。

### Test B（`ISO-2` & `ISO-5`）：弹性池 6 核 100% 烧机 + 容器级真实 CPU 分离
- **操作**：在 `deploy-sandbox-1-1` 内拉起 6 个满载 Python CPU 进程持续烧机 `18s`，同时测量宿主机 `/proc/stat` 分核占用、Gateway / Control-Plane HTTP 延迟、`/api/ops/cluster` 节点与告警，以及 Prometheus `/metrics`。
- **实测结果（`（跑）`）**：
  - **宿主机分核 `/proc/stat`**：弹性 6 核全部打满（`cpu1=99.3%`, `cpu2=99.5%`, `cpu3=99.7%`, `cpu5=99.3%`, `cpu6=99.3%`, `cpu7=99.3%`），受保护物理核 0 仅 `cpu0=38.3%`, `cpu4=37.5%`（保留 **>61%** 余量）。
  - **受保护平面延迟**：烧机期间 Gateway `/health` 连续 5 次 **`1.8–3.0 ms`**，Control Plane `/health` **`1.1–2.0 ms`**。
  - **容器级真实 CPU 与告警去重（`/api/ops/cluster` & `/metrics`）**：
    - `sandbox-1`：`hostCpu=95.8%`, `containerCpu=99.1% (5.95c)` → 精准触发单条 `HIGH_CPU`（容器 `sandbox-1`）；
    - `gateway-1`：`hostCpu=42.8%`, `containerCpu=0.2% (0.00c)`, `elP99=0.0ms` → **0 条误报**；
    - `sandbox-2`：`hostCpu=90.6%`, `containerCpu=0.0% (0.00c)` → **0 条误报**；
    - 宿主机级 `HOST_HIGH_CPU` 全局去重仅报告 1 条。

### Test C（`ISO-3`）：动态扩容 Worker 零逃逸核查
- **操作**：通过 Control Plane API 手动扩容 `worker-3` 及在后续 50u×10 压测中自然自动扩容 `worker-3`, `worker-4`, `worker-5`。
- **实测结果（`（跑）`）**：
  - `deploy-worker-3-elastic` / `deploy-worker-4-elastic` / `deploy-worker-5-elastic` 经 `docker inspect` 与宿主机 cgroup v2 核查，**100% 继承**：
    - `CgroupParent=dsh-elastic.slice`（宿主机真实路径 `/sys/fs/cgroup/dsh.slice/dsh-elastic.slice/docker-<id>.scope`）
    - `CpusetCpus=1,5,2,6,3,7`（`cpuset.cpus.effective=1-3,5-7`）
    - `Memory=1932525568` (`1843M`), `MemoryReservation=536870912` (`512M`), `OomScoreAdj=0`, `PidsLimit=512`, `ulimits=[nofile=65535:65535]`。

---

## 3. 50 用户 × 10 并发持续补位全题库压测实证（`ISO-4` & `ISO-6`）

- **执行命令**：`cluster-e2e-load.ts --mode=drain-pool --users=50 --sessions-per-user=10 --drain-rounds=1 --ramp-ms=20000 --slot-ramp-ms=8000 --refill-jitter-ms=800 --max-503-retries=6 --timeout-ms=180000 --cleanup`
- **关键实测指标（`（跑）`）**：
  - **总题量与通过率**：**`943 / 960` 通过（`98.2%`）**，首次尝试通过率 `98.2%`，覆盖 **7/7 官方套件 × 16 分类** 全部 **960** 道 `verified-native` 题目，总耗时 **`198.18s`**（~3.3 分钟）。
  - **各套件明细**：`terminal-bench-pro` **`27/27 (100%)`**、`terminal-bench-3.0` **`1/1 (100%)`**、`terminal-bench-2.0` **`15/15 (100%)`**、`aider-polyglot` **`74/74 (100%)`**、`mbpp-plus` `361/365 (98.9%)`、`humaneval-plus` `154/156 (98.7%)`、`bigcodebench` `311/322 (96.6%)`。
  - **稳态并发与流式吞吐**：稳态并发 Session **`p50=457 / p95=460 / Peak=460`**（WebSocket 峰值 `453`），单流限速实测 **`200.2 tok/s`**，集群聚合吞吐 **`15,763 tok/s`**，累计 **4,738** 次 LLM 调用、**3,790** 次真实 `bwrap` 沙箱工具执行、**3,123,908** 生成 Token。
  - **Tier 0 受保护平面稳定性**：
    - `gateway-1`：容器自身 CPU 峰值 **`13.5% (0.27c)`**（同期整机 CPU `97.4%`），`EL p99` 峰值 **`22.77 ms`**，峰值 RSS **`132.9 MB`**；全程 **`4,094` 请求、`0` 503、`0` 429、`0` failover、`0` 重启**；
    - `control-plane-1`：容器自身 CPU 峰值 `31.8%`，`EL p99` 峰值 `33.24 ms`；
    - `dsh-protected.slice` 内存峰值 **`1,056 MB / 4,608 MB`（22.9%）**，`oom_kill = 0`；
    - PostgreSQL 活跃连接峰值 **`58 / 400`（14.5%）**（隔离升级前高达 `215 / 250 = 86%`）。
  - **Tier 1 弹性池与僵尸进程治理（`ISO-4`）**：
    - 自动扩容轨迹：`worker-1,2` → `+worker-3` (`07:09:18`) → `+worker-4` (`07:10:09`) → `+worker-5` (`07:10:59`)，全部严格锁定在 `dsh-elastic.slice`；
    - `dsh-elastic.slice` 内存峰值 **`2,861 MB / 9,738 MB`（29.4%）**，压测期间 **0 新增 OOM**；
    - **僵尸 `bwrap` 清零证明**：升级前 `deploy-sandbox-1-1` = `795`、`deploy-sandbox-2-1` = `803`（合计 **1,598** 个僵尸）；启用 `init: true` 并跑完 **3,790** 次真实 `bwrap` 工具调用后，`deploy-sandbox-1-1` = **`0`**、`deploy-sandbox-2-1` = **`0`**！
  - **生产隔离零泄漏**：`usage_logs` 中 `deepseek` 记录 `before=189, after=189, delta=0`；临时 Mock Key 与 40 个 `sim_u_*` 压测账号及配额抬升均在 `cleanup` 中 100% 恢复清理。

---

## 4. 17 条失败任务诚实根因拆解（`dev-rules-v2` D1 披露）

1. **12 条任务失败 + 4 个 `userInitErrors`（同一根因 `L-6`：`softRebalanceIdle` 缺少近期活跃宽限期）**：
   - `07:09:18` `worker-3` 刚上线时，`worker-1` 执行了 `softRebalanceIdle evicted=5 users (reason=new_worker_ready:worker-3)`。
   - 这 5 名用户（4 名正处于 `workspace/initializeDefault` HTTP RPC 写入中 + 1 名 `sim_u_3j9q_25` 正处于 `session/create` 与 WS 建连的 50ms 间隙）当时 `activeTurns === 0 && getWsCount() === 0`，被立即驱逐，导致 4 个用户初始化失败（使并发峰值停在 `460/500`）和 `sim_u_3j9q_25` 出现 10 次 `permission: no live session` + 2 次 `session/writer-held`。
   - **后续改进方向（已记入 `board.md` R-6）**：在 `UserHostManager.softRebalanceIdle()` 增加 `minIdleGraceMs`（例如 `Date.now() - h.lastActivityAt >= 15_000`）与 `inFlightHttpRpcCount === 0` 保护，彻底消除新 Worker 上线时的热驱逐竞态。
2. **5 条 `bigcodebench` 任务 `VERIFIED_FAIL`**（`bigcodebench_498`, `314`, `14`, `490`, `832`）：其余 955 道题中非 `L-6` 触发的沙箱验收失败率仅 `0.5%`（`terminal-bench-pro/3.0/2.0` 与 `aider-polyglot` 全部 `100%` 通过）。

---

## 5. 生产环境最终状态核查

压测完毕后已卸载 `mock-llm` 及 `worker-3..5`，以 `docker-compose.yml + docker-compose.isolation.yml` 恢复 **9 容器永久硬隔离生产态**：
- **容器数量**：严格 `9/9` 健康运行（`restarts=0`），`worker-1/2` 零 `DSH_MOCK_LLM_URL` 残留（`PG_POOL_MAX=12`、`DSH_GLOBAL_MAX_ACTIVE_AGENTS=120`）。
- **公网可达性**：`https://dsh.dongdesign.uk/api/dsh-server/health` 返回 `200 OK`；`/api/ops/cluster` 返回 `6` 个逻辑节点全部 `online`、**`alerts: []`（0 告警）**。
- **数据完整性**：12 个原始账号（`admin`, `user`, `user0..user9`）、全部原始配额及生产 DeepSeek Platform Key (`pk_5ebb40638718470b`) 100% 完好无损。
