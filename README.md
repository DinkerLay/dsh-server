# `dsh-server` (v2 Distributed Multi-User & Control-Plane Architecture)

> 基于 **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** 零源码魔改构建的**面向 C 端可扩展分布式多用户 Web 服务端**与**独立集群控制平面（`/ops`）**。
>
> Horizontally scalable, multi-tenant Web Server & DSH-independent Control Plane built directly on `@deepseek-ai/dsh@0.4.0-rc.2`: Stateless Sticky-Routing Gateway (`apps/gateway`) + Shared-Pool Per-User Cordis Workers (`apps/worker` with zero-port `ScopedWebServer`) + Native-C-Proxied Independent Allowlist-`bwrap` Sandbox Pool (`apps/sandbox-runner`) + Standalone Cluster Control Plane (`apps/control-plane`) + PostgreSQL 16 (`owner_fence`, `storage-pg`, `attachments-pg`, PG FTS, 7-day multi-node telemetry) + Redis 7.

---

## 一、整体分布式架构全景

`dsh-server` v2 的核心思想是**「把单机多租户彻底拆成四类职责单一、可各自独立水平扩缩容的无状态/软状态节点」**，并让所有节点共享 PostgreSQL 16 + Redis 7 这一唯一状态真相层：

![DSH Server v2 Distributed Architecture Overview](docs/images/architecture-overview.png)

### 四大核心服务角色（单镜像多角色，`deploy/docker-compose.yml`）

| 服务角色 | 目录 | 职责与核心机制 | 水平扩容方式 | 宿主机特权 |
| :--- | :--- | :--- | :--- | :--- |
| **Layer 1 · 无状态动态粘性网关** | `apps/gateway` | 统一 Cookie 鉴权、强制剥离客户端伪造 `x-dsh-*` 头并签发内部 HMAC-SHA256 身份头（含 `tokenHash` 供注销/改密保活）、拦截 `//host` / 绝对 URL SSRF 与 TCP 隧道、流式 HTTP 代理（10 MiB `413` 护栏 + 仅预连接重试）、原始 TCP WebSocket 隧道、Redis `userId → Worker` 原子 CAS 粘性路由与故障自动切机。 | 直接增加 `gateway-N` 副本，前置 L4/L7 负载均衡 | **零特权** |
| **Layer 2 · 共享池 Worker 节点** | `apps/worker` | 1 份进程共享外壳（`dsh-client-modules` 静态包 + Per-User `BootComposer` + 自助中心 `/keys` `/studio` `/account`）+ 进程内 **Per-User Cordis `UserHost` 池**（零端口内存 `ScopedWebServer` + 独立 `typertGateway` + 4 大构造期硬绑定 `tenantId` 的云化 Seam + 闲置回收 + `SIGTERM` 优雅 Drain）。同一镜像预留 `TENANCY_MODE=single` / `DSH_NODE_TIER=vip` 独享容器槽位。 | 直接增加 `worker-3..N`，向 Redis 上报心跳即自动接入新流量 | **零特权**（不持有任何 `bwrap` / `SYS_ADMIN`） |
| **Layer 3 · 独立沙盒执行池** | `apps/sandbox-runner` | 全集群**唯一**持有 `bwrap` 命名空间权限的执行池。启动向 Redis 注册节点与负载评分；Worker 侧通过 **21.8 KB 原生 C 代理 `dsh-sandbox-proxy`** 动态经 Redis 选出最闲沙盒节点建立 HTTP Upgrade 全双工流式通道；内置全局/单用户公平并发队列（断连即刻 `AbortSignal` 撤销防僵尸）与默认拒绝 `--tmpfs /` 白名单 `bwrap`（`--cap-drop ALL`、`--clearenv`、隔离 `/app` 与宿主密钥）；支持管理员跨节点一键 `SIGKILL`。 | 直接增加 `sandbox-2..N`，Redis 自动发现并负载均衡 | 仅容器内 `SYS_ADMIN` / `NET_ADMIN`（进 `bwrap` 前立刻 `--cap-drop ALL`） |
| **独立集群控制平面（`/ops`）** | `apps/control-plane` | **完全脱离 DSH 与 Worker 进程**的独立运维管理台。Caddy 边缘层将 `/ops/*`、`/api/ops/*` 直连 `control-plane:3090`，即使 Gateway 或全部 Worker 宕机，运维人员依然可以查看 7 天多节点监控、日库存/表体积、PG/Redis 连通性探针、粘性路由表、运行中沙盒强杀、下发 Worker 优雅 Drain、管理用户/配额/平台密钥并经 Redis Pub/Sub 跨全集群秒级踢下线。 | 无状态直连 PG/Redis，可按需多副本 | **零特权** |

---

## 二、Worker 内部三路分流、Per-User Cordis 与高可用防脑裂

为什么放弃「单全局 Cordis + 外挂事件过滤（v1）」而全面转向「进程共享外壳 + 进程内 Per-User Cordis + 零端口 `ScopedWebServer`（v2）」？

- **原生单租户语义、零跨用户串号**：每个活跃用户独占一个轻量 Cordis `Context` + 纯内存 `ScopedWebServer` + 独立 `typertGateway`，原生 `session-controller` / `workspace-controller` 零改动直跑，彻底消灭跨用户 WS 广播、路径反推归属与全局目录覆写补丁。
- **不该按用户复制的绝不复制**：静态资源（`dsh-client-modules`）、首页 HTML 编排（`BootComposer`）、自助页面与 PG/Redis 连接池全部留在进程级共享外壳，仅有一份内存开销。
- **4 大云化 Seam 构造期硬绑定 `tenantId`**：彻底消灭节点本地 JSON / SQLite / 附件孤岛，任意节点宕机或滚动发版时可无缝切换至兄弟节点续接。

![Worker 3-Branch Routing, Per-User Cordis & Owner Fence Failover](docs/images/worker-3branch-and-failover.png)

### 端到端数据流与切机时序（Mermaid）

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser (DSH UI / /ops)
    participant Caddy as Caddy 2 (TLS Edge)
    participant GW as Stateless Gateway
    participant Redis as Redis 7 (Router + Pub/Sub)
    participant W1 as Worker-1 (Per-User Cordis)
    participant W2 as Worker-2 (Failover Target)
    participant SBX as Sandbox-1 (bwrap Pool)
    participant PG as PostgreSQL 16 (owner_fence)

    Browser->>Caddy: HTTPS / + WSS /api/remote.mux
    Caddy->>GW: 透传 CF-Connecting-IP / X-Forwarded-Proto
    GW->>PG: 校验会话 Cookie（缓存 + Redis revoke_token 秒级失效）
    GW->>Redis: 查询/CAS 绑定 route:userA -> worker-1
    GW->>W1: 剥离伪造 x-dsh-* 后签发 HMAC 内部头 + 原始 TCP WS 隧道
    W1->>W1: UserHost(userA) 懒创建（ScopedWebServer + Default-Deny RBAC）
    W1->>PG: acquireFence(sessionId, worker-1) -> owner_fence = 1 (90s 租约)
    W1->>Redis: 动态选最闲沙盒节点 -> sandbox-1
    W1->>SBX: 原生 C 代理 dsh-sandbox-proxy (0.66 MB RSS) -> HTTP Upgrade 字节流
    SBX-->>W1: 白名单 --tmpfs / bwrap 隔离执行 stdout/stderr/exit
    W1->>PG: 单条原子 CTE 即时落盘 session_events (校验 fence = 1)

    Note over W1,W2: 当 worker-1 宕机或收到 SIGTERM Drain
    GW->>Redis: 检测失败 -> CAS 切换 route:userA -> worker-2
    W2->>PG: 原子接管会话 -> owner_fence 递增为 2（旧 worker-1 假死写入触发 SESSION_FENCE_STALE 被拒）
    Browser-->>W2: ClientRemote 自动重连 + RemoteJournalStream 无损补帧
```

---

## 三、关键工程指标与实测数据

以下数据均来自本仓库实机测量与自动化回归验证：

- **原生 C 沙盒代理内存降幅（`119.1×`）**：
  - Node.js 代理（`proxy-client.js`）：每条持久 Bash 会话在 Worker 内常驻 **79.12 MB RSS**（100 路约 7.9 GB）。
  - 原生 C 代理（`apps/sandbox-runner/native/dsh-sandbox-proxy.c` → 21,864 bytes ELF）：每条持久 Bash 仅占 **0.66 MB RSS**（100 路约 66 MB），支持 `poll()` 全双工流式透传、Base64 防注入 CWD（支持任意 UTF-8/中文目录）、关闭 `fd 0` 防忙等保护以及 `SIGINT`/`SIGTERM` 远程信号转发。
- **4 大云化 Seam 与零本地状态孤岛**：
  1. `ctx.sessionPersistence`（`apps/worker/src/seams/session-persistence-pg-plugin.ts`）：PostgreSQL 16 单条 CTE 每批即时落盘（剥离 `\u0000` NUL）、原子 `owner_fence`（同进程同步/并发双开拦截 + 同 `nodeId` 崩溃重启 0ms 自愈 + 死节点 CAS 抢占 + `renewLeases` 双检 `node_id & fence`）、PG 全文检索取代本地 SQLite。
  2. `ctx.storage`（`apps/worker/src/seams/storage-pg-plugin.ts`）：PostgreSQL `storage_kv` 表持久化 Workspace / 置顶 / 归档，取代本地 `workspace.json` 与 `storage-sqlite`。
  3. `ctx.attachments`（`apps/worker/src/seams/attachments-pg-plugin.ts`）：PostgreSQL 二进制附件存储（按 `tenantId` 强隔离），切机后历史图片零 `404`。
  4. `ctx.fs` + `ctx.sandbox`（`packages/server-plugin/src/strict-fs-plugin.ts` + `apps/worker/src/seams/remote-sandbox-plugin.ts`）：Strict-FS 祖先路径规范化 + `workspaceQuotaMb` 硬性磁盘配额 + 原生 C 代理远端沙盒执行。
- **纵深安全边界（经 3 轮独立干净上下文审计签发通过）**：
  - **Gateway 防线**：严格校验 `origin-form` 请求目标（拦截 `//host`、绝对 URI、反斜杠、控制字符），剥离外部 `x-dsh-*` 伪造头，生产态强制校验 `DSH_INTERNAL_SECRET` 与 `DSH_SERVER_KEY_ENCRYPTION_SECRET`（禁止回退开发默认值）。
  - **Unified Default-Deny RBAC**：`apps/worker/src/seams/tenant-bridge-plugin.ts` 在 `typertGateway.dispatchRpc`（HTTP RPC）与 `typertGateway.openWireStream`（WS `/api/remote.mux`）双通道统一拦截，彻底封禁普通用户访问 `pluginManager`、`dynamicCordisRunner`、`terminal-controller`、`danger-full-access` 与宿主机凭据。
  - **SSRF 防护**：`packages/server-plugin/src/ssrf-guard.ts` 完整实现 RFC 6890 IPv4 + 8×16-bit IPv6 解析，拦截环回、私网、云元数据（`169.254.169.254` / `metadata.google.internal`）与 DNS 重绑定，同时覆盖 `web_fetch` 与 `/keys` 自定义 `baseUrl` 连通性测试。
  - **租户 BYOK 与平台密钥隔离**：支持 **DeepSeek / Anthropic Claude / Google Gemini / OpenAI / 自定义 OpenAI 兼容接口**；全部密钥使用 **AES-256-GCM** 静态加密存储；支持平台密钥按模型白名单（`allowed_models`）向普通用户开放、用户自定义 Key 优先解析、真实 Token 核算与 `dailyRequestLimit` / `dailyTokenLimit` 实时门控。
  - **前端全开放定制与 OpenUI**：普通用户可在 `/studio` 自由配置个人主题/壁纸/品牌名，编写并由内置 `@dsh-server/plugin-compiler`（esbuild 浏览器白名单编译）实时加载个人前端 Cordis TSX 插件（左侧卡片、右侧 iframe 页签、首页横幅），并内置 OpenUI 生成式 UI 渲染能力与 `/?safe_mode=1` 安全急救模式。

---

## 四、仓库目录结构

```text
dsh-server/
├── docs/
│   ├── images/
│   │   ├── architecture-overview.png         # 5 层分布式架构全景图
│   │   └── worker-3branch-and-failover.png   # Worker 三路分流与 owner_fence 切机图
│   ├── ARCHITECTURE.md                       # v2 架构与安全契约详细设计文档
│   └── BENCHMARK_REPORT.md                   # 压测基线与调优参考
├── sql/migrations/
│   ├── 0001_init.sql                         # 用户、邀请码、配额、会话与事件核心表
│   ├── 0002_user_api_keys.sql                # AES-256-GCM BYOK & 平台密钥表
│   ├── 0003_user_frontend_plugins.sql        # 个人前端主题配置与编译后前端 Cordis 插件表
│   ├── 0004_provider_allowed_models.sql      # 平台密钥模型白名单
│   ├── 0005_server_metrics.sql               # 服务端多节点 7 天时序监控表
│   └── 0006_cluster_v2.sql                   # owner_fence / storage_kv / attachments / node_id / PG FTS
├── apps/                                     # 4 大可独立水平扩容服务进程
│   ├── gateway/                              # Layer 1: 无状态鉴权、防伪造与 Redis CAS 粘性路由网关
│   ├── worker/                               # Layer 2: 共享外壳 + Per-User Cordis UserHost + 4 大 Seam + 自助路由
│   │   └── src/seams/                        # session-persistence / storage / attachments / remote-sandbox / tenant-bridge
│   ├── sandbox-runner/                       # Layer 3: 独立白名单 bwrap 沙盒执行池 + 原生 C 代理 (native/dsh-sandbox-proxy.c)
│   └── control-plane/                        # 独立集群运维与监控控制台 (/ops)
├── packages/                                 # 共享基础库（单一事实源）
│   ├── cluster-core/                         # 内部 HMAC 鉴权、Redis 动态路由/PubSub 总线、多节点遥测与结构化日志
│   ├── storage-pg/                           # PostgreSQL 16 连接池、迁移、仓库、owner_fence、KV、附件、AES 密钥库、日库存统计
│   ├── sandbox/                              # Strict-Read 路径围栏与统一白名单 bwrap-runner.sh
│   ├── quota/                                # 全局 & 每用户并发池 + 支持 AbortSignal 的 SandboxExecutionQueue
│   ├── plugin-compiler/                      # 浏览器白名单 TSX/JSX -> DSH __ModuleLoader__ 编译器
│   └── server-plugin/                        # 共享 Default-Deny RBAC、BYOK 桥接、SSRF 防护、Strict-FS、UI Role Gate、自助页面
├── plugins/
│   ├── features/
│   │   ├── openui/                           # OpenUI 生成式 UI 双端特性插件
│   │   └── user-theme/                       # 声明式每用户主题、壁纸与品牌名客户端插件
│   └── user-templates/                       # 个人前端 Cordis 插件开箱模板 (left-sidebar-card / right-iframe-panel / custom-hero-banner)
├── deploy/
│   ├── Dockerfile                            # 单镜像多角色生产镜像（Node 24 + gcc 编译原生 C 代理 + bubblewrap）
│   ├── docker-compose.yml                    # 一键拉起 8 容器生产集群（PG + Redis + sandbox-1 + worker-1/2 + gateway + control-plane + Caddy）
│   └── Caddyfile                             # 边缘 TLS 分流（/ops/* -> control-plane, /* -> gateway）
└── tests/
    ├── dsh-server.test.ts                    # 24 项核心安全、PG、RBAC、bwrap、BYOK、Boot Composer 与 OpenUI 测试
    └── cluster-v2.test.ts                    # 5 组全链路分布式集群 E2E 与对抗回归测试（双 Gateway、双 Worker、真 WS、C 代理、切机）
```

---

## 五、快速启动与集群部署

### 方式一：Docker Compose 生产一键部署（推荐，8 容器完整集群）

```bash
# 1. 复制环境变量模板并填写真实密钥（生产态强制要求 >=16 字符随机密钥）
cp .env.example deploy/.env
# 务必设置：
#   POSTGRES_PASSWORD=<强密码>
#   DSH_SERVER_KEY_ENCRYPTION_SECRET=<32字节随机密钥，用于 AES-256-GCM 加密用户/平台 API Key>
#   DSH_INTERNAL_SECRET=<32字节独立随机密钥，用于 Gateway <-> Worker <-> Sandbox 内部 HMAC 签名>
#   DSH_DOMAIN=your-domain.example.com
#   DSH_SERVER_TRUSTED_HOSTS=your-domain.example.com,localhost,127.0.0.1

# 2. 单次构建共享镜像 dsh-server:v2 并启动完整 8 容器集群（本地无域名可去掉 --profile tls）
docker compose -p deploy -f deploy/docker-compose.yml --env-file deploy/.env build sandbox-1
docker compose -p deploy -f deploy/docker-compose.yml --profile tls --env-file deploy/.env up -d --remove-orphans
```

横向扩容方式（零改代码）：
- **扩 Worker 计算节点**：在 `deploy/docker-compose.yml` 复制一份 `worker-3`（改 `DSH_NODE_ID=worker-3`、`WORKER_PORT=3083`、`DSH_NODE_ENDPOINT_URL=http://worker-3:3083`）启动即可，Gateway 通过 Redis 心跳秒级发现并开始分配新用户。
- **扩 Sandbox 沙盒节点**：复制一份 `sandbox-2`（改 `DSH_NODE_ID=sandbox-2`、`DSH_NODE_ENDPOINT_URL=http://sandbox-2:4100`）启动即可，Worker 的原生 C 代理通过 Redis 动态按负载分流。

### 方式二：本地源码开发运行（需 Node `>=24.22.3`、`gcc`、`bubblewrap`、PostgreSQL 16、Redis 7）

```bash
# 1. 安装依赖、编译全部 12 个 workspace 包及原生 C 代理 dist/dsh-sandbox-proxy
pnpm install
pnpm run build

# 2. 准备环境变量与执行 PG 迁移
cp .env.example .env
pnpm run db:migrate

# 3. 分别启动四个服务角色（可在不同终端运行）
pnpm run start:sandbox        # Sandbox Runner (默认 127.0.0.1:4100)
pnpm run start:worker         # Worker Node (默认 127.0.0.1:3081)
pnpm run start:control-plane  # Independent Control Plane /ops (默认 127.0.0.1:3090)
pnpm run start:gateway        # Stateless Gateway (默认 127.0.0.1:3080)
```

启动后访问入口：
- **用户工作台**：`https://<你的域名>/`（首次访问自动引导 `/setup` 创建首个管理员；急救模式 `/?safe_mode=1`）
- **独立集群运维与监控台**：`https://<你的域名>/ops`（6 大面板：集群概览与 7 天多节点图表、节点管理与 Drain、连通性与路由表、沙盒池与强杀、日库存与存储容量、用户/配额/密钥管理）
- **个人模型密钥（BYOK）**：`https://<你的域名>/keys`
- **个人前端定制与 TSX 插件**：`https://<你的域名>/studio`
- **个人账号、改密与用量明细**：`https://<你的域名>/account`

---

## 六、验证与测试

```bash
# 全量编译（含原生 C 代理）+ 12 包严格 TypeScript 类型检查 + 29 项单元/安全/全链路集群 E2E 测试
pnpm run build && pnpm run typecheck && pnpm test
```

自动化测试覆盖（29/29 通过）：
- PostgreSQL 16 并发邀请码防超发、scrypt 登录、跨双 Gateway Redis Pub/Sub 秒级吊销与踢下线；
- Gateway `origin-form` 反 SSRF / 反 TCP 隧道、外部 `x-dsh-*` 反伪造、Chunked `413` 护栏、非幂等 `POST` 零重放；
- 真实 WebSocket `/api/remote.mux` `openWireStream` + HTTP `dispatchRpc` 双通道 Default-Deny RBAC；
- 真实 `Gateway → Worker → UserHost → 4 Seams → 原生 C 代理 → Redis 沙盒池 → allowlist bwrap` 全链路往返；
- `owner_fence` 完整状态机（同机同步/并发双开拦截、静态 `nodeId` 崩溃重启 0ms 自愈、旧 fence 写/续租淘汰、死节点 CAS 抢占）；
- Sandbox Runner 并发上限、排队断连防僵尸 `bwrap`、Base64 UTF-8 CWD 与 NUL 参数拦截。

### 零 LLM 消耗多用户多 Session 真实场景仿真（Terminal-Bench 2.0 全量 89 题 + 200 tok/s Mock LLM）

仓库提供按需启用的 [`deploy/docker-compose.bench.yml`](deploy/docker-compose.bench.yml) 覆盖层与官方 [`harbor-framework/terminal-bench-2`](https://github.com/harbor-framework/terminal-bench-2) **全量 89 道官方题目**同步及真实用户并发仿真套件（`benchmarks/sync-terminal-bench.ts`、`benchmarks/datasets/terminal-bench-2.json`、`benchmarks/mock-llm-server.ts`、`benchmarks/cluster-e2e-load.ts`），**生产默认完全不开启**：

```bash
# 0.（可选）从官方 GitHub 仓库直接同步最新全量 Terminal-Bench 2.0 题库（89 题，16 个分类）
pnpm run bench:sync-dataset

# 1. 按需挂载独立 mock-llm 容器（openai-compatible / tbench-replay-v1，单调时钟精确限速 200 tokens/s，流式输出 reasoning_content + content + tool_calls）
docker compose -p deploy -f deploy/docker-compose.yml -f deploy/docker-compose.bench.yml --profile tls --env-file deploy/.env up -d

# 2. 运行真实多用户多 Session 随机并发仿真（10 用户 × 每用户 3 并发 Session = 30 活跃 Session，错峰到达，从 89 题库随机不重复抽题）
docker run --rm --network deploy_default -v $(pwd)/benchmarks:/app/benchmarks:ro dsh-server:v2 \
  ./node_modules/.bin/tsx benchmarks/cluster-e2e-load.ts \
  --url=http://gateway:3080 --ops-url=http://control-plane:3090 --mock-url=http://mock-llm:4900/v1 \
  --admin-user=admin --admin-pass=<admin密码> --user-prefix=user --user-pass=<测试密码> \
  --users=10 --sessions-per-user=3 --tasks-per-session=2 --user-stagger-ms=4000 --session-stagger-ms=1500 --cleanup

# 3. 仿真完成后切回纯净生产 8 容器（自动关闭 mock-llm、恢复原用户配额与私网 SSRF 保护）
docker compose -p deploy -f deploy/docker-compose.yml --profile tls --env-file deploy/.env up -d --remove-orphans
```

更多架构细节与安全契约请参阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
