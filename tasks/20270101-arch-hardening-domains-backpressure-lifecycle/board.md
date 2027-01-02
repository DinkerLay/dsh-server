# Task Board: `20270101-arch-hardening-domains-backpressure-lifecycle` (L2/L3 — Multi-Domain Control Plane, Container-RAM Backpressure, Lifecycle Closure, Runtime Hygiene & Docs/Diagrams Sync)

## 1. 任务背景与级别
- **变更级别**：**L2/L3**（跨控制面协调器、遥测持久化、网关选路/过载/切机、Worker 容器级防 OOM 准入与孤儿 Turn 看门狗、租户跨介质销毁、开源架构文档与架构图升级；须经独立对抗评审清零 P0/P1 后上线，并重跑完整 2 小时 500U/250 在线轮换压测验证）。
- **来源**：1 小时 `500U / 250 在线 / 1–2 会话` 浸泡实测（`tasks/20270101-tenancy-sandbox-env-and-ops-v2/history/evidence/soak-1h-500u-250online-findings.md`）暴露的 7 项具体缺陷及第一性架构复核。

## 2. 核心设计不变量（Invariants）
- **`INV-H1`（多故障域独立资源协调 — 根治 Bug-1）**：
  - `apps/control-plane/src/resource-coordinator.ts` 将 Worker 池决策与 Sandbox 池决策按物理故障域解耦：
    - 当 `separateSandboxHost === true` 时，AppVM 进入 `contention`（`REGIME 1`）绝不得阻塞或锁死远端 `heavy` / `light` 沙盒池按 SandboxVM 自身指标独立扩回 `base/max` 槽位；
    - 沙盒池降槽增加多 tick 连续防抖（`sandboxContentionTicks >= 3`，默认 15s 持续超阈值再降），采用平滑步进（`heavy -2` / `light -4`），杜绝单 5s 尖峰把 `heavy` 直接从 `12→6` 悬崖腰斩；同时纳入沙盒容器工作集内存占比（`>= 80%`）保护。
- **`INV-H2`（单一控制面遥测汇聚，坚持沙盒零 PG 凭据 — 根治 Bug-2）**：
  - 保持 VM-2 沙盒节点严格零 `DATABASE_URL`；
  - `apps/control-plane/src/server.ts` 在 30s 指标采样周期内，读取 Redis 中无 PG 直连的活跃远程节点（如所有 `nodeRole === 'sandbox'` 节点）最新心跳并批量写入 PostgreSQL `server_metrics_samples`（含 `host_cpu_pct`、`mem_pct`、`node_rss_mb`、`event_loop_p99_ms`、`sandbox_running`、`sandbox_queued`），零重复写、让 `/ops` 图 2/3/5 与单沙盒下拉筛选完整呈现 VM-2 曲线。
- **`INV-H3`（容器内存感知的端到端抗 OOM 背压闭环）**：
  - `packages/cluster-core/src/redis-bus.ts`：`pickLeastLoadedNode` 将 Worker 容器工作集内存占比（`containerMemUsedMb / containerMemLimitMb`）纳入选路打分（`>= 75%` 阶梯罚分、`>= 85%` 强避让悬崖），优先把新用户导流至内存宽裕的 Worker；
  - `apps/gateway/src/server.ts`：`isClusterOverloaded()` 同时校验 Worker 容器工作集内存占比（默认 `>= 88%`）与宿主机内存占比，避免宿主机仅 64% 时仍盲目把新用户送进 98% 的 Worker 容器；
  - `apps/worker/src/user-host-manager.ts` & `apps/worker/src/server.ts`：内存快回收阈值从 `70%` 提早至 `60%`（严格仅回收 `ws=0, activeTurns=0, inFlightHttp=0` 的离线宿主），并对**全新冷启动用户**设置容器内存准入硬闸门（默认 `DSH_WORKER_ADMISSION_MEM_PCT=88`，超限时先触发一次 `reapIdleHosts()`，仍超则拒绝本次新冷启并返回 `503 WORKER_MEMORY_PRESSURE`，绝不以整机 OOM 牺牲已有 50+ 在线会话）。
- **`INV-H4`（Gateway 预连接 `ECONNREFUSED` 秒级摘除与切机 — 根治 Issue-7）**：
  - `apps/gateway/src/server.ts` 与 `packages/cluster-core/src/redis-bus.ts`：HTTP 与 WebSocket Upgrade 遇到 `preConnect=true` 的连接错误（`ECONNREFUSED`/`EHOSTUNREACH`/`ENOTFOUND`）时，立刻失效该用户本地粘性路由缓存、本地短暂拉黑故障节点（5s suspect 窗口），并立即 CAS 换机重选健康 Worker，把 Worker 崩溃切机黑窗压缩至 `< 100ms`。
- **`INV-H5`（Turn 跨断连生命周期收口 — 根治 Bug-3）**：
  - `benchmarks/cluster-e2e-load.ts`：`turnTimer` 或 `stallTimer` 触发放弃任务时，先向服务端显式发送 `session/cancel` 再关闭 WebSocket；
  - `apps/worker/src/seams/tenant-bridge-plugin.ts` & `apps/worker/src/user-host-manager.ts`：新增可配置的离线孤儿 Turn 宽限看门狗（`DSH_ORPHAN_TURN_GRACE_MS`，生产默认 `600_000ms` = 10 分钟保护短断网重连，压测叠层可配 `120_000ms`）+ 单 Turn 绝对墙钟上限（`DSH_MAX_TURN_WALL_MS`，默认 `2_700_000ms` = 45 分钟），超时后自动尝试 `session/cancel` 并释放 `activeTurns` 与配额租约，杜绝僵尸 Turn 永久钉死 `UserHost`。
- **`INV-H6`（完整租户销毁事务 + Worker 运行时瘦身 — 根治 Bug-4 / Issue-5 / Issue-6）**：
  - `apps/control-plane/src/server.ts`：`DELETE /api/ops/users/:uid` 执行完整跨介质销毁——PG 删除 → 广播 `revoke_token` + `kick_user` + `invalidate_user` → 删除 Redis `dsh:route:<uid>` → 严格校验路径位于 `usersRoot/<uid>` 后重试清理 NFS 用户目录（处理瞬时 `EBUSY` 不阻塞 HTTP 200）；
  - `deploy/docker-compose.yml`：Worker 容器默认注入 `MALLOC_ARENA_MAX: "2"`（由弹性 Worker 自动继承）以抑制 glibc RSS 碎片；定位并修复 `UserHost` 销毁时的 `process` `exit` 监听器泄漏，并审计裁剪可安全关闭的 Web 服务端冗余插件。
- **`INV-H7`（开源架构文档与架构图同步升级）**：
  - 更新 `README.md`、`docs/ARCHITECTURE.md` 以及 `docs/images/architecture-overview.png`、`docs/images/worker-3branch-and-failover.png`，如实反映双机/多机故障域拓扑、零 PG 凭据离线统一沙盒池（`/workspace` + `/opt/user-env`）、Control Plane 单一遥测汇聚、容器级抗 OOM 背压与实测单 Worker 容量模型。

## 3. 执行进度
- [x] 建立 L2/L3 task board 与全链路源码复核
- [x] 实现 `INV-H1`（多故障域协调器）与 `INV-H2`（Control Plane 批量代写远程沙盒时序进 PG）
- [x] 实现 `INV-H3`（容器内存感知选路/过载/防 OOM 准入）与 `INV-H4`（Gateway preConnect 瞬时切机）
- [x] 实现 `INV-H5`（超时取消 + 孤儿 Turn 看门狗）与 `INV-H6`（租户全介质销毁 + `MALLOC_ARENA_MAX=2` + 监听器泄漏修复 + 插件瘦身）
- [x] 更新开源 `README.md`、`docs/ARCHITECTURE.md` 与新版架构图（`docs/images/*.png`）
- [x] 全量编译、新增回归单测（12/12 文件 104/104 PASS）与独立 L2/L3 对抗评审（Round-2 PASS：0×P0, 0×P1）
- [x] 部署到 GCP 双 8C16G 集群 + 90s 冒烟核验（`45/45` 100%、`commandExitZero=98.9%`、`/ops` 图 2/3/5 沙盒曲线实测）+ 重跑完整 2 小时（`7,370s`，500U/250 在线）真实计算压测（`14,383/16,564` = `86.8%`、`0` OOM / `0` 重启、`181/181` VM-2 指标点、退场 `PG=12 / NFS=12`）
- [x] 恢复干净生产态（VM-1 7 容器 / VM-2 3 离线沙盒 / `https://dsh.dongdesign.uk/health` 200）+ 落盘前后对比证据（`history/evidence/soak-2h-before-after.md`）并关闭本 task（下一阶段沙盒内核级 cgroup v2 核隔离、轻重重分与 `mock-llm` 失败感知改造另建新 task 推进）
