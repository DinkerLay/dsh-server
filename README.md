# `dsh-server` (v2 Distributed Cluster Architecture)

> 基于 **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** 的面向 C 端可扩展分布式多用户 Web 服务端 + 独立控制平面（Control Plane）。
> Horizontally scalable multi-user Web Server & standalone Control Plane built on DeepSeek Harness (`0.4.0-rc.2`): Stateless Sticky-Routing Gateway (`apps/gateway`), Shared-Pool Per-User Cordis Workers (`apps/worker` with zero-port `ScopedWebServer`), Independent Allowlist-`bwrap` Sandbox Pool (`apps/sandbox-runner`), DSH-Independent Control Plane (`apps/control-plane`), PostgreSQL 16 (`owner_fence`, `storage-pg`, `attachments-pg`, PG FTS, 7-day multi-node telemetry), and Redis 7.

## v2 分布式集群架构 / Distributed Services (`deploy/docker-compose.cluster.yml`)

- **`apps/gateway`** — 无状态接入与 Redis 动态粘性路由网关（`userId → Worker Node`、原子 CAS 故障自动切机、原始 TCP WebSocket 隧道、跨节点踢人/切机治理）。
- **`apps/worker`** — 可水平扩展共享池 Worker（`worker-1`, `worker-2`, ...）：进程级共享外壳（1 份静态资源/`dsh-client-modules`/Per-User `BootComposer`）+ 进程内 Per-User Cordis `UserHost` 池（零端口内存 `ScopedWebServer` + 构造期硬绑定 `tenantId` 的 4 大云化 Seam + 闲置回收 + `SIGTERM` 优雅 Drain）；Worker 容器本身零 `bwrap`/`SYS_ADMIN` 特权。
- **`apps/sandbox-runner`** — 独立沙盒执行节点池（`sandbox-1`, `sandbox-2`, ...）：默认拒绝白名单 `--tmpfs /` `bwrap` 隔离 + 全双工流式代理协议 + Redis 活跃沙盒注册 + 管理员一键 `SIGKILL` 强杀。
- **`apps/control-plane`** — 完全脱离 DSH 进程的独立集群运维与监控台（`/ops`）：集群节点与 Drain、多节点 7 天时序监控、日库存与数据增长、PG/Redis/节点连通性探针与粘性路由表、沙盒池状态与强杀、用户/配额/平台密钥/审计管理（即使全部 Worker 宕机仍可正常运维告警）。

## 核心特性 / Highlights

- **共享单 DSH 0.4.0 Cordis Runtime，零源码魔改**：直接组合官方 `@deepseek-ai/dsh@0.4.0-rc.2` 与服务端安全 Profile（`profiles/dsh-server/cordis.patch.yml`），100% 保留原生 DSH Web UI 体验，方便跟随上游平滑升级。
- **PostgreSQL 16 高并发多租户存储（替代本地 JSONL / SQLite）**：
  - 使用 MVCC 行级锁与单条原子 CTE 批量提交实现 DSH `ctx.sessionPersistence` PostgreSQL 插件（`@dsh-server/server-plugin/session-persistence-pg`），消除多用户并发流式落盘的全局写锁竞争。
  - 统一管理用户、角色（`admin`/`user`）、原子防并发超发邀请码（`SELECT ... FOR UPDATE`）、登录态、资源归属（`session`/`workspace`/`attachment`）、用量与审计日志。
- **每用户独立加密模型密钥管理（BYOK + 运行时注入 + 真实 Token 核算）**：
  - 支持 **DeepSeek / Anthropic Claude / Google Gemini / OpenAI / 自定义 OpenAI 兼容接口**。
  - 每个用户在 `/keys` 独立配置自己的模型 Key，PostgreSQL 中全部使用 **AES-256-GCM** 静态加密，页面与日志只返回脱敏掩码（如 `sk-a****9999`），用户间与沙箱进程完全隔离。
  - 通过 `ctx.credentials` + `llm/stream` 运行时桥接（`packages/server-plugin/src/llm-byok-bridge.ts`），并发 LLM 请求在独立 `AsyncLocalStorage` 上下文中自动解析「用户个人 Key -> 平台共享 Key」，保持 100% 原生实时流式输出，并在流结束时将真实 `prompt_tokens` / `completion_tokens` 落盘 PostgreSQL 且实时触发 `dailyTokenLimit` 配额门控。
- **Cordis 运行时严格锁死 + WebSocket 逐帧隔离 + 前端 UI Role Gate + SSRF 防护**：
  - 基于 DSH `0.4.0-rc.2` 完整 Typert RPC 目录做默认拒绝（Default-Deny）白名单，普通用户彻底禁止修改 Cordis 插件、插件市场、动态 Cordis 执行、全局 Credentials、全局 Settings、宿主机目录浏览与桌面控制。
  - **Dispatch 缝隙 WebSocket 逐帧隔离**（`stream-guard.ts`）：在 `typertGateway.openWireStream` / `deliverRemoteEvent` / `dispatchRpc` 逐帧过滤 `workspace.follow`、`sessionStatus.follow`、`session.searchStream`、`job.follow`、`terminal.watch` 与 `$events` 流，确保审批/提问弹窗只投递给会话归属者。
  - **Per-User Boot Composer + 前端全开放定制（`/studio`）**：
    - 在 `webServer.collectIndexInjections` 针对每个登录用户实时动态拼装独立的 `window.__DSH_BOOT__` 引导图，不改动共享宿主机状态；非管理员自动裁剪管理端插件（零 `403` 报错）。
    - **前端插槽完全开放、后端插件强隔离**：用户在 `/studio` 中可自由配置个人主题色、背景壁纸/渐变、自定义 CSS 变量、左上角品牌名（`sidebar.brand.name`）、OpenUI 与右侧 iframe 浏览器开关（支持 JSON 导入/导出）。
    - **个人前端 Cordis 插件编译与实时热载**：内置 `@dsh-server/plugin-compiler`（基于 `esbuild`，严格限制浏览器端白名单依赖并禁止导入 Node/宿主机模块），每个用户可基于 starter 模板一键安装或编写自己的 TSX/JSX 前端 Cordis 插件（如左侧边栏互动卡片 `sidebar.footer.action`、右侧边栏独立沙箱 iframe 工具页签 `sidebar.right.pane.tab`、首页欢迎横幅 `conversation.hero.frame`），私有插件归属各自账号（跨用户请求 `client.js` 返回 `403`），不同用户可同时拥有完全不同的前端界面，并支持 `/?safe_mode=1` 安全模式一键急救跳过。
  - **OpenUI 生成式 UI 双端特性插件（`plugins/features/openui`）**：
    - 基于官方 `@openuidev/react-lang` + `zod/v4`，Host 端注册 `render_openui` 工具与 OpenUI System Prompt 引导；Client 端挂载 `conversation.chat.markdown.fence`（拦截 ```` ```openui ````）与 `tool.call.toolview`（`key: 'render_openui'`），通过 13 种安全白名单组件（`Stack`/`Grid`/`Card`/`Metric`/`Table`/`BarChart`/`Badge`/`Alert`/`Progress`/`KeyValue`/`Text`/`LinkButton`/`Divider`）+ ErrorBoundary + 预览/源码切换渲染流式生成式 UI。
  - **右侧边栏沙箱 iframe 浏览器**：默认开启官方 `@deepseek-ai/dsh-client-ui-sidebar-browser`，每位用户可在 `/studio` 独立开关。
  - **双层 `web_fetch` SSRF 防护**（`ssrf-guard.ts`）：在 `tools/pre-execute` 与 `ctx.web.fetch` 同时拦截 `127.0.0.1`、`::1`、RFC1918 内网、云元数据 `169.254.169.254` / `metadata.google.internal` 与 DNS 重绑定内网解析。
- **每用户独立代码沙箱 + 磁盘配额 + 公平排队 +「沙箱内完全授权」**：
  - **Strict-Read + Strict-Write + `workspaceQuotaMb` 磁盘配额**（`@dsh-server/server-plugin/strict-fs`）：绑定 `AsyncLocalStorage` 用户上下文，规范化祖先路径防止符号链接穿越，并在文件写/改/补丁与上传路径硬性校验 `workspaceQuotaMb`。
  - **零常驻开销 Linux `bwrap` 每用户内核隔离 Runner**（`packages/sandbox/scripts/bwrap-runner.sh`）：POSIX `exec` 直接切换（100 路常驻 Bash 沙箱仅 28 MB RAM），支持可选 Linux cgroup v2 `systemd-run --user --scope` 硬内存/进程封顶 + `SandboxExecutionQueue` 公平并发排队信号量。
  - **重定义权限预设**：彻底封禁宿主机 `danger-full-access`，开放 `read-only`、`workspace-write` 与 **`workspace-auto`（沙箱内完全授权）**。
- **多用户 & 全局并发池 + 用户自助中心（`/account`）+ 管理员实时运维（`/admin`）**：
  - 全局跨用户并发上限 + 单用户配额（最大活跃 Session、每树最大 Subagent、用户总活跃 Agent、每日请求/Token 限额、WebSocket 连接上限）。
  - 内置 `/setup`、`/login`、`/register`（邀请码）、`/studio`（个人前端主题/功能开关/个人前端 Cordis 插件）、`/keys`（个人 BYOK 密钥）、`/account`（自助改密并踢掉其他设备、今日与 7 日真实 Token/请求明细、工作区磁盘使用条）、`/admin`（实时活跃会话与沙箱队列监控、强制终止会话、强制踢下线并立即断开 WebSocket、删除用户时可选归档 `archive` / 彻底清理 `purge` 工作区）。

---

## 仓库分层结构 / 5-Layer Repository Layout

```text
dsh-server/
├── docs/
│   ├── ARCHITECTURE.md               # 架构与安全设计文档
│   └── BENCHMARK_REPORT.md           # 4C/15GB 实测压测与调优报告
├── sql/migrations/
│   ├── 0001_init.sql                 # 多租户核心表 & PG SessionPersistence 表
│   ├── 0002_user_api_keys.sql        # AES-256-GCM BYOK & 平台模型密钥表
│   └── 0003_user_frontend_plugins.sql # 每用户前端配置 & 编译后前端 Cordis 插件表
├── profiles/dsh-server/
│   └── cordis.patch.yml              # 加固后的 DSH 0.4.0-rc.2 服务端 Profile（挂载服务端插件与 OpenUI）
├── packages/                         # Layer 1-2：服务端基础库 & 核心多租户引擎
│   ├── storage-pg/                   # PostgreSQL 连接池、迁移、仓库、BYOK 密钥库、前端配置/插件存储
│   ├── sandbox/                      # Strict-Read 路径围栏 & Linux bwrap 每用户隔离 Runner
│   ├── quota/                        # 全局 & 每用户并发池（Session + Subagent + WS + SandboxQueue）
│   ├── plugin-compiler/              # 浏览器白名单 TSX/JSX -> DSH __ModuleLoader__ 编译器与 Starter 模板
│   ├── server-plugin/                # 核心 Cordis Host 插件（Auth、RBAC、Boot Composer、Studio/Admin/BYOK UI）
│   └── cli/                          # dsh-server 启动器（自动迁移 + 加载加固 Profile 启动 DSH 0.4.0）
├── plugins/                          # Layer 3-4：可插拔特性插件与用户前端模板
│   ├── features/
│   │   ├── user-theme/               # 声明式每用户主题、壁纸、CSS 变量与品牌名客户端插件
│   │   └── openui/                   # OpenUI 生成式 UI 双端特性插件（Host Tool+Prompt / Client Renderer）
│   └── user-templates/               # 开箱即用的个人前端 Cordis 插件参考源码
│       ├── left-sidebar-card/        # sidebar.footer.action 左侧自定义互动卡片
│       ├── right-iframe-panel/       # sidebar.right.pane.tab 右侧自定义沙箱 iframe 页签
│       └── custom-hero-banner/       # conversation.hero.frame 首页欢迎横幅
├── tests/
│   ├── dsh-server.test.ts            # 21 项单元与集成安全测试（PG、RBAC、bwrap、BYOK、Boot Composer、OpenUI）
│   └── e2e-live.ts                   # 真实启动 DSH 0.4.0-rc.2 的多用户全链路端到端测试
├── benchmarks/
│   └── load-test.ts                  # 多用户高并发压测套件
└── deploy/
    ├── Dockerfile                    # Node 24 + bubblewrap 生产镜像
    ├── docker-compose.yml            # 一键拉起 dsh-server + 调优 PostgreSQL 16 + Caddy HTTPS
    └── Caddyfile                     # TLS & WebSocket 反代配置
```

---

## 快速启动 / Quick Start

### 方式一：本地 / Linux 服务器开发运行（需 Node `>=24.22.3`、`bubblewrap`、PostgreSQL 16）

```bash
# 1. 安装依赖与构建
pnpm install
pnpm run build

# 2. 启动 PostgreSQL 16（如使用 Docker）
docker run -d --name dsh-server-pg \
  -e POSTGRES_USER=dsh -e POSTGRES_PASSWORD=dsh_dev_password -e POSTGRES_DB=dsh_server \
  -p 127.0.0.1:5432:5432 postgres:16-alpine \
  postgres -c max_connections=250 -c shared_buffers=512MB -c effective_cache_size=2GB

# 3. 配置环境变量
cp .env.example .env

# 4. 启动 dsh-server（自动执行 PG 迁移并挂载 DSH 0.4.0-rc.2）
pnpm start
```

启动后打开浏览器访问：
- 工作台入口：`http://127.0.0.1:3080/`（首次访问自动跳转 `/setup` 创建首个管理员；急救安全模式：`/?safe_mode=1`）
- 个人工作台定制 & 前端插件：`http://127.0.0.1:3080/studio`
- 管理后台：`http://127.0.0.1:3080/admin`
- 个人账号与用量中心：`http://127.0.0.1:3080/account`
- 个人模型密钥（DeepSeek / Claude / Gemini / OpenAI）：`http://127.0.0.1:3080/keys`

### 方式二：Docker Compose 生产一键部署（含 Caddy HTTPS）

```bash
cp .env.example .env
# 编辑 .env 设置强密码、DSH_SERVER_KEY_ENCRYPTION_SECRET 与你的域名 DSH_SERVER_TRUSTED_HOSTS
# 编辑 deploy/Caddyfile 将 `:8443` 替换为你的域名
docker compose -f deploy/docker-compose.yml up -d --build
```

---

## 测试与压测 / Verification & Benchmarks

```bash
# 单元测试 + PG 16 集成 + 邀请码并发 + Cordis RBAC + bwrap 渗透测试 + BYOK 加密测试
pnpm test

# 真实启动 DSH 0.4.0-rc.2 的全链路端到端验证
pnpm run test:e2e

# 4C/15GB 多用户高并发压力测试
pnpm run bench
```

详细压测数据与调优结果见 [docs/BENCHMARK_REPORT.md](docs/BENCHMARK_REPORT.md)。
