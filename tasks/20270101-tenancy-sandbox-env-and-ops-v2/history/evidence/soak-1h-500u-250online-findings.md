# 1 小时 500U/250 在线轮换浸泡实测证据与全量问题清单（`dc78ce0`）

- **测试窗口**：`2027-01-01 12:46:45 UTC` – `13:46:00 UTC`（实跑 `3,550s` ≈ 59.2 分钟，按用户指令收尾并完成完整生产态恢复）
- **部署版本**：`DinkerLay/dsh-server` `dc78ce0`（含 `0c89c2d` `INV-T1`..`INV-T6` + cgroup v2 工作集内存修正 `memory.current - inactive_file`）
- **集群拓扑**：双 8C16G GCP VM（VM-1 `34.94.211.6` 应用/DB/控制面 + 5 台预热 Worker 各 `1.8 GiB`；VM-2 `10.168.0.10` 严格 `NONE_AIRGAPPED` 离线沙盒机，3 台统一底座 `dsh-sandbox-heavy:v2` 沙盒 + `mock-llm` 1,213 条真实轨迹）
- **负载口径**：`500` 独立临时用户池、`250` 随机同时在线、每人 `1–2` 并行会话（目标 ~375 并发）、全量 `1,213` 题库（`p50=148.8s / p95=922.6s / max=2059.5s`）、每次上线做 `1–3` 题后下线轮换。

---

## 1. 1 小时实测核心数据总览

| 维度 | 实测结果 | 备注 |
| --- | --- | --- |
| 实跑时长 / 总完成任务 | `3,550s`（~1h）/ **`2,268` 题**（通过 `809` 题 / `35.7%`） | 受 Bug-1（`heavy` 锁死 6/6）、Bug-3（+154 孤儿 Turn）及 5×1.8G 内存/单核上限三重叠加影响 |
| 用户轮换次数 / 实时在线 | **`967` 次轮换**，稳态持续保持 **`248–250 / 250`** 在线 | 轮换调度稳定，压测器自身 `MEM avg 291 MiB / 2 GiB` |
| Worker 粘性均衡（`INV-T2`） | 稳态 **`51 / 55 / 51 / 52 / 53`**（最大/最小仅 **`1.08×`**） | 彻底消除此前 `2.1×` 惊群倾斜 |
| Worker 权威 `activeTurns`（`INV-T1`） | 实时上报 `340–443`（此前恒为 `0`） | 精准暴露出客户端超时后 `+154` 服务端孤儿 Turn |
| Worker 内存与重启 | 5 台均在前 35 分钟（`13:09–13:23`）各发生 **1 次 `1.8 GiB` OOM** 自动重启；此后 **23–37 分钟全员 0 新增重启**，稳在 `1.42–1.56 GiB` 平台线 | `memory-pressure reap` 生效（`worker-1` 单机重启后触发 57 次回收） |
| 核心受保护层稳定性 | `gateway-1`: **`EL99 = 19.6–23.0ms`**, CPU 均 `24.5%` / 峰 `42.9%`, RAM 峰 `90.3 MiB`, **0 重启**<br>`control-plane-1`: RAM 峰 `189.3 MiB`, **0 重启**<br>`postgres-1`: **0 报错（`pg-errors.log = 0 B`）**, RAM 峰 `640.3 MiB`<br>`redis-1`: CPU 均 `3.3%`, RAM 峰 `11.7 MiB` | 5 台 Worker 轮流 OOM 期间核心链路零波及、零数据损坏 |
| VM-2 沙盒机稳定性 | 3 台沙盒 + `mock-llm` 全程 **0 OOM / 0 重启**；`light` 均 `225 MiB`（峰 `660 MiB / 2 GiB`），`heavy-1/2` 均 `145–160 MiB`（峰 `438–634 MiB / 5 GiB`），CPU 均 `134%–155%`（峰 `350%–417%`） | 整机资源宽裕，排队完全是 Bug-1 人为砍槽导致 |

---

## 2. 沙盒 Error 与 Infra Error 逐项精确拆解（合计 `69,980` 次沙盒请求）

| 分类 | 精确次数 | 占比 | 根因定性与现场证据 |
| --- | ---: | ---: | --- |
| **`completed` (`exit=0`)** | `20,265` | `28.96%` | `bwrap` 正常执行完毕，命令返回退出码 `0`。 |
| **`exited_nonzero` (`exit≠0`)** | `47,887` | `68.43%` | **非沙盒故障**。现场样本退出码分布：`exit=1`（76%）、`exit=2`（18%）、`exit=127`（2.6%）、`exit=128`（1.8%）。原因：① 真实 Agent 调试轨迹本来就含大量试探性失败命令（`grep` 无匹配、`pytest` 未修复前报错）；② `mock-llm` 回放的外部轨迹命令含原容器路径（如 `cd /app`、`cd /media/user/data/agenthle/...`），在用户 `/workspace` 中正常返回非零码。 |
| **Infra错 ①：`Full` (`HTTP 429` 满队拒单)** | `1,570`<br>(`LIGHT 1,263` / `HEAVY 307`) | `2.24%` | **Bug-1 人为触发**。协调器 `REGIME 1` 反复在 20 秒内把 `LIGHT` 从 `32→10` 槽连砍 5 档（甚至出现 `Run 23/12` 倒挂）、把 `HEAVY` 锁死在 `6+6=12` 槽，导致队深打满（`128/128`、`180/192`）后按保护机制返回 `429`。 |
| **Infra错 ②：`T/O` (`exit=126` 60s 排队超时)** | `223`<br>(`LIGHT 18` / `HEAVY 205`) | `0.32%` | **Bug-1 人为触发**（占 `totalInfraFailed=258` 的 **`86.4%`**）。因两台 `HEAVY` 被永久锁死在 `6+6=12` 槽，排队命令等满 `60,000ms` 超时退出（记 `exit=126`）。 |
| **Infra错 ③：非排队超时执行期 `Err`（`exit=137` / 少量 `126`）** | **`35`**<br>(`LIGHT 18` / `HEAVY 17`) | **`0.050%`** | 在 **68,152 次**真实进入 `bwrap` 执行的命令中仅发生 35 次（**纯 `bwrap` 执行引擎可靠性 `99.95%`**）。抽样确认主要为：① **`exit=137`（SIGKILL）**：命令本身触发单命令资源保护上限（`light` 512MB/30s CPU、`heavy` 1024MB/120s CPU 被内核保护性杀掉），或轨迹自带 `kill -9` 循环（如 `qemu-alpine-ssh`）；② 极少量无执行权限/启动中断 `exit=126`。 |

---

## 3. 待修复完整问题总清单（共 7 个代码/运行态问题 + 1 个硬件物理容量结论）

### A. 必须修复的代码缺陷（4 个：1×P0 + 3×P1）

1. **[Bug-1 / P0] 双机模式下 `heavy` 沙盒“只缩不扩”锁死在 `6/6` + 单 tick 悬崖降槽**
   - **代码位置**：`apps/control-plane/src/resource-coordinator.ts`（L314–L358, L391–L472）
   - **根因**：`REGIME 1` 以 VM-1（AppVM）CPU `>= 82%` 为入口并提前 `return`，漏调 `splitVmSandboxClampTarget()`，导致双机模式（`separateSandboxHost=true`）下 VM-2 偶发 5s 尖峰把 `heavy` 直接从 `12→6` 单步腰斩后**再也无法恢复**；且 `light` 同样缺乏多 tick 防抖，一次尖峰即连续 `-4/tick` 砍到 10 槽。
   - **修复**：`REGIME 1` 在 `separateSandboxHost=true` 时严格按 VM-2 独立指标调用 `splitVmSandboxClampTarget()`（支持按 VM-2 负载平滑升回 10–12 槽）；降槽改为逐级 `-2` 且要求连续 2–3 tick 持续超阈值再降，消除悬崖式抖动。

2. **[Bug-2 / P1] Control Plane 漏代写 VM-2 沙盒节点指标进 PostgreSQL `server_metrics_samples`**
   - **代码位置**：`apps/control-plane/src/server.ts`（L1111–L1154）、`packages/storage-pg/src/cluster-inventory.ts`（L211–L260）
   - **根因**：VM-2 沙盒刻意零 `DATABASE_URL`，仅向 Redis 上报 5s 心跳；控制面未把 Redis 中的远程 `sandbox` 心跳每 30s 代写入 `server_metrics_samples`，导致 PG 中 `node_role='sandbox'` 记录恒为 0，`/ops` 图 5 贴底为 `0`、图 2/3 缺少 `SandboxVM` 双机曲线、单查 `sandbox-light-1/heavy-1/heavy-2` 无历史曲线。
   - **修复**：在 Control Plane 的 30s 采样回调中，读取 `bus.listLiveNodes('sandbox')` 并将无 PG 直连的远程沙盒节点快照代写入 `server_metrics_samples`（零变更 VM-2 权限边界）。

3. **[Bug-3 / P1] 客户端超时/断连后服务端孤儿 Turn 继续后台空跑，锁死 `UserHost` 回收**
   - **代码位置**：`benchmarks/cluster-e2e-load.ts`（L804–L849）、`apps/worker/src/seams/tenant-bridge-plugin.ts`、`apps/worker/src/user-host-manager.ts`
   - **根因**：① 压测端 `turn_timeout`/`stall_timeout` 后直接关 WS，未发 `session/cancel`；② 服务端对“WS 全部断开且长时间无客户端附着”的运行中 Turn 缺少看门狗上限，导致压测末尾积累 **`+154` 个孤儿 Turn**（占总活跃 Turn 35%），持续霸占 Worker CPU、沙盒槽位并阻断 `UserHost` 回收。
   - **修复**：压测客户端超时退出前发送 `session/cancel`；服务端增加可配置的“无 WS 附着孤儿 Turn 宽限取消 / 单 Turn 最大墙钟看门狗”（例如离线无订阅超过可配阈值自动 cancel，默认对短断网重连友好）。

4. **[Bug-4 / P1] 删除用户 API 未同步清理 NFS 工作区目录与 Redis 粘性路由**
   - **代码位置**：`apps/control-plane/src/server.ts`（L968–L981）
   - **根因**：`DELETE /api/ops/users/:uid` 仅删 PG 行并广播 `kick_user`，未删除 `users/<uid>` 目录与 `bus.deleteUserRoute(uid)`，导致压测累计在 NFS 残留 `1,446` 个孤儿目录（~2.1 GB，本次恢复已全部安全清理）。
   - **修复**：删除用户成功后同步调用 `bus.deleteUserRoute(uid)` 并校验路径位于 `usersRoot/<uid>` 内后异步清理该用户目录。

### B. 内存与高可用打磨项（3 个：1×P1 + 2×P2）

5. **[Issue-5 / P1] Worker 进程 `RSS` 池化滞留（glibc arena + V8 页不归还 OS）与 `process` `exit` 监听器小泄漏**
   - **证据**：本地 `--expose-gc` 实测裸 Cordis `Context` 仅 **`15.8 KB`**，空闲 DSH `UserHost` 边际 `heapUsed = +5.18 MB` / `RSS = +12.70 MB`；`dispose()` 10 个宿主后 `heapUsed` 正常回收 **93%**（仅留 `0.35 MB/宿主`，同时报 `MaxListenersExceededWarning: 11 exit listeners added to [process]`），但 `RSS` 一点未降（+128 MB 滞留不还 OS）。
   - **优化方向**：容器设置 `MALLOC_ARENA_MAX=2`（或评估 `jemalloc`）、追查并修复上游/胶水层 `process.on('exit')` 监听器泄漏、微调 `memory-pressure reap` 触发阈值（如 `60%` 提早回收）。

6. **[Issue-6 / P2] `UserHost` 插件树进一步瘦身与只读元数据进程级共享**
   - **证据**：每用户独立 `boot()` 整棵插件树占 `~5.2 MB heap / ~12.7 MB RSS`，且高频轮换冷启动是 Worker 单核 CPU 吃满的主因之一。
   - **优化方向**：继续剥离 `UserHost` 中 Web 服务端冗余插件，探索将模型目录/工具 schema 等只读结构提到 Worker 进程级共享。

7. **[Issue-7 / P2] Worker OOM 重启瞬间的 Gateway 快速摘除与幂等重试**
   - **证据**：`gateway-warn.log` 记录 Worker 崩溃至 Redis 15s TTL 过期窗口内出现 `ECONNREFUSED`（`preConnect=true`）。
   - **优化方向**：Gateway 遇到 `preConnect=true` 的 `ECONNREFUSED` 时立刻使该节点的本地路由缓存失效并排除重选健康 Worker，把故障切换黑窗压到 `<100ms`。

### C. 硬件物理容量边界结论（非代码 Bug）
- **单 Worker 健康甜点**：`35–45` 在线用户 / `40–50` 并行会话（CPU `50%–70%`、内存 `1.0–1.3 GiB / 1.8 GiB`、`EL p99 < 60ms`、0 OOM、通过率 93%+）。
- **双 8C16G 现状 vs 目标容量**：先修掉 Bug-1 ~ Bug-5 可零硬件成本消除 1,793 次沙盒排队错与 35% 孤儿 Turn 损耗；若业务需要长期稳定承载 **250+ 在线 / 375–500 并发且通过率 `>=90%`**，只需将 AppVM 升级至 **16C32G（10 台 Worker）** 或横向加 1 台 8C16G 纯 Worker 机，**Gateway / PG / Redis / VM-2 沙盒机均无需扩容**。

---

## 4. 干净生产态恢复核验（`2027-01-01 13:51 UTC`）

- **VM-2（`10.168.0.10`）**：已移除 `dsh-sandbox-mock-llm-1`，严格仅运行 **3 个** `(healthy)` 生产沙盒（`sandbox-light-1`、`sandbox-heavy-1`、`sandbox-heavy-2`，统一运行 `dsh-sandbox-heavy:v2` `dc78ce0`）；公网出站 `https://1.1.1.1` 实测阻断（严格 `NONE_AIRGAPPED`）。
- **VM-1（`34.94.211.6`）**：已移除 `deploy-worker-3/4/5-elastic`、`bench-soak-2h` 与压测 overlay，严格仅运行 **7 个** `(healthy)` 生产容器（`caddy`、`control-plane`、`gateway`、`postgres`、`redis`、`worker-1`、`worker-2`）；两台 Worker `DSH_MOCK_LLM_URL=<UNSET>`；自定义 `/opt/dsh-server/deploy/Caddyfile` 与 `.env` 未变动；磁盘可用 **`28 GB`（使用率 43%）**。
- **数据与存储洁净度**：PostgreSQL 严格保持 **12 名生产用户**（`admin`, `user`, `user0..user9`；`sim_u_* = 0`）、**2 把原 DeepSeek 密钥**（`pk_5ebb40638718470b`, `pk_cc22a7dae4a94e43`；`openai-compatible = 0`）、**12 条 `user_quotas`**；NFS 清理了 **`1,446` 个**历史孤儿压测用户目录并严格保留全部 **12 个**生产用户目录；Redis 仅余 7 个生产节点键。
- **公网入口**：`https://dsh.dongdesign.uk/health` 返回 **HTTP 200**（`ok: true`, `onlineWorkers: 2`, `onlineSandboxes: 3`）。
