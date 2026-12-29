# `dsh-server`

> 基于 **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** 的企业级多用户 + 管理后台 + 隔离沙箱 Web 服务端。
> Multi-user & Admin Web Server based on DeepSeek Harness (`0.4.0-rc.2`) with shared Cordis runtime, PostgreSQL 16 persistence, AES-256-GCM BYOK key management, and per-user Linux `bwrap` code sandboxes.

## 核心特性 / Highlights

- **共享单 DSH 0.4.0 Cordis Runtime，零源码魔改**：直接组合官方 `@deepseek-ai/dsh@0.4.0-rc.2` 与服务端安全 Profile（`profiles/dsh-server/cordis.patch.yml`），100% 保留原生 DSH Web UI 体验，方便跟随上游平滑升级。
- **PostgreSQL 16 高并发多租户存储（替代本地 JSONL / SQLite）**：
  - 使用 MVCC 行级锁与单条原子 CTE 批量提交实现 DSH `ctx.sessionPersistence` PostgreSQL 插件（`@dsh-server/server-plugin/session-persistence-pg`），消除多用户并发流式落盘的全局写锁竞争。
  - 统一管理用户、角色（`admin`/`user`）、原子防并发超发邀请码（`SELECT ... FOR UPDATE`）、登录态、资源归属（`session`/`workspace`/`attachment`）、用量与审计日志。
- **每用户独立加密模型密钥管理（BYOK + 平台共享 Key）**：
  - 支持 **DeepSeek / Anthropic Claude / Google Gemini / OpenAI / 自定义 OpenAI 兼容接口**。
  - 每个用户在 `/keys` 独立配置自己的模型 Key，PostgreSQL 中全部使用 **AES-256-GCM** 静态加密，页面与日志只返回脱敏掩码（如 `sk-a****9999`），用户间与沙箱进程完全隔离。
  - 管理员可在 `/admin` 配置**平台共享密钥**，并按用户控制 `allowByok`（允许自带 Key）与 `allowPlatformKeys`（允许使用平台共享 Key）；运行时自动优先使用用户个人 Key、再回退到平台共享 Key。
- **Cordis 运行时严格锁死 + 跨用户资源隔离**：
  - 基于 DSH `0.4.0-rc.2` 完整 Typert RPC 目录做默认拒绝（Default-Deny）白名单，普通用户彻底禁止修改 Cordis 插件、插件市场、动态 Cordis 执行、全局 Credentials、全局 Settings、宿主机目录浏览与桌面控制。
  - 堵住原生 `session/attachment` 全局附件读取边界，严格按 `resource_ownership` 校验每个会话、工作区与附件归属。
- **每用户独立代码沙箱 +「沙箱内完全授权」**：
  - **Strict-Read + Strict-Write 文件系统围栏**（`@dsh-server/server-plugin/strict-fs`）：弥补原生 `dsh-fs-sandbox` 只限写不限读的缺口，规范化祖先路径防止符号链接穿越。
  - **Linux `bwrap` 每用户内核隔离 Runner**（`packages/sandbox/dist/bwrap-runner.js`）：挂载只读根文件系统，用 `--tmpfs` 遮蔽其他用户目录与 `DSH_HOME` 服务数据，`--clearenv` 清空宿主机敏感环境变量，附加 `--unshare-pid`、默认 `--unshare-net` 与 `prlimit`（CPU/进程数/单文件上限）。
  - **重定义权限预设**：彻底封禁宿主机 `danger-full-access`，开放三档：
    1. `read-only`（仅可查看）
    2. `workspace-write`（工作区内修改，需审批）
    3. **`workspace-auto`（沙箱内完全授权：`workspace-write` 硬锁沙箱 + `approval: never` 免审批全自动）**，并支持管理员按用户开关控制。
- **多用户 & 全局并发池（Session + 进程内 Subagent）**：
  - 禁用高内存外部子进程型 Subagent，保留轻量化进程内 Subagent，并补齐官方缺少的**全局跨用户并发上限**与单用户配额（最大活跃 Session、每树最大 Subagent、用户总活跃 Agent、每日请求/Token 限额、WebSocket 连接上限）。
- **内置管理后台（`/admin`）与用户浮层**：
  - 首次访问自动引导 `/setup` 创建管理员；内置 `/login`、`/register`（支持邀请码）、`/keys`（个人模型密钥）、`/admin`（实时监控 + 用户/配额 + 平台密钥 + 邀请码 + 全局并发策略 + 审计日志）。

---

## 仓库结构 / Repository Layout

```text
dsh-server/
├── docs/
│   ├── ARCHITECTURE.md            # 架构与安全设计文档
│   └── BENCHMARK_REPORT.md        # 4C/15GB 实测压测与调优报告
├── sql/migrations/
│   ├── 0001_init.sql              # 多租户核心表 & PG SessionPersistence 表
│   └── 0002_user_api_keys.sql     # AES-256-GCM BYOK & 平台模型密钥表
├── profiles/dsh-server/
│   └── cordis.patch.yml           # 加固后的 DSH 0.4.0-rc.2 服务端 Profile
├── packages/
│   ├── storage-pg/                # PostgreSQL 连接池、迁移、仓库、AES-256-GCM 密钥库、PG Session 日志引擎
│   ├── sandbox/                   # Strict-Read 路径围栏 & Linux bwrap 每用户隔离 Runner
│   ├── quota/                     # 全局 & 每用户并发池（Session + Subagent + WS + 日配额）
│   ├── server-plugin/             # DSH 0.4.0 Cordis Host 插件（Auth、RBAC、PG Persistence、Strict-FS、Admin/BYOK UI）
│   └── cli/                       # dsh-server 启动器（自动迁移 + 加载加固 Profile 启动 DSH 0.4.0）
├── tests/
│   ├── dsh-server.test.ts         # 单元与集成安全测试（PG、邀请码并发、RBAC、bwrap 逃逸、BYOK 加密）
│   └── e2e-live.ts                # 真实启动 DSH 0.4.0-rc.2 的全链路端到端测试
├── benchmarks/
│   └── load-test.ts               # 多用户高并发压测套件
└── deploy/
    ├── Dockerfile                 # Node 24 + bubblewrap 生产镜像
    ├── docker-compose.yml         # 一键拉起 dsh-server + 调优 PostgreSQL 16 + Caddy HTTPS
    └── Caddyfile                  # TLS & WebSocket 反代配置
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
- 工作台入口：`http://127.0.0.1:3080/`（首次访问自动跳转 `/setup` 创建首个管理员）
- 管理后台：`http://127.0.0.1:3080/admin`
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
