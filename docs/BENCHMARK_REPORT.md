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

### 实测前后对比数据

| 压测维度 | 调优前 (Baseline) | 调优后 (Tuned) | 提升幅度 |
|---|---|---|---|
| **实时 DSH 0.4.0 HTTP 突发**（30 并发 × 20 = 600 req） | `503 req/s` · P95 `93.39ms` · P99 `271.86ms` | **`879 req/s`** · P95 **`55.79ms`** · P99 **`64.20ms`** | **吞吐 +74.8%，P99 延迟 -76.4%** |
| **PG 16 并发 Agent 流式落盘 — 20 活跃 Agent**（800 事件） | `4,240 ev/s` · P95 `187.79ms` · 0 错误 | **`4,791 ev/s`** · P95 **`165.34ms`** · 0 错误 | 吞吐 +13.0%，延迟 -12.0% |
| **PG 16 并发 Agent 流式落盘 — 50 活跃 Agent**（2,000 事件） | `4,867 ev/s` · P95 `403.75ms` · 0 错误 | **`6,881 ev/s`** · P95 **`282.51ms`** · 0 错误 | **吞吐 +41.4%，P95 延迟 -30.0%** |
| **PG 16 并发 Agent 流式落盘 — 100 活跃 Agent**（4,000 事件） | `5,668 ev/s` · P95 `695.70ms` · 0 错误 | **`7,083 ev/s`** · P95 **`556.82ms`** · 0 错误 | **吞吐 +25.0%，P95 延迟 -20.0%** |
| **Auth + RBAC 网关热路径**（50 并发 × 100 = 5,000 次校验） | `18,045 req/s` · P95 `0.02ms` | **`18,825 req/s`** · P95 **`0.01ms`** | 稳定 1.88w+ req/s |
| **并发 Linux `bwrap` 每用户沙箱 — 16 路并行** | `132.2 sandboxes/s` · P95 `106ms` · 0 失败 | **`154.8 sandboxes/s`** · P95 **`92ms`** · 0 失败 | 0 失败、亚百毫秒级 |
| **并发 Linux `bwrap` 每用户沙箱 — 32 路并行** | `149.1 sandboxes/s` · P95 `200ms` · 0 失败 | **`156.0 sandboxes/s`** · P95 **`189ms`** · 0 失败 | 32 路同时执行 0 失败 |

---

## 3. 内存与并发容量结论（4 vCPU / 15 GiB RAM）

- **真实 DSH `0.4.0-rc.2` 完整服务端常驻内存**：启动完成后空闲 RSS **~334 MB**（V8 Heap **~122 MB**）。
- **100 活跃 Agent 并发压测峰值内存**：PG 持久化测试进程 RSS 仅 **154.9 MB**（Heap **17.2 MB**）。
- **4C / 15GB 单节点推荐生产上限参数**（已在 `.env.example` 与 `deploy/docker-compose.yml` 中配置）：
  - `PG_POOL_MAX=40`（PostgreSQL `max_connections=250`）
  - `DSH_GLOBAL_MAX_ACTIVE_AGENTS=48`（安全甜点区 48–64 个同时活跃运行的根 Session + 进程内 Subagent；可支持 100 峰值突发 0 错误）
  - `DSH_DEFAULT_MAX_ACTIVE_SESSIONS=2` / `DSH_DEFAULT_MAX_SUBAGENTS_PER_TREE=3` / `DSH_DEFAULT_MAX_TOTAL_AGENTS_PER_USER=4`
  - `DSH_GLOBAL_MAX_WS_CONNECTIONS=300`（生产容器必须配置 `ulimit -n 65535`，避免默认 1024 FD 瓶颈；`deploy/docker-compose.yml` 已内置）
  - 并发代码沙箱执行：建议单节点同时运行重度编译/Python 计算的 `bwrap` 沙箱不超过 16–32 个（本机实测 32 路并行仅 205ms 总耗时、0 失败）。

---

## 4. 安全渗透与功能验收清单

全部 10 项单元测试 + 12 项真实 DSH `0.4.0-rc.2` 端到端测试均已通过（`pnpm test` & `pnpm run test:e2e`）：

- ✅ 首个管理员 `/setup` 初始化 + 账号密码 scrypt 哈希 + HttpOnly Cookie
- ✅ 邀请码并发防超发（10 并发争抢 `maxUses=1` 邀请码，严格 1 成功 9 拒绝）
- ✅ 禁用用户/改密后会话即时吊销（401）
- ✅ 普通用户访问 `/admin`、`/api/dsh-server/admin/*` 返回 403
- ✅ 普通用户调用 `pluginManager.*`、`credentials.*`、`settings.mutate` 等全部 Cordis 敏感接口拦截返回 `forbidden`
- ✅ 普通用户切换 `danger-full-access` / `auto` 或执行 `/permission danger-full-access` 被硬拒绝；`workspace-auto`（沙箱内完全授权）按用户配额受控放行
- ✅ Real Linux `bwrap` 沙箱内：允许在本人工作区读写执行代码；跨用户读取、读取 `DSH_HOME`、读取宿主机 `DEEPSEEK_API_KEY` 环境变量、符号链接逃逸、只读模式写入全部拦截成功
- ✅ 每用户 BYOK（DeepSeek / Claude / Gemini / OpenAI）AES-256-GCM 静态加密、跨用户修改/删除拒绝、运行时「个人 Key 优先 → 平台共享 Key 回退」验证通过
