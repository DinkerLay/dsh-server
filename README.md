# `dsh-server` (v2 Multi-Domain Distributed Multi-User & Control-Plane Architecture)

> 基于 **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** 零源码魔改构建的**面向 C 端可扩展、多故障域加固的分布式多用户 Web 服务端**与**独立集群控制平面（`/ops`）**。
>
> Horizontally scalable, multi-domain hardened multi-tenant Web Server & DSH-independent Control Plane built directly on `@deepseek-ai/dsh@0.4.0-rc.2`: Stateless Container-RAM-Aware Sticky Gateway (`apps/gateway`) + Elastic Per-User Cordis Workers (`apps/worker` with zero-port `ScopedWebServer` & anti-OOM admission guard) + Air-Gapped Dual-Tier Unified Allowlist-`bwrap` Sandbox Pool (`apps/sandbox-runner` with zero `DATABASE_URL` & 26 KB native C proxy) + Standalone Multi-Domain Control Plane (`apps/control-plane`) + PostgreSQL 16 + Redis 7 + VPC NFSv4.2.

---

## 一、整体多故障域分布式架构全景

`dsh-server` v2 的核心思想是**「按有状态 vs 无状态、高敏控制面 vs 不可信计算面拆成四大可独立水平扩缩容的服务角色」**：
- **控制面与数据面（`gateway` / `worker` / `control-plane`）** 直连唯一持久化真相层 **PostgreSQL 16** 与实时总线 **Redis 7**；
- **不可信沙盒计算域（`sandbox-light-*` / `sandbox-heavy-*`）** 可部署在独立无公网 VPC 机器（VM-2）上，**严格零 `DATABASE_URL`、零数据库直连凭据**，仅连 VPC 内网 Redis 7 并经 NFSv4.2 共享用户工作区；其监控时序由 **Control Plane 单一遥测写库汇聚**每 30s 批量写入 PostgreSQL，彻底兼顾安全最小权限与双机完整可观测性。

![DSH Server v2 Distributed Architecture Overview](docs/images/architecture-overview.png)

### 四大核心服务角色（单代码库多角色，支持单机与双机 VPC 多故障域）

| 服务角色 | 目录 | 职责与核心加固机制 | 水平扩容与隔离方式 | 宿主机特权 |
| :--- | :--- | :--- | :--- | :--- |
| **Layer 1 · 无状态动态粘性网关** | `apps/gateway` | 统一 Cookie/Bearer 鉴权（本地短缓存 + Redis `revoke_token` 秒级吊销）、强制剥离外部 `x-dsh-*` 伪造头并签发内部 HMAC-SHA256 身份头、`origin-form` 防 SSRF/TCP 隧道、32 MiB `413` 流式护栏与登录防刷 `429`；**容器工作集内存感知选路（`≥75%` 避让 / `≥85%` 悬崖）与 `≥88%` 全员过载 `503` 护航**；遇 TCP 拒连（`ECONNREFUSED`）立刻 5s 本地 `suspect` 拉黑并切机，遇 Worker 新冷启 `pre-exec 503` 则仅失效该用户粘性路由缓存并排除该节点透明改派（HTTP + WS Upgrade 全覆盖，不误伤该节点既有活跃会话），实现 **`<100ms` 秒级 CAS 切机**。 | `dsh-protected.slice` 固定物理核（`CPUWeight=800`, `OOM=-800`）；多副本前置 L4/L7 负载均衡 | **零特权** |
| **Layer 2 · 弹性共享池 Worker** | `apps/worker` | 1 份进程共享外壳（静态包 + Per-User `BootComposer` + `/keys` `/studio` `/account`）+ 进程内瘦身 **Per-User Cordis `UserHost` 池**（裁剪 50+ 浏览器专用 `ui-*` 插件、`MALLOC_ARENA_MAX=2`、零端口 `ScopedWebServer` + 4 大云化 Seam）；**容器工作集内存（`memory.current - inactive_file`）`≥60%` 离线快回收、`≥88%` 新用户冷启动防 OOM 硬闸门（返 `503 WORKER_MEMORY_PRESSURE` 由 Gateway 透明改派，绝不以 OOM 误杀活跃会话）**；内置 **Turn 跨断连孤儿看门狗（全断连 10m 宽限 / 单 Turn 45m 上限）**与 `SIGTERM` 优雅 Drain；同镜像预留 `TENANCY_MODE=single` / `tier=vip` 独享槽。 | `dsh-elastic.slice`（独占计算核）；由 Control Plane 经 Docker Socket 自动启停 `worker-3..N` 或人工横向加机 | **零特权**（不持有任何 `bwrap` / `SYS_ADMIN`） |
| **Layer 3 · 独立离线沙盒计算域** | `apps/sandbox-runner` | 全集群**唯一**持有 `bwrap` 命名空间权限的执行池。统一重工具链镜像（`dsh-sandbox-heavy:v2`）承载 **`light`（24 槽快通道防队头阻塞）+ `heavy`（10+10 槽编译/pytest 重计算）双分级池**并支持 Light→Heavy 自动溢出；allowlist `--tmpfs /` `bwrap`（`--cap-drop ALL`、`--clearenv`、隔离 `/app`）只读挂系统库、读写挂用户专属 `/workspace` 与持久化 **`/opt/user-env`**（`pip`/`npm`/`venv` 跨沙盒节点通用）；Worker 侧通过 **26 KB 原生 C 代理 `dsh-sandbox-proxy`（`0.66 MB` RSS）**动态选路并支持 Per-User RR 公平队列与远程 `SIGKILL`。 | 独立无公网 VPC 机器（`deploy/docker-compose.sandbox-vm.yml`），**零 `DATABASE_URL`**，按需增减 `sandbox-light-*` / `sandbox-heavy-*` | 仅容器内 `SYS_ADMIN` / `NET_ADMIN`（进 `bwrap` 前立刻 `--cap-drop ALL`） |
| **独立集群控制平面（`/ops`）** | `apps/control-plane` | **完全脱离 DSH 与 Worker 进程**的独立运维管理台（Caddy 将 `/ops/*`、`/api/ops/*` 直连 `control-plane:3090`，Worker 全挂仍 100% 可用）。内置 **多故障域双向资源协调器**（AppVM 与 SandboxVM 独立决策环路 + 3-tick 防抖平滑步进，互不锁死）、**单一遥测写库汇聚**（每 30s 经 Redis 短锁批量将无 PG 沙盒心跳代写进 PG `server_metrics_samples`）、弹性 Worker 扩缩容、双分级沙盒水位与强杀、Prometheus `/metrics`、以及 **完整租户跨介质销毁**（`DELETE /api/ops/users/:uid` 原子清理 PG + Redis 路由/令牌 + 强杀远端沙盒 + 路径校验清理 NFS 目录）。 | `dsh-protected.slice` 固定物理核；无状态直连 PG/Redis，支持多副本（分布式锁防重复写时序） | **零特权** |

---

## 二、Worker 内部三路分流、容器级防 OOM 背压与毫秒级切机闭环

为什么全面采用「进程共享外壳 + 进程内瘦身 Per-User Cordis + 零端口 `ScopedWebServer` + 容器级抗 OOM 背压」？

- **原生单租户语义、零跨用户串号**：每个活跃用户独占一个瘦身 Cordis `Context` + 纯内存 `ScopedWebServer` + 独立 `typertGateway`，原生 `session-controller` / `workspace-controller` 零改动直跑，彻底消灭跨用户 WS 广播与路径反推补丁。
- **按容器真实工作集内存闭环护航，告别 OOM 连坐**：Linux `cgroup v2` 采样统一采用 `memory.current - inactive_file`（剔除 NFS 页缓存干扰），串联「Redis 选路避让（`≥75%/85%`）→ Worker 离线快回收（`≥60%/80%`）→ 新冷启 `88%` 闸门返 `503` + Gateway 透明改派 → 全员 `≥88%` 网关优雅限流」四级闭环，宁可短暂拒绝新冷启，绝不让单节点 OOM 抹掉 50+ 正在对话的活跃用户。
- **Turn 跨断连生命周期收口**：客户端/压测超时放弃前主动发送 `session/cancel`；服务端补充可配置的孤儿 Turn 看门狗（`DSH_ORPHAN_TURN_GRACE_MS` 默认 `10m` 保护正常断网重连，`DSH_MAX_TURN_WALL_MS` 默认 `45m` 兜底），彻底杜绝僵尸 Turn 永久钉死 `UserHost` 与配额租约。

![Worker 3-Branch Routing, Anti-OOM Backpressure & Owner Fence Failover](docs/images/worker-3branch-and-failover.png)

### 端到端数据流、防 OOM 改派与切机时序（Mermaid）

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser (DSH UI / /ops)
    participant Caddy as Caddy 2 (TLS Edge)
    participant GW as Stateless Gateway (Protected Slice)
    participant Redis as Redis 7 (Router + Pub/Sub)
    participant W1 as Worker-1 (Elastic Slice)
    participant W2 as Worker-2 (Elastic Slice)
    participant SBX as VM-2 Air-Gapped Sandbox (0 PG Creds)
    participant CP as Control Plane (/ops)
    participant PG as PostgreSQL 16 (owner_fence)

    Browser->>Caddy: HTTPS / + WSS /api/remote.mux
    Caddy->>GW: 透传 CF-Connecting-IP / X-Forwarded-Proto
    GW->>PG: 校验会话 Cookie（缓存 + Redis revoke_token 秒级失效）
    GW->>Redis: 容器工作集 RAM 感知选路 -> CAS 绑定 route:userA -> worker-1
    GW->>W1: 剥离伪造 x-dsh-* 后签发 HMAC 内部头 + 原始 TCP WS 隧道
    W1->>W1: 88% 工作集防 OOM 闸门通过 -> 懒创建瘦身 UserHost(userA)
    W1->>PG: acquireFence(sessionId, worker-1) -> owner_fence = 1 (90s 批量续租)
    W1->>Redis: 按命令特征分类 light/heavy 选最闲沙盒节点 -> sandbox-light-1 / heavy-1
    W1->>SBX: 原生 C 代理 dsh-sandbox-proxy (0.66 MB RSS) -> VPC HTTP Upgrade 流式通道
    SBX-->>W1: allowlist --tmpfs / bwrap (/workspace + /opt/user-env) 返回 stdout/stderr/exit
    W1->>PG: 单条原子 CTE 即时落盘 session_events (校验 fence = 1)
    SBX-->>Redis: 5s 上报心跳（含 cgroup 工作集内存，零 PG 直连）
    CP->>Redis: 每 30s 分布式锁读取无 PG 远端沙盒心跳
    CP->>PG: 单一遥测写库汇聚批量写入 server_metrics_samples

    Note over W1,W2: 场景 A：worker-1 崩溃 ECONNREFUSED（5s suspect 拉黑）或新冷启 88% 返 pre-exec 503（仅失效路由缓存+排除节点）
    GW->>Redis: <100ms 失效本地路由缓存并排除 worker-1，原子 CAS 切 route:userA -> worker-2（HTTP + WS Upgrade 全覆盖）
    W2->>PG: 原子接管会话 -> owner_fence 递增为 2（旧 worker-1 假死写入触发 SESSION_FENCE_STALE 被拒）
    Browser-->>W2: ClientRemote 自动重连 + RemoteJournalStream 无损补帧
```

---

## 三、关键工程指标、容量模型与实测数据

以下数据均来自本仓库实机测量与自动化回归验证：

- **原生 C 沙盒代理内存降幅（`119.1×`）**：
  - Node.js 代理（`proxy-client.js`）：每条持久 Bash 会话在 Worker 内常驻 **79.12 MB RSS**（100 路约 7.9 GB）。
  - 原生 C 代理（`apps/sandbox-runner/native/dsh-sandbox-proxy.c` → 26 KB ELF）：每条持久 Bash 仅占 **0.66 MB RSS**（100 路约 66 MB），支持 `poll()` 全双工流式透传、Base64 防注入 CWD（支持任意 UTF-8/中文目录）、跨节点 pre-upgrade 溢出重试以及 `SIGINT`/`SIGTERM` 远程信号转发。
- **瘦身 Per-User Cordis 内存基线与容量模型（实测）**：
  - 裸 Cordis `Context` 仅 `15.8 KB`；裁剪 50+ 浏览器专用 `ui-*` 与桌面冗余插件后，单个活跃 DSH `UserHost` 稳态增量从 `+12.70 MB RSS` 降至 **`+7.35 MB RSS`**（`-42.1%`），叠加 `MALLOC_ARENA_MAX=2` 与零 `exit` 监听器泄漏。
  - **推荐单机/双机容量配比**：
    - 单个 `1.8 GiB` Worker 容器建议承载 **55–65 个活跃并发用户**（保留安全 GC/事件缓冲裕度，88% 硬闸门护航零 OOM）；
    - **双 8C16G VPC 生产拓扑**（VM-1 `dsh-protected.slice` 2.5G + `dsh-db.slice` 2.2G + `dsh-elastic.slice` 5×Worker 9.3G；VM-2 `sandbox-light-1` 2G/24槽 + `sandbox-heavy-1/2` 各 5G/10槽）：稳定支撑 **250–300 并发在线用户** 与 **44 并发 `bwrap` 沙盒执行槽**；需更高并发（500–1000 在线）只需横向增加 AppVM Worker 副本或提升单机规格。
- **4 大云化 Seam 与零本地状态孤岛**：
  1. `ctx.sessionPersistence`（`apps/worker/src/seams/session-persistence-pg-plugin.ts`）：PostgreSQL 16 单条 CTE 每批即时落盘（剥离 `\u0000` NUL 与孤立 UTF-16 代理项 + 毒丸事件隔离墓碑）、原子 `owner_fence`（同进程双开拦截 + 同 `nodeId` 重启 0ms 自愈 + 死节点 CAS 抢占 + Worker 级批量 `renewLeases`）、PG 全文检索取代本地 SQLite。
  2. `ctx.storage`（`apps/worker/src/seams/storage-pg-plugin.ts`）：PostgreSQL `storage_kv` 表持久化 Workspace / 置顶 / 归档。
  3. `ctx.attachments`（`apps/worker/src/seams/attachments-pg-plugin.ts`）：PostgreSQL 二进制附件存储（按 `tenantId` 强隔离，预留 S3 驱动接口），切机零 `404`。
  4. `ctx.fs` + `ctx.sandbox`（`packages/server-plugin/src/strict-fs-plugin.ts` + `apps/worker/src/seams/remote-sandbox-plugin.ts`）：Strict-FS 祖先路径规范化 + `workspaceQuotaMb` 硬性磁盘配额 + 原生 C 代理远端双分级沙盒执行 + 跨节点统一 `/opt/user-env` 环境。
- **纵深安全边界**：
  - **Gateway 防线**：严格校验 `origin-form` 请求目标，剥离外部 `x-dsh-*` 伪造头，生产态强制校验 `DSH_INTERNAL_SECRET` 与 `DSH_SERVER_KEY_ENCRYPTION_SECRET`。
  - **Unified Default-Deny RBAC**：`apps/worker/src/seams/tenant-bridge-plugin.ts` 在 `dispatchRpc`（HTTP）与 `openWireStream`（WS `/api/remote.mux`）双通道统一拦截，封禁普通用户访问宿主特权插件与 `danger-full-access`。
  - **SSRF 防护**：`packages/server-plugin/src/ssrf-guard.ts` 完整实现 RFC 6890 IPv4 + 8×16-bit IPv6 与 DNS 重绑定防护。
  - **租户 BYOK 与平台密钥隔离**：支持 **DeepSeek / Anthropic Claude / Google Gemini / OpenAI / 自定义 OpenAI 兼容接口**；全部密钥使用 **AES-256-GCM** 静态加密；支持平台密钥模型白名单、用户 Key 优先与日配额门控。
  - **前端全开放定制与 OpenUI**：`/studio` 支持个人主题/壁纸/品牌名与浏览器白名单 TSX 插件编译（`@dsh-server/plugin-compiler`），内置 OpenUI 生成式 UI 与 `/?safe_mode=1` 急救模式。

---

## 四、仓库目录结构

```text
dsh-server/
├── docs/
│   ├── images/
│   │   ├── architecture-overview.png         # 多故障域分布式架构全景图
│   │   └── worker-3branch-and-failover.png   # Worker 三路分流、容器级防 OOM 与切机闭环图
│   ├── ARCHITECTURE.md                       # v2 多故障域架构、防 OOM 背压与安全契约详解
│   └── BENCHMARK_REPORT.md                   # 压测基线与调优参考
├── sql/migrations/                           # 6 份幂等 PG 16 迁移（0001_init .. 0006_cluster_v2）
├── apps/                                     # 4 大可独立水平扩容服务进程
│   ├── gateway/                              # Layer 1: 无状态鉴权、容器 RAM 感知选路/过载保护与 <100ms 切机网关
│   ├── worker/                               # Layer 2: 共享外壳 + 瘦身 Per-User Cordis + 4 Seams + 孤儿看门狗 + 88% 防 OOM 闸门
│   ├── sandbox-runner/                       # Layer 3: 独立白名单 bwrap 沙盒执行池 + 原生 C 代理 (native/dsh-sandbox-proxy.c)
│   └── control-plane/                        # 独立集群运维台 (/ops)、多故障域资源协调器、单一遥测写库汇聚与 Docker 扩缩器
├── packages/                                 # 共享基础库（单一事实源）
│   ├── cluster-core/                         # 内部 HMAC 鉴权、Redis 动态路由/短锁/Suspect 总线、cgroup v2 工作集遥测
│   ├── storage-pg/                           # PostgreSQL 16 连接池、迁移、owner_fence、KV、附件、AES 密钥库、双机时序聚合
│   ├── sandbox/                              # Strict-Read 围栏、跨节点持久化 /opt/user-env 与统一白名单 bwrap-runner.sh
│   ├── quota/                                # 全局 & 每用户并发池 + Per-User RR 公平 SandboxExecutionQueue
│   ├── plugin-compiler/                      # 浏览器白名单 TSX/JSX -> DSH __ModuleLoader__ 编译器
│   └── server-plugin/                        # 共享 Default-Deny RBAC、BYOK 桥接、SSRF 防护、Strict-FS、自助页面
├── plugins/                                  # OpenUI 生成式 UI、user-theme 与个人前端插件模板
├── deploy/
│   ├── Dockerfile                            # 应用主镜像（Node 24 + gcc 原生 C 代理 + bubblewrap）
│   ├── Dockerfile.sandbox-heavy              # 统一沙盒镜像（Python/Node/gcc/g++/pytest/pandas/scipy/esbuild/bwrap）
│   ├── setup-cgroups.sh                      # Linux systemd cgroup v2 三切片物理核隔离初始化脚本
│   ├── docker-compose.yml                    # 单机 9 容器基础编排（PG + Redis + sandbox-1/2 + worker-1/2 + gateway + CP + Caddy）
│   ├── docker-compose.isolation.yml          # Linux cgroup v2 物理核与内存硬隔离叠层（protected / db / elastic 三切片）
│   ├── docker-compose.app-only.yml           # 双机 VPC 拆分 VM-1 叠层（撤掉本地沙盒，全弹性核留给 Worker，VPC 暴露 Redis）
│   ├── docker-compose.sandbox-vm.yml         # 双机 VPC 拆分 VM-2 独立离线沙盒编排（light-1 + heavy-1/2，零 DATABASE_URL）
│   ├── docker-compose.bench.yml              # 单机压测叠层（按需挂载外部 mock-llm，生产默认关闭）
│   ├── docker-compose.bench.vpc.yml          # 双机 VPC 压测叠层（将 mock-llm 下沉至 VM-2，零干扰 VM-1）
│   └── Caddyfile                             # 边缘 TLS 分流（/ops/* -> control-plane, /* -> gateway）
├── benchmarks/
│   └── cluster-e2e-load.ts                   # 多用户多 Session 轮换浸泡压测驱动（对接外部 DinkerLay/mock-llm）
└── tests/                                    # 12 组全链路单测、安全对抗、弹性扩缩、沙盒分级与多故障域防 OOM 回归测试
```

---

## 五、快速启动与集群部署

### 方式一：单机 Docker Compose 生产部署（含 Linux cgroup v2 硬隔离）

```bash
# 1. 配置生产环境变量（强制要求 >=16 字符随机密钥）
cp .env.example deploy/.env
# 设置 POSTGRES_PASSWORD / DSH_SERVER_KEY_ENCRYPTION_SECRET / DSH_INTERNAL_SECRET / DSH_DOMAIN / DSH_SERVER_TRUSTED_HOSTS

# 2. （推荐，Linux 宿主机执行一次）初始化 cgroup v2 三切片物理核护栏
sudo bash deploy/setup-cgroups.sh

# 3. 构建镜像并启动完整集群（本地无域名可去掉 --profile tls）
docker compose -p deploy -f deploy/docker-compose.yml --env-file deploy/.env build sandbox-1
docker compose -p deploy \
  -f deploy/docker-compose.yml \
  -f deploy/docker-compose.isolation.yml \
  --profile tls --env-file deploy/.env up -d --remove-orphans
```

### 方式二：双机 VPC 多故障域生产部署（推荐用于 C 端高并发生产）

- **VM-1（控制面 + 存储 + 纯 Worker 节点）**：仅暴露公网 HTTPS 443，经 VPC 内网导出 NFSv4.2 (`/var/lib/dsh-server`) 与受 `DOCKER-USER` iptables 白名单保护的 Redis `:6379`：
  ```bash
  docker compose -p deploy \
    -f deploy/docker-compose.yml \
    -f deploy/docker-compose.isolation.yml \
    -f deploy/docker-compose.app-only.yml \
    --profile tls --env-file /opt/dsh-server/.env up -d --remove-orphans
  ```
- **VM-2（独立无公网离线沙盒计算节点，零 `DATABASE_URL`）**：仅挂载 VM-1 的 VPC NFSv4.2 与 VPC Redis，运行统一镜像的 `sandbox-light-1` + `sandbox-heavy-1/2`：
  ```bash
  docker compose -p dsh-sandbox \
    -f deploy/docker-compose.sandbox-vm.yml \
    --env-file /opt/dsh-server/.env.sandbox up -d --remove-orphans
  ```

### 方式三：本地源码开发运行（需 Node `>=24.22.3`、`gcc`、`bubblewrap`、PostgreSQL 16、Redis 7）

```bash
pnpm install && pnpm run build
cp .env.example .env && pnpm run db:migrate

pnpm run start:sandbox        # Sandbox Runner (默认 127.0.0.1:4100)
pnpm run start:worker         # Worker Node (默认 127.0.0.1:3081)
pnpm run start:control-plane  # Independent Control Plane /ops (默认 127.0.0.1:3090)
pnpm run start:gateway        # Stateless Gateway (默认 127.0.0.1:3080)
```

启动后访问入口：
- **用户工作台**：`https://<你的域名>/`（首次访问自动引导 `/setup` 创建管理员；急救模式 `/?safe_mode=1`）
- **独立集群控制平面**：`https://<你的域名>/ops`（双机 CPU/RAM/沙盒 7 天监控、弹性扩缩与 Drain、连通性与路由表、双分级沙盒水位与强杀、日库存分析、用户/配额/密钥与全介质删户）
- **个人自助中心**：`/keys`（BYOK）、`/studio`（前端定制与 TSX 插件）、`/account`（账号与用量明细）

---

## 六、验证、测试与真实场景仿真压测

```bash
# 全量编译（含原生 C 代理）+ 12 包严格 TypeScript 类型检查 + 全套单元/安全/集群 E2E 与架构加固测试
pnpm run build && pnpm run typecheck && pnpm test
```

### 零 LLM 消耗多用户多 Session 浸泡压测（对接独立开源 [`DinkerLay/mock-llm`](https://github.com/DinkerLay/mock-llm)）

Mock LLM 服务与多轮基准题库（8 大真实用户场景）已抽离至独立仓库 [**`DinkerLay/mock-llm`**](https://github.com/DinkerLay/mock-llm)。本仓库通过按需覆盖层（[`deploy/docker-compose.bench.yml`](deploy/docker-compose.bench.yml) / [`deploy/docker-compose.bench.vpc.yml`](deploy/docker-compose.bench.vpc.yml)）与 [`benchmarks/cluster-e2e-load.ts`](benchmarks/cluster-e2e-load.ts) 驱动压测，**生产默认完全不开启**：

```bash
# 1. 按需挂载独立 dinkerlay/mock-llm 容器（200 tokens/s SSE，默认模型 mock-llm-v1）
docker compose -p deploy -f deploy/docker-compose.yml -f deploy/docker-compose.bench.yml --profile tls --env-file deploy/.env up -d

# 2. 运行多用户轮换/抽干浸泡仿真
docker run --rm --network deploy_default -v $(pwd)/benchmarks:/app/benchmarks:ro dsh-server:v2 \
  ./node_modules/.bin/tsx benchmarks/cluster-e2e-load.ts \
  --url=http://gateway:3080 --ops-url=http://control-plane:3090 --mock-url=http://mock-llm:4900/v1 \
  --mode=soak --users=100 --online-users=50 --duration-sec=600 --cleanup

# 3. 压测完成后切回纯净生产（自动关闭 mock-llm 并恢复私网 SSRF 保护）
docker compose -p deploy -f deploy/docker-compose.yml --profile tls --env-file deploy/.env up -d --remove-orphans
```

更多架构不变量、防 OOM 机制与安全契约请参阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
