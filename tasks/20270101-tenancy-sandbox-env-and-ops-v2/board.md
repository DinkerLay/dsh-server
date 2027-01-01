# Task Board: `20270101-tenancy-sandbox-env-and-ops-v2` (L2/L3 — Authoritative Turn Accounting, Sticky Balance, Unified Sandbox Image + Per-User Env, Ops v2 & 2h Soak Mode)

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨模块状态机重构 + Redis 粘性选路均衡 + `bwrap` 多租户隔离挂载升级 + `sandbox-light`/`heavy` 统一基础镜像 + Ops 监控大盘升级 + 2 小时轮换浸泡压测模式；须经独立对抗评审并零遗留 P0/P1 后上线）。
- **用户拍板边界（2027-01-01）**：
  1. **沙盒用户自装环境联网边界**：本 task 落地 **同镜像异配额 + `/workspace` 统一路径 + 用户专属持久化 `/opt/user-env`**，**继续保持 VM-2 严格离线断网（`NONE_AIRGAPPED`）**，在线 PyPI/npm 白名单包代理留待下一期单独实施；
  2. **2 小时浸泡压测口径**：代码与大盘验证完成后，先在现有 **双 8C16G** 集群直接跑 **500 注册用户 / 250 随机在线 / 每人 1–2 Session / 持续 2 小时** 的真实轮换浸泡测试，摸清 8C16G 内存回收曲线与真实并发天花板。

## 2. 核心设计不变量（Invariants）
- **`INV-T1`（单一事实来源 Turn 生命周期与并发配额）**：
  - `activeTurns`（Worker 上报的 `activeAgents`）与 `QuotaConcurrencyManager` 根会话租约 MUST 挂在 DSH Session 权威事件源（`ctx.on('session/event')` 的 `turn/start` ↔ `turn/end` + `session/disposed` + `session.cancel` 兜底定时 + `UserHost` dispose 清理），禁止在 `session/prompt` 异步 RPC 返回的 `finally` 里提前归零释放。
  - 每个 `sessionId` 采用幂等 `Set<string>` 跟踪，绝不重复计数、绝不因二次 prompt 拒绝误清运行中 Turn、绝不因 `turn/start` 缺失永久泄漏（30s pending 兜底计时 + `QuotaConcurrencyManager.touchSessionActivity` 刷新长时活跃 Turn 防止 15m TTL 误逐 25m 长会话）。
  - 同步恢复 `resource-coordinator` 的 `INV-1`（活跃 Turn > 0 绝不缩容）与真实 `avgAgents` 提前扩容能力。
- **`INV-T2`（无惊群突发粘性均衡选路）**：
  - `packages/cluster-core/src/redis-bus.ts` `resolveOrAssignWorker` / `pickLeastLoadedNode` 综合 Redis 内实际已绑定的粘性路由用户数（通过 `dsh:routes:index` 短缓存统计各 Worker 已绑定租户数）+ 本地 30s `recentAssignments` 分配记忆 + 真实 `activeAgents` 权重，并收紧瞬时 `elPenalty` 避免心跳间隙 2:1 惊群倾斜。
- **`INV-T3`（同镜像、异配额 —— 消除 `light` / `heavy` 环境割裂）**：
  - `deploy/Dockerfile.sandbox-light` 与 `deploy/Dockerfile.sandbox-heavy` 共享同一套标准工具链基础镜像（`dsh-sandbox-base:v2`，全套 Python 数据科学 + Node 24/pnpm/tsc/vite + gcc/g++/cmake/make/git/rg/jq/sqlite3），`light` 与 `heavy` 仅通过环境变量区分并发槽位与单命令资源上限（`light`: 24 槽 / 512MB / 30s；`heavy`: 10 槽 / 1024MB / 120s），保证同一用户跨节点看到 100% 一致的底座环境。
- **`INV-T4`（严格多租户隔离的 `/workspace` 与 `/opt/user-env` 持久化叠层）**：
  - `packages/sandbox/scripts/bwrap-runner.sh` 与 `apps/sandbox-runner/src/server.ts` 严格校验 `$DSH_USERS_ROOT/<uid>/workspace` 与 `$DSH_USERS_ROOT/<uid>/env` 均物理位于同一 `<uid>` 目录下（拒绝符号链接逃逸与跨用户路径）：
    - 将用户 `workspace` 同时绑定到规范路径 `$USER_WS` 与标准路径 `/workspace`（默认 `HOME` 保留兼容并支持 `cd /workspace`）；
    - 自动预建并绑定用户专属 `env/` 到 `/opt/user-env`（含 `venv/`、`npm-global/`、`bin/`、`cache/`，`workspace-write` 可写、`read-only` 只读；按需创建 `--system-site-packages` venv），自动注入 `PATH=/opt/user-env/venv/bin:/opt/user-env/npm-global/bin:/opt/user-env/bin:...`、`VIRTUAL_ENV`、`PIP_PREFIX`、`NPM_CONFIG_PREFIX`、`PIP_CACHE_DIR`、`NPM_CONFIG_CACHE`；
    - 严格零串味：用户 A 安装在 `/opt/user-env` 的包跨 `light`/`heavy` 节点永久可用，用户 B 不可见；`/app`、`/root`、宿主机密钥与兄弟用户目录绝不暴露。
- **`INV-T5`（沙盒状态语义分层与 Ops v2 可观测性）**：
  - `LiveSandboxExecRecord.status` 拆分为 `'queued' | 'running' | 'completed' | 'exited_nonzero' | 'failed' | 'killed'`：正常执行完但子进程返回非零退出码标为 `'exited_nonzero'`，仅队列拒绝/超时/`bwrap` 启动异常/OOM 标为 `'failed'`；节点心跳与 `/api/ops/sandboxes` 暴露累计 `totalCompleted` / `totalExitedNonZero` / `totalInfraFailed`。
  - `ClusterNodeReporter` 上报容器真实内存上限 `containerMemLimitMb`（读取 cgroup v2 `memory.max`）；`queryClusterMetricsSeries` 无需迁表直接按 `node_role` 拆分 `appHostCpuPct` / `sandboxHostCpuPct` / `appMemPct` / `sandboxMemPct`。
  - `/ops` 升级 5 项：沙盒 4 档状态徽标+筛选+健康率、双机 CPU/RAM 独立曲线、节点表容器真实内存占比与均衡度、500 用户搜索+Worker/状态筛选+防 DOM 卡顿分页、实时 503/沙盒 Infra 故障可观测条。
- **`INV-T6`（真实 2 小时轮换浸泡压测模式）**：
  - `benchmarks/cluster-e2e-load.ts` 新增 `--mode=soak`（`--total-users=500 --online-users=250 --sessions-min=1 --sessions-max=2 --duration-sec=7200 --user-churn-tasks=2`），在 500 用户池中动态保持 250 人在线（跑完随机任务数后下线、释放连接、随机换新人上线），全程采样并报告：平台 E2E 通过率、沙盒 Infra 健康率、命令 `exit=0` 率、2 小时 Worker/AppVM/SandboxVM 内存轨迹与峰值。

## 3. 待办与执行进度（CLOSED — `dc78ce0`）
- [x] 建立 L2/L3 task board 与全链路源码审计
- [x] 实现 `INV-T1`（权威 `activeTurns` + 配额刷新）与 `INV-T2`（Redis 粘性均衡选路 + 协调器防误缩容）
- [x] 实现 `INV-T3`（统一基础沙盒镜像）与 `INV-T4`（`/workspace` + `/opt/user-env` 隔离叠层）与 `INV-T5` 后端状态分层
- [x] 实现 `INV-T5` Ops 监控大盘 v2（后端聚合 + UI 5 项升级 + cgroup v2 工作集内存 `memory.current - inactive_file`）
- [x] 实现 `INV-T6` 2 小时 `soak` 轮换压测模式 + 全量新增单测（`11/11` 测试文件 / `95/95` 用例全绿）
- [x] 独立 L2/L3 对抗评审（3 轮：`history/findings/round-1.md`、`round-2.md`，Round-3 PASS 零遗留 P0/P1）
- [x] 部署到 GCP 双 8C16G 集群 + 90s 冒烟 + 执行 1 小时（`3,550s`）500U/250 在线轮换实测（按用户指令提前收尾并提取全量问题清单）
- [x] 恢复干净生产态 + 落盘实测证据与待修问题总清单（`history/evidence/soak-1h-500u-250online-findings.md`）并关闭本 task（新发现的 7 项待修问题转入下一期修复 task）

## 4. 生产红线（部署/压测阶段强制守卫）
- VM-2（`10.168.0.10`）严格保持 `NONE_AIRGAPPED`，绝不放开公网出站。
- 保护 12 名生产用户（`admin`, `user`, `user0..user9`）、2 把原 DeepSeek 密钥（`pk_5ebb40638718470b`, `pk_cc22a7dae4a94e43`）与 VM-1 自定义 `Caddyfile` / `.env`。
- 2 小时浸泡测试结束立即恢复干净生产态并做全项核验。
