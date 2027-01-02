# Task Board: `20270102-sandbox-kernel-isolation-and-fair-scheduling` (L2/L3 — Kernel cgroup v2 Per-Exec Isolation, Physical Core Partitioning, Cost-Based Tiering, Proxy 429 Backoff, Honest `/ops` & Tool-Error-Aware `mock-llm`)

## 1. 任务背景与级别
- **变更级别**：**L2/L3**（跨 `apps/sandbox-runner`、`packages/sandbox/scripts/bwrap-runner.sh`、`packages/cluster-core`、`apps/control-plane`、`apps/worker`、`deploy/docker-compose.sandbox-vm.yml`、`benchmarks/cluster-e2e-load.ts` 与 `DinkerLay/mock-llm`；须经真实 Linux cgroup v2 回归单测 + 独立对抗评审清零 P0/P1 后上线双 8C16G 实测对比，**不依赖硬件扩容**）。
- **来源**：2 小时 `500U / 250 在线` 真实计算压测（`tasks/20270101-arch-hardening-domains-backpressure-lifecycle/history/evidence/soak-2h-before-after.md`）暴露的 3 项根本架构病灶：
  1. **假隔离**：VM-2 上 `light-1`、`heavy-1`、`heavy-2` 均无 `cpuset`/`cpus` 硬边界；控制面用整机 99% CPU 误杀 `light-1`（24→10 槽，Light P95 暴涨至 `18,501ms`）；单命令无有效内核级 `cpu.max`/`memory.max`（`load 22.8` 内耗严重）。
  2. **调度错位 + 末段 429 粗暴丢弃**：旧正则把 `49.4%` 命令（含 `--version`、50ms `bs4`/`sklearn` 探针）误塞进 Heavy；同机双 Heavy 割裂队列违背 M/M/c 排队论；`dsh-sandbox-proxy` 撞 `429 full` 不退避直接 `exit 126`，引发 `68,297` 次瞬时拒单与 `21,975` 次下游连锁 `LIGHT Exit≠0`。
  3. **观测与压测口径失真**：`/ops` 把 `429 背压` 与真实底层故障混称 `InfraErr`；`mock-llm` 遇到 `429`/报错仍盲播推进且与沙盒混布抢核。

## 2. 核心设计不变量（Invariants）
- **`INV-S1`（VM-2 物理核硬划界 + 单机单 Heavy M/M/c 最优拓扑）**：
  - `deploy/docker-compose.sandbox-vm.yml` 将单台 8C16G VM-2 收敛为 `1 个 sandbox-light-1` + `1 个 sandbox-heavy-1`：
    - `sandbox-light-1`：`cpuset: "0-1"`（2 核物理独占）、`mem_limit: 2g`、`16` 槽 / 单用户 `4` 槽 / 队深 `64` / 排队超时 `30s`；
    - `sandbox-heavy-1`：`cpuset: "2-6"`（5 核物理硬封顶）、`mem_limit: 10g`、`6` 槽 / **单用户 `1` 槽**（防单户霸占）/ 队深 `48` / 排队超时 `60s`；
    - `Core 7` 专留 Linux OS + NFSv4.2 内核（压测期 `mock-llm` 限核 `cpuset: "7"` + `cpus: "0.75"`，物理零侵占 Cores 0–6 沙盒算力）。
- **`INV-S2`（Linux 原生 per-exec cgroup v2 硬隔离 + Light MLFQ 运行态降权 + `cgroup.kill` 原子清理）**：
  - `apps/sandbox-runner/src/cgroup-exec.ts`：启动时将守护进程迁入 `/sys/fs/cgroup/daemon`，在根启用 `+cpu +memory +pids`，每条 `bwrap` 命令分配独立子 cgroup `/sys/fs/cgroup/exec/<execId>/`：
    - Light：`cpu.max = "50000 100000"`（0.5 核）、`cpu.weight = 100`、`memory.max = 512M`、`memory.swap.max = 0`、`memory.oom.group = 1`、`pids.max = 32`；
    - Heavy：`cpu.max = "100000 100000"`（1.0 核）、`cpu.weight = 100`、`memory.max = 1024M`、`memory.swap.max = 0`、`memory.oom.group = 1`、`pids.max = 64`；
  - `packages/sandbox/scripts/bwrap-runner.sh`：在 `exec bwrap` 前原子将 `$$` 写入 `$DSH_EXEC_CGROUP_DIR/cgroup.procs`（零 spawn 竞态窗口）；
  - Light 执行超 `2,000ms`（可配）未退出时，runner 自动将其子 cgroup 降权至 `cpu.weight = 15`、`cpu.max = "25000 100000"`（0.25 核），防伪装轻命令队头阻塞；
  - 取消/超时/管理员 kill 写入 `cgroup.kill = 1` 并清理目录；`packages/cluster-core/src/telemetry.ts` 识别 `/daemon` 子路径并始终采集容器根 `/sys/fs/cgroup`（包含 `daemon + exec/*` 全部子进程 CPU/RAM）。
- **`INV-S3`（真成本轻重分类 + 禁止 Light 溢出 Heavy + 代理侧 `429 Retry-After` 有界抖动退避重入）**：
  - `packages/cluster-core/src/sandbox-profile.ts`：释放同构镜像红利，`--version`/`--help`/`which`/短 inline 检查（非训练/模拟循环）全部归 `light`；仅真编译链接、前端打包、测试套件与计算型 `.py` 脚本归 `heavy`；
  - `packages/cluster-core/src/redis-bus.ts` & `apps/worker/src/seams/remote-sandbox-plugin.ts`：当在线存在 `light` 节点时，Light 严格只在 Light 池消化（`allowLightFallbackToHeavy: false` 默认逻辑，仅当零 `light` 节点时才兼容回退 Heavy）；
  - `apps/sandbox-runner/src/server.ts`：429 响应携带 `Retry-After` 与 `X-Dsh-Retry-After-Ms`；
  - `apps/sandbox-runner/native/dsh-sandbox-proxy.c` & `apps/sandbox-runner/src/proxy-client.ts`：遇全池 `429/503` 在连接外执行指数退避 + 抖动重试（默认总退避预算 `25,000ms`，支持 `SIGTERM`/`SIGINT` 即刻退出），大幅消除瞬时 429 拒单。
- **`INV-S4`（控制面按容器自身 cgroup CPU% 独立调度 Tier + `/ops` 五口径诚实拆解）**：
  - `apps/control-plane/src/resource-coordinator.ts`：优先使用各 Tier 容器自身 `containerCpuPct` / `containerMemPct` 独立判定过载，彻底切断 Heavy 过载误杀 Light 槽位；同步默认槽位配置（Heavy `4~6~8` / perUser `1~2`，Light `12~16~24`）；
  - `apps/sandbox-runner/src/server.ts`、`packages/cluster-core/src/redis-bus.ts`、`apps/control-plane/src/ui.ts`：将底层真实故障（`totalExecInfraFailed`）与排队超时（`totalTimedOut`）及 `429` 队列满背压（`totalRejectedFull`）彻底分离，`/ops` 清晰分列 5 类口径并展示容器绑核数与容器自身 CPU%。
- **`INV-S5`（Worker 运行时卫生收口）**：
  - 根治 Worker 启动期 `StatWatcher` 11 监听器告警（覆盖嵌套 agent preset 内的 `skill-filesystem` 强制 `watch: false`）；依托常态 `10min` 空闲 `UserHost` 自动 TTL 回收（`DSH_USER_HOST_IDLE_MS`）+ 80% 高压/全空冷却异步 GC，让低谷常驻内存自然回落且不阻塞事件循环。
- **`INV-S6`（`mock-llm` 工具失败/429 感知 + 基准真通过率口径）**：
  - `DinkerLay/mock-llm/src/session-store.ts`：新增 `toolErrorPolicy: 'aware' | 'blind'`（默认 `aware`）：检测到沙盒基础设施失败（`429` / `queue timeout` / `all sandbox candidates unavailable` / `exit 126` / `bwrap:`）时最多重试当前步 1 次，仍失败则立即以 `[MOCK_LLM_TOOL_INFRA_FAILURE]` 诚实收束，不再盲播；
  - `benchmarks/cluster-e2e-load.ts`：将 `[MOCK_LLM_TOOL_INFRA_FAILURE]` 明确计为失败（`sandbox_infra_error`），确保压测通过率 100% 真实无水分。

## 3. 执行进度（Status: **CLOSED — ALL INVARIANTS VERIFIED LIVE**）
- [x] 建立 L2/L3 task board 与全链路源码审计
- [x] 实现 `INV-S2`（per-exec cgroup v2 子树隔离、Linux 7.0 `mountinfo` RO 重挂检测、Light MLFQ 降权、`cgroup.kill` 原子清理、容器根 CPU/RAM 遥测修正）
- [x] 实现 `INV-S1`（VM-2 `docker-compose.sandbox-vm.yml` 收敛为 `1 light (0-1, 2G, 1024 pids)` + `1 heavy (2-6, 10G, 6槽, perUser=1, Q=96)` + 压测期 `mock-llm (7, 0.75C)`）
- [x] 实现 `INV-S3`（VM-2 单核实测标定真成本轻重分类、禁止 Light 溢出 Heavy、C/JS 代理 `429 Retry-After` 有界抖动退避重入）
- [x] 实现 `INV-S4` & `INV-S5`（控制面按容器自身 CPU% 独立调度 Tier、`/ops` 五口径拆解、Worker 嵌套 preset `StatWatcher` 根治与空闲/高压冷却异步 GC）
- [x] 实现 `INV-S6`（`DinkerLay/mock-llm` 工具失败/429 感知策略 `toolErrorPolicy=aware` + `cluster-e2e-load.ts` 真实失败判定）
- [x] 新增真实 cgroup v2 / 分类 / 代理退避 / 协调器 / `mock-llm` 单测，全量编译测试通过 + 独立 L2/L3 对抗评审三轮清零（`0 P0 / 0 P1 / 0 P2`）
- [x] 部署到 GCP 双 8C16G 集群实测对比（实机内核 cgroup v2 三项硬证 + 90s 冒烟 + 15m `500U/250在线` 满载 + 180s `200U/80在线` 包络实测）+ 恢复干净生产态 + 落盘前后对比证据并关闭 task

## 4. 结案摘要
- **核心提交**：
  - `DinkerLay/dsh-server`：`c96eb5d`、`1eaea2d`、`d6ecd79`、`251e247`（Linux 7.0 `mountinfo` RO cgroup2 检测）、`ce69b2f`（VM-2 单核实测分类校准与队列调优）
  - `DinkerLay/mock-llm`：`ab3466e`、`9f06c88`（28/28 单测全绿）
- **独立 L2/L3 对抗评审**：`history/findings/round-1.md`（清零 2 P0 / 8 P1 / 5 P2）、`history/findings/round-2.md`（清零 1 P1 / 1 P2）、Round-3 终审 **PASS（0 P0 / 0 P1 / 0 P2）**。
- **双 8C16G 实测证据**：[`history/evidence/kernel-isolation-before-after.md`](history/evidence/kernel-isolation-before-after.md)
  - 实机 cgroup v2 验证：Heavy 2-proc 硬限 `0.98C`、Light MLFQ 降权 `0.41C`（`1.320s` vs 理论 `1.300s`）、Light `512M` 组 OOM `exit 137` 守护零伤；
  - `500U / 250在线` 满载对比：`LIGHT w95` **`18,501ms -> 0ms`（峰值 `338ms`）**、`LIGHT exit 0` **`68.2% -> 99.84%`**、`HEAVY exit 0` **`83.3% -> 96.5%`**、`HEAVY timeout` **`2,216 -> 1`**、`VM-2 load` **`22.8 -> 8.53`**、Worker `StatWatcher` **`0`**；
  - `200U / 80在线`（116 路并发）诚实容量包络：**`230/232 PASSED (99.14%)`**、`LIGHT 900/900 (100%)`、`HEAVY 927/944 (98.2%)`、`429=0`、`timeout=0`、`sandbox_infra_error=0`；
  - 干净生产态已恢复核验（VM-1 7 容器 `DSH_MOCK_LLM_URL=<UNSET>`、VM-2 2 容器 `NONE_AIRGAPPED` + `cgroupV2.enabled=true`、`PG=12 / QUOTAS=12 / NFS=12 / KEYS=2`、公网 HTTPS `200`）。

