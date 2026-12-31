# Plan: `20261231-resource-isolation` — 硬隔离资源分域、网关 500+ 硬化与持续补位压测

> 遵循 `dev-rules-v2.md`（L2 级任务）：先锁物理总账与核心不变量，再按小批次落地、经 1 轮独立 Review Subagent 复查反例，并在 LA 8C16G 实机完成破坏性隔离证伪 + 50u×10 全题库持续补位压测。

---

## 1. 第一性原理与核心不变量（ISO-1 ~ ISO-6）

### 1.1 物理资源总账（严格零超卖，8 vCPU / 4 物理核 · 15.61 GiB · Swap=0）

实测目标机硬件拓扑（`lscpu` + `thread_siblings_list` + `docker info`）：
- **CPU 物理核与超线程配对**：物理核 0 = `(0,4)`，物理核 1 = `(1,5)`，物理核 2 = `(2,6)`，物理核 3 = `(3,7)`。
- **内存与 cgroup**：`15,984 MiB`（`15.61 GiB`），`Swap = 0`，`CgroupDriver = systemd`，`CgroupVersion = 2`。

#### A. 宿主机 OS 留空（`1.60 GiB`）
- 专留给 Linux Kernel、网络协议栈 `sk_buff`、systemd、Docker daemon 与页缓存底噪，不分配给任何业务容器。

#### B. 固定受保护平面：`dsh-protected.slice`（容量锁定不可动、永不缩容、最高 OOM 豁免）
- **CPU 隔离**：`AllowedCPUs=0,4`（独享物理核 0，零 SMT 混跑）。
- **内存封顶**：`MemoryMax=4.5G`（5 个容器硬上限之和严格等于 `4.50 GiB`）。

| 容器 | 角色 | 实测峰值（500 并发） | 硬上限 / 软保底 | OOM 保护 | 核内权重与附加防线 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `postgres` | 状态唯一真相库 | ~335M 空闲 / 215 连接 | **`2.0 GiB`** / `1.5G` | `-800` | `CPUWeight=150` + **`CPUQuota=120%`**（防大查询打满 2 线程连坐网关）；`max_connections=400` |
| `gateway` | 入口、鉴权、WS 隧道、503 闸门 | **`170 MiB`**（444 WS） | **`1.0 GiB`** / `512M` | `-800` | **`CPUWeight=250`**（最高）；`nofile=65535`；Keep-Alive Agent 池；`--max-old-space-size=640` |
| `control-plane` | 独立运维台与协调器 | **`335 MiB`** | **`640 MiB`** / `384M` | `-700` | `CPUWeight=100`；`--max-old-space-size=384` |
| `redis` | 路由/心跳/沙盒队列/总线 | **`3.3 MiB`** | **`512 MiB`** / `256M` | `-800` | `CPUWeight=200`；`maxmemory 256mb`（留 256M 给 AOF COW） |
| `caddy` | TLS 边缘反代 | **`20 MiB`** | **`384 MiB`** / `128M` | `-800` | `CPUWeight=200`；`nofile=65535` |
| **合计** | **5 个固定容器** | **实占 ~0.9–1.5G** | **`4.50 GiB`** | **绝不先杀** | **独享物理核 0（`0,4`）** |

#### C. 动态弹性共享池：`dsh-elastic.slice`（Worker 与 Sandbox 共用池内动态借还 + 自动扩缩）
- **CPU 隔离**：`AllowedCPUs=1-3,5-7`（独享物理核 1、2、3，共 6 vCPU）。
- **内存与进程总天花板**：**`MemoryMax=9.5G`** + **`TasksMax=2048`**。

| 容器组 | 生命周期 | 池内单容器硬上限 | 池内 OOM 优先级 & 关键加固 |
| :--- | :--- | :--- | :--- |
| `worker-1`, `worker-2` | HA 底座（不自动销毁，但资源与突发池动态共享） | `mem_limit: 1.8g`（`--max-old-space-size=1280`），`PG_POOL_MAX=12` | `oom_score_adj: 0`，`nofile=65535` |
| `worker-3..5`（弹性突发） | 由 `DockerSocketNodeScaler` 自动拉起/排空销毁 | 同上，**强制继承 `CgroupParent=dsh-elastic.slice` + `CpusetCpus` + `OomScoreAdj=0` + `nofile`** | 禁止任何新扩容器逃逸到物理核 0 或父池外 |
| `sandbox-1`, `sandbox-2` | HA 底座（并发槽位 `3~12` 双向动态调节） | `mem_limit: 4g`（`--max-old-space-size=512`） | **`init: true`**（根治 ~800 僵尸 `bwrap`）、**`pids_limit: 512`**、**`oom_score_adj: +500`**（极压优先牺牲失控沙盒） |

- **零超卖总账闭环**：
  - 内存：`1.6 GiB (OS) + 4.5 GiB (dsh-protected.slice) + 9.5 GiB (dsh-elastic.slice) = 15.6 GiB ≤ 15.61 GiB`
  - CPU：`{0,4} ∩ {1,2,3,5,6,7} = ∅`，且零 SMT 超线程重叠。

---

### 1.2 核心不变量清单

- **ISO-1（内存绝对零侵占）**：`dsh-elastic.slice` 内存打满 `9.5 GiB` 时，OOM 严格局限在 `dsh-elastic.slice` 内部且优先终止 `+500` 的沙盒进程；`dsh-protected.slice`（PG/Redis/Gateway/Caddy/CP）零 OOM、零重启。
- **ISO-2（物理核零 SMT 干扰）**：弹性池 CPU 打满 100%（6 vCPU 全满载）时，物理核 0 上的 `gateway-1` EL p99 保持健康（目标 `< 45ms`）、`/ops` 管理台秒开、Redis ping `< 5ms`。
- **ISO-3（弹性扩容零逃逸）**：`DockerSocketNodeScaler.scaleUpWorker()` 拉起的任何 `worker-N` 必须自动继承模板的 `CgroupParent`、`CpusetCpus`、`Memory`、`OomScoreAdj`、`Ulimits`（通过单测 + `docker inspect` 双重验证）。
- **ISO-4（沙盒零僵尸累积）**：`sandbox-1/2` 启用 `init: true` + `pids_limit: 512`，跑完 960 题持续压测后残留 `Z/Zs` 僵尸进程数严格为 `0`。
- **ISO-5（遥测口径分离且不破坏协调器）**：保留 `hostCpuPct`（宿主机全局 CPU）供 `ClusterResourceCoordinator` 与 `Gateway.isClusterOverloaded` 判定整机争抢；新增 `containerCpuPct`（读取 cgroup v2 `cpu.stat` / 进程回退）展示在 `/ops` 节点表与单节点告警，彻底消除“Worker 满载导致 Gateway 误报 99.6% CPU”的假告警。
- **ISO-6（持续补位压测诚实统计）**：50u×10 持续补位模式遇到 `HTTP 503` 时如实记录 `gateway503Count` 与首次直通率，按 `Retry-After` + 随机抖动退避重试（不泄漏空壳 session），最终报告同时输出直通率、重试后最终完成率、稳态并行会话数与固定层健康度。

---

## 2. 拆批方案（4 个小批次）

### Batch 1 — Linux cgroup v2 硬隔离 + 弹性继承 + 僵尸进程根治
- **新增宿主机 slice 安装脚本**：`deploy/setup-cgroups.sh`（幂等生成 `/etc/systemd/system/dsh-protected.slice` 与 `dsh-elastic.slice`，自动探测 CPU SMT 拓扑并给出 4C/8C/16C 参数，不依赖手写硬编码）。
- **改造 `deploy/docker-compose.yml`（及可选覆盖 `deploy/docker-compose.isolation.yml` 或参数化 `DSH_PROTECTED_SLICE` / `DSH_ELASTIC_SLICE` 保持开发环境零报错）**：
  - 所有 9 个服务明确挂载 `cgroup_parent`、`mem_limit`、`mem_reservation`、`oom_score_adj`、`pids_limit`、`ulimits.nofile`、`init: true`（Sandbox）。
  - 注意兼容性：未安装 systemd slice 的本地 Mac/CI 环境通过环境变量默认留空或提供独立 `deploy/docker-compose.isolation.yml` 叠加层（生产部署脚本自动启用），确保本地开发 `docker compose up` 不报错。
- **改造 `apps/control-plane/src/docker-scaler.ts`**：
  - `DockerContainerInspect.HostConfig` 补齐 `CgroupParent`、`CpusetCpus`、`OomScoreAdj`、`PidsLimit`、`Ulimits`、`MemoryReservation`、`NanoCpus`；
  - `scaleUpWorker()` 强制从 `worker-1` 模板克隆上述硬隔离字段并补写单测覆盖（C1：先写断言验证旧代码漏传失败，再修绿）。

### Batch 2 — Gateway 500+ 并发硬化 & PG 连接池收敛
- **`apps/gateway/src/server.ts`**：
  - 新增持久化 `http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 512, maxFreeSockets: 64 })` 供 `proxyHttpOnce` 复用，消除高并发 `TIME_WAIT` 与频繁建连 CPU 开销（`close()` 时 `agent.destroy()` 优雅清理）。
  - 确认 `server.keepAliveTimeout` / `headersTimeout` 与 Caddy 匹配；监听连接队列稳定。
- **`deploy/docker-compose.yml` & `deploy/docker-compose.bench.yml`**：
  - `postgres`: `max_connections=400`；`worker-1/2`: `PG_POOL_MAX=${PG_POOL_MAX:-12}`（5 Worker × 12 = 60，全集群峰值控制在 ~110/400）。
  - `gateway`: `ulimits.nofile: 65535`，生产默认 `DSH_GLOBAL_MAX_WS_CONNECTIONS=${DSH_GLOBAL_MAX_WS_CONNECTIONS:-1500}`、`DSH_MAX_WS_PER_USER=${DSH_MAX_WS_PER_USER:-20}`。

### Batch 3 — 容器真实 CPU 口径分离（`containerCpuPct` vs `hostCpuPct`）
- **`packages/cluster-core/src/telemetry.ts` & `redis-bus.ts`**：
  - 读取 Linux cgroup v2 `/sys/fs/cgroup/cpu.stat`（`usage_usec` 差分 / 采样间隔 / cgroup 配额核数或宿主核数，无法读取时回退 `process.cpuUsage()`）产出 `containerCpuPct`；
  - **严格保留 `hostCpuPct`（`/proc/stat`）原语义**，确保 `ClusterResourceCoordinator` 与 `Gateway` 过载保护零回归；
  - `LiveNodeHeartbeat` 新增可选字段 `containerCpuPct?: number`（向后兼容旧节点）。
- **`apps/control-plane/src/server.ts` & `ui.ts`**：
  - `/ops` 节点拓扑表优先展示各容器自身真实 `containerCpuPct`（并在 tooltip/副文注明宿主机 CPU），`HIGH_CPU` 单节点告警改判容器自身 CPU，集群总览图继续展示宿主机峰值/平均 CPU；彻底消灭“Worker 满载导致 Gateway 误报 99.6%”假告警。
- 补齐单元测试验证 cgroup v2 `cpu.stat` 解析与 `ClusterResourceCoordinator` 兼容性。

### Batch 4 — 50 用户 × 10 持续补位全题库压测模式（`--mode=drain-pool`）
- **升级 `benchmarks/cluster-e2e-load.ts`**：
  - 新增模式参数：
    - `--mode=fixed | drain-pool`（默认保持 `fixed` 向后兼容；新场景用 `--mode=drain-pool`）
    - `--drain-rounds=1`（默认将全部 **960 道 `verified-native`** 题库随机洗牌入共享队列跑完 1 遍；可设 `2` 跑 1,920 题延长稳态观测）
    - `--ramp-ms=20000`（50 个用户随机错峰上线窗口）、`--slot-ramp-ms=8000`（每用户 10 个并发槽随机启动抖动）、`--refill-jitter-ms=800`（一题跑完后随机 200~1000ms 补上下一题）
    - `--max-503-retries=6`（遇到 Gateway `503 Retry-After` 时如实计入 `gateway503Count` 并按退避时间重试，绝不泄漏空壳 session）
  - **用户持续维持 10 running session 保证**：
    - 每个用户在全局任务队列非空时维持恰好 `10` 个并行工作协程，任意 1 个跑完立刻 `pop()` 下一题补上，直到全部 960 题执行完毕。
    - 额外记录每 5 秒时间片指标：活跃会话数曲线、`gateway-1` 真实 `containerCpuPct` & `EL p99`、弹性池 `worker-1..5` 均衡分布、`503` 退避统计、直通率 vs 最终完成率。

---

## 3. 独立复查与 LA 8C16G 实机验收标准

1. **本地门禁**：`pnpm run build && pnpm run typecheck && pnpm test` 全绿（含新增 `docker-scaler` cgroup 继承、Gateway Keep-Alive、`telemetry` cgroup CPU 解析单测）。
2. **1 轮独立 Review Subagent（L2 强制）**：隔离复查 4 个 Batch 的边界、逃逸风险与遥测回归，清零 P0/P1。
3. **LA 8C16G 破坏性隔离证伪实测（C5）**：
   - **证伪 A（弹性池内存打爆测试）**：在 `sandbox-1` 内故意起脚本冲击 >10 GiB 内存，验证触发的是 `dsh-elastic.slice` 内 OOM 且仅杀沙盒进程，`gateway`/`postgres`/`redis`/`control-plane` `RestartCount = 0` 且健康探测持续 `200 OK`。
   - **证伪 B（弹性池 CPU 100% 压力测试）**：6 核满载压满 `1-3,5-7` 时，同步探测 `gateway-1`（物理核 0）EL p99 `< 45ms`、`/ops` API 延迟 `< 100ms`、且 `gateway-1` 在 `/ops` 上报的是自身真实低 CPU（不再误报 99.6%）。
   - **证伪 C（弹性扩容零逃逸）**：触发扩出 `worker-3..5` 后用 `docker inspect` 核验所有弹性容器的 `CgroupParent=dsh-elastic.slice` 且 `CpusetCpus` 不含 `0` 或 `4`。
4. **LA 8C16G 终验压测（50 用户 × 10 持续补位跑完 960 题）**：
   - 执行 `--mode=drain-pool --users=50 --sessions-per-user=10 --drain-rounds=1 --ramp-ms=20000 --slot-ramp-ms=8000`；
   - 验证：全部 960 题最终完成率、固定层零重启零抖动、`sandbox-1/2` 僵尸进程 = `0`、PG 连接数 `< 200 / 400`、压测结束自动缩容 `5 → 2` 且纯净 9 容器生产复原。
