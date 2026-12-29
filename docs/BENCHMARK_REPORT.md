# `dsh-server` 压力测试与性能调优报告

## 1. 测试环境（实测云端 VM 硬件配置）

| 项目 | 实测配置 |
|---|---|
| **CPU** | 4 vCPU (`Intel(R) Xeon(R) CPU @ 2.30GHz`) |
| **内存** | 15 GiB RAM (+ 8 GiB Swap) |
| **磁盘** | 98 GB Overlay SSD（可用 85 GB） |
| **运行时** | Node.js `v24.24.0` + `@deepseek-ai/dsh@0.4.0-rc.2` |
| **数据库** | PostgreSQL `16-alpine` (`max_connections=250`, `shared_buffers=512MB`, `effective_cache_size=2GB`, `wal_buffers=16MB`) |
| **沙箱内核** | Linux `bubblewrap 0.9.0` (`--unshare-pid`, `--unshare-net`, `--tmpfs`, `--clearenv`, `prlimit`) |

---

## 2. 性能优化措施（Before → After 对比）

基于首轮压测定位到的三个热点瓶颈，我们实施了针对性调优：

1. **PostgreSQL Session 持久化单语句 CTE 原子提交**：将 `flushSession()` 原先的 4 次数据库往返（`BEGIN` → `INSERT UNNEST` → `UPDATE session_meta` → `COMMIT`）合并为单条 `WITH ins AS (INSERT ...) UPDATE ...` 原子 CTE 语句，免除跨 await 持有池连接并保持完整 ACID 持久性。
2. **AES-256-GCM 主密钥内存缓存（BYOK Key Vault）**：缓存从主密钥经 `scryptSync` 派生的 32 字节 AES-256 密钥，消除每次加解密 ~20ms 的重复 CPU 开销（密钥解析提速 ~2000x）。
3. **每用户日用量 5 秒热缓存**：为 `/api/dsh-server/me` 与配额准入复用内存热缓存（写入时实时自增），避免高频轮询打穿 `usage_logs` 聚合查询。
4. **零驻留 `exec` 沙箱入口（`packages/sandbox/scripts/bwrap-runner.sh`）**：将 Linux 上 DSH 原生 `runnerCommand` 默认包装器从常驻 Node.js 子进程优化为直接 `exec bwrap` 替换进程镜像的 POSIX 入口，100 个同时存活的持久化用户 Bash 沙箱总内存增量从 **`1,250 MB` 降至 `28 MB`（节省 44.6 倍内存）**。

### 实测前后对比数据

| 压测维度 | 调优前 (Baseline) | 调优后 (Tuned) | 提升幅度 |
|---|---|---|---|
| **实时 DSH 0.4.0 HTTP 突发**（30 并发 × 20 = 600 req） | `503 req/s` · P95 `93.39ms` · P99 `271.86ms` | **`879 req/s`** · P95 **`55.79ms`** · P99 **`64.20ms`** | **吞吐 +74.8%，P99 延迟 -76.4%** |
| **PG 16 并发 Agent 流式落盘 — 20 活跃 Agent**（800 事件） | `4,240 ev/s` · P95 `187.79ms` · 0 错误 | **`4,791 ev/s`** · P95 **`165.34ms`** · 0 错误 | 吞吐 +13.0%，延迟 -12.0% |
| **PG 16 并发 Agent 流式落盘 — 50 活跃 Agent**（2,000 事件） | `4,867 ev/s` · P95 `403.75ms` · 0 错误 | **`6,881 ev/s`** · P95 **`282.51ms`** · 0 错误 | **吞吐 +41.4%，P95 延迟 -30.0%** |
| **PG 16 并发 Agent 流式落盘 — 100 活跃 Agent**（4,000 事件） | `5,668 ev/s` · P95 `695.70ms` · 0 错误 | **`7,083 ev/s`** · P95 **`556.82ms`** · 0 错误 | **吞吐 +25.0%，P95 延迟 -20.0%** |
| **Auth + RBAC 网关热路径**（50 并发 × 100 = 5,000 次校验） | `18,045 req/s` · P95 `0.02ms` | **`18,825 req/s`** · P95 **`0.01ms`** | 稳定 1.88w+ req/s |
| **并发 Linux `bwrap` 每用户沙箱 — 32 路并行** | `149.1 sandboxes/s` · P95 `200ms` · 0 失败 | **`156.0 sandboxes/s`** · P95 **`189ms`** · 0 失败 | 32 路同时执行 0 失败 |
| **10 用户 × 10 并发沙箱（100 路并行 Shell + 跨用户隔离验证）** | — | **总耗时 `677ms` · P95 `645ms` · 0 失败 · 0 越权泄露** | 100 路并行隔离全通过 |
| **10 用户 × 10 并发沙箱（100 路并行 Python3 计算）** | — | **总耗时 `1,313ms` · P95 `1,179ms` · 0 失败** | 4 核满载排程稳定完成 |
| **100 个同时存活持久化 Bash 沙箱内存增量** | `1,250 MB`（Node 包装器） | **`28 MB`（`exec bwrap-runner.sh`）** | **内存占用降低 44.6 倍** |

---

## 3. 测试方法说明与并发容量推导（4 vCPU / 15 GiB RAM）

### 测试怎么做的（边界透明说明）
- **控制面 / 数据库 / 沙箱微基准（`benchmarks/load-test.ts`）**：直接驱动真实 PostgreSQL 16 连接池、真实 RBAC/Auth 逻辑、真实 `bwrap` 内核隔离进程（不调用付费外部 LLM API）。
- **真实 DSH 0.4.0 端到端压测（`tests/e2e-live.ts`）**：完整拉起 `@deepseek-ai/dsh@0.4.0-rc.2` + `cordis.patch.yml`，对活体服务发起 30 并发 × 20 = 600 次真实 HTTP 请求与跨站代理/RBAC/沙箱/BYOK 校验。
- **尚未包含的外部变量**：真实外部 LLM API 的上游限流（RPM/TPM）与用户沙箱内主动运行的重型编译/训练任务（如 `cargo build`、大型 `webpack`、PyTorch 推理）需要按实际业务内存/CPU 另行折算。

### 并发估算逻辑（若每个用户同时跑 10 个 Session）
在这台 **4 vCPU / 15 GiB RAM** 机器上（常驻基线约 1.1 GiB：OS + PG 16 + DSH 进程，净可用内存约 **13.5 GiB**）：

| 场景类型 | 每并发 Session 估算开销 | 4C/15G 单机瓶颈 | 若每用户同时跑 10 个 Session，可同时支持用户数 |
|---|---|---|---|
| **A. 纯 LLM 对话 + 轻量文件/Shell 命令**（主要在等 LLM API 流式返回） | ~30–60 MB 状态/事件缓存 + ~0.3 MB 持久化 bash 沙箱，几乎不占 CPU | Node 单线程事件循环 + 内存 + PG 写流 | 约 **10–15 个并发用户**（100–150 活跃 Session；需调大 `DSH_GLOBAL_MAX_ACTIVE_AGENTS` 与单用户配额） |
| **B. 混合写代码 + 运行脚本/单测（常规开发节奏，约 20–30% Session 同时跑命令）** | 活跃计算命令占 100–300 MB RAM + 争抢 4 vCPU | **4 vCPU 算力**优先打满，内存其次 | 约 **4–6 个并发用户**（40–60 活跃 Session，峰值 15–20 个沙箱同时计算） |
| **C. 极端重度：所有 Session 同时运行 Python/Node/编译任务** | 每重型进程 150–500 MB + 100% 占满 1 vCPU | **4 vCPU 排队延迟**与 13.5 GiB 内存上限 | 约 **2–3 个并发用户**（20–30 个重度计算进程同时跑，再多会明显排队变慢） |

- **默认保守生产上限**（已在 `.env.example` 与 `deploy/docker-compose.yml` 中配置，可在 `/admin` 实时调整）：
  - `PG_POOL_MAX=40`（PostgreSQL `max_connections=250`）
  - `DSH_GLOBAL_MAX_ACTIVE_AGENTS=48`（默认保守甜点区；若主打轻量 LLM 对话且单用户要开 10 个会话，可在 `/admin` 放宽到 `100–150`）
  - `DSH_DEFAULT_MAX_ACTIVE_SESSIONS=2` / `DSH_DEFAULT_MAX_SUBAGENTS_PER_TREE=3` / `DSH_DEFAULT_MAX_TOTAL_AGENTS_PER_USER=4`
  - `DSH_GLOBAL_MAX_WS_CONNECTIONS=300`（生产容器必须配置 `ulimit -n 65535`，`deploy/docker-compose.yml` 已内置）

---

## 4. 安全渗透与功能验收清单

全部单元测试 + 真实 DSH `0.4.0-rc.2` 端到端测试均已通过（`pnpm test` & `pnpm run test:e2e`）：

- ✅ 首个管理员 `/setup` 初始化 + 账号密码 scrypt 哈希 + HttpOnly Cookie（HTTPS 自动启用 `SameSite=None; Secure; Partitioned` 兼容跨站预览 iframe，并在极端禁 Cookie 场景自动回退）
- ✅ 邀请码并发防超发（10 并发争抢 `maxUses=1` 邀请码，严格 1 成功 9 拒绝）
- ✅ 禁用用户/改密后会话即时吊销（401）
- ✅ 普通用户访问 `/admin`、`/api/dsh-server/admin/*` 返回 403
- ✅ 普通用户调用 `pluginManager.*`、`credentials.*`、`settings.mutate` 等全部 Cordis 敏感接口拦截返回标准 `server-response` `forbidden`
- ✅ 普通用户切换 `danger-full-access` / `auto` 或执行 `/permission danger-full-access` 被硬拒绝；`workspace-auto`（沙箱内完全授权）按用户配额受控放行
- ✅ Real Linux `bwrap`（及 `exec bwrap-runner.sh`）沙箱内：10 用户 × 10 并发（100 路）同时运行 0 失败 0 泄露；跨用户读取、读取 `DSH_HOME`、读取宿主机 `DEEPSEEK_API_KEY` 环境变量、跨用户 `--bind`、符号链接逃逸、只读模式写入全部拦截成功
- ✅ 每用户 BYOK（DeepSeek / Claude / Gemini / OpenAI）AES-256-GCM 静态加密、跨用户修改/删除拒绝、运行时「个人 Key 优先 → 平台共享 Key 回退」验证通过
