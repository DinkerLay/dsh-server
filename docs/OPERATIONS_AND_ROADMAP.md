# DSH Server v2 运维脚本手册、压测基线与下阶段路线图

> 最后更新：2026-12-30  
> 生产集群：GCP 洛杉矶 `dsh-server-vm`（`us-west2-b`，已升级至 `e2-custom-8-16384` — **8 vCPU AMD EPYC 7B12 / 16 GB RAM**，静态公网 IP `34.94.211.6`，公网入口 `https://dsh.dongdesign.uk`，运维控制面 `https://dsh.dongdesign.uk/ops`）

---

## 一、生产集群拓扑与部署规则

当前生产环境由 8 个容器组成（定义于 [`deploy/docker-compose.yml`](../deploy/docker-compose.yml)）：

| 容器 | 角色 | 职责与特权边界 |
| :--- | :--- | :--- |
| `postgres` | PostgreSQL 16 | 唯一持久化真相：`users`、`provider_keys`、`session_meta`（含 `owner_fence`）、`session_events`（含 FTS）、`storage_kv`、`attachments`、`usage_logs`、`server_metrics_samples` |
| `redis` | Redis 7 | 节点注册与 5s 心跳（`dsh:nodes:*`）、用户粘性路由、跨网关 Token 吊销 Pub/Sub、沙盒池发现 |
| `sandbox-1` | Sandbox Runner | 唯一拥有 `bwrap` 命名空间特权的容器；白名单只读挂载 + `--cap-drop ALL` + 默认断网；通过原生 C 代理与 Worker 通信 |
| `worker-1` / `worker-2` | Shared-Pool Worker | 零 `bwrap` 特权；每个活跃用户一个独立进程内 Cordis `UserHost` + 4 个 PG/远端沙盒 Seam；单机默认 2 个，可动态扩至 N 个 |
| `gateway` | 无状态 L1 网关 | Cookie 鉴权、防 `x-dsh-*` 伪造头、HTTP 流式代理、原生 TCP WebSocket 隧道、故障自动切换 |
| `control-plane` | 独立运维控制面 | 完全不依赖 DSH 运行时；提供 `/ops` 集群大盘、用户/配额/密钥管理、沙盒实时终止、节点排水 |
| `caddy` | TLS 边缘反代 | 路由 `/ops*` & `/api/ops/*` → `control-plane:3090`，其余流量 → `gateway:3080`；透传 `CF-Connecting-IP` |

### 生产部署铁律（防误操作）
1. **绝不覆盖生产 `.env` 和定制 `deploy/Caddyfile`**：在 VM 上执行 `git reset --hard` 前必须备份 `deploy/Caddyfile` 并在 reset 后立即还原。
2. **绝不对生产库执行 `benchmarks/load-test.ts`**：该底层组件脚本会 `TRUNCATE` 目标数据库，仅限在独立的临时库（如 `dsh_bench`）运行。
3. **压测 Overlay 用完必须拆除**：生产常态严禁开启 `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS=true` 或残留 `mock-llm` 容器。

### 标准生产发布命令（在 LA VM `/opt/dsh-server` 执行）
```bash
cd /opt/dsh-server
sudo cp deploy/Caddyfile deploy/Caddyfile.live.bak
sudo git fetch origin main && sudo git reset --hard origin/main
sudo cp deploy/Caddyfile.live.bak deploy/Caddyfile
sudo docker compose -f deploy/docker-compose.yml --env-file .env build sandbox-1
sudo docker compose -f deploy/docker-compose.yml --env-file .env --profile tls up -d --remove-orphans
```

---

## 二、已有脚本与测试工具清单

### 1. 数据集与仿真压测套件（`benchmarks/` + `deploy/docker-compose.bench.yml`）

| 文件 / npm script | 用途 | 关键参数与说明 |
| :--- | :--- | :--- |
| [`benchmarks/sync-terminal-bench.ts`](../benchmarks/sync-terminal-bench.ts)<br>`pnpm run bench:sync-dataset` | 从官方仓库 `harbor-framework/terminal-bench-2` 同步全部 **89 道**官方任务到 [`benchmarks/datasets/terminal-bench-2.json`](../benchmarks/datasets/terminal-bench-2.json) | 含真实 `instruction.md`、`task.toml` 难度/分类、`solution/solve.sh`、`tests/` 列表与每题直链；非截断脚本均经 `bash -n` 校验 |
| [`benchmarks/tbench-trajectories.ts`](../benchmarks/tbench-trajectories.ts) | 定义全部 89 道题的多步推理 + 工具调用轨迹 | 分为 **10 道 `live-exec`**（在用户 `bwrap` 沙盒中真实构建仓库/代码缺陷并执行 `git`/`python3`/`grep` 测试断言）与 **79 道 `script-verify`**（在沙盒写入官方题面与 `solve.sh`，执行 `grep` + `bash -n` + SHA-256 `manifest.json` 校验） |
| [`benchmarks/mock-llm-server.ts`](../benchmarks/mock-llm-server.ts)<br>`pnpm run bench:mock-llm` | 仿真推理大模型 OpenAI-Compatible SSE 服务端（默认 `200 tok/s`） | 单调时钟精准控速（`MOCK_LLM_TOK_PER_SEC=200`、`MOCK_LLM_TTFT_MS=320`）；流式输出 `delta.reasoning_content` + `delta.content` + 分片 `delta.tool_calls` + 精确 `usage`；检查沙盒真实返回的 `role: "tool"` 输出后才给出 `VERIFIED_PASS` / `VERIFIED_FAIL`；支持 Web UI 人工自由对话 |
| [`deploy/docker-compose.bench.yml`](../deploy/docker-compose.bench.yml) | Opt-in 压测 Overlay | 在私网拉起 `mock-llm:4900` 并将 `worker-1/2` 的 `DSH_MOCK_LLM_URL` 指向它；压测结束切回仅 `deploy/docker-compose.yml` + `--remove-orphans` 即可零残留恢复生产 |
| [`benchmarks/cluster-e2e-load.ts`](../benchmarks/cluster-e2e-load.ts)<br>`pnpm run bench:cluster` | 真实多用户 × 多会话随机抽题端到端模拟器（**非破坏性**） | 每用户登录一次复用 Cookie；每用户并发开 K 个会话（如 `10×3=30`）；错峰到达 + 思考间隔；随机洗牌 89 题；走真实 WebSocket `/api/remote.mux` 流式对话与 `bwrap` 沙盒；采集 `/api/ops/*` 指标；退出自动恢复测试用户配额并删除临时 mock key |
| [`benchmarks/load-test.ts`](../benchmarks/load-test.ts)<br>`pnpm run bench` | 底层 PG / Auth / `bwrap` 单组件极限压测 | **危险：会清空目标库！** 仅用于独立测试库 `dsh_bench` |

### 2. 质量回归与数据库脚本

| 命令 / 文件 | 用途 |
| :--- | :--- |
| `pnpm run build && pnpm run typecheck && pnpm test` | 全仓 12 个 workspace 编译、原生 C 沙盒代理编译、全量 TypeScript 校验与 29 项单元/E2E 集成测试（含双网关吊销、RBAC、配额、live `session/event` PG 落盘、C 代理 + Redis 沙盒池、Worker 故障切换） |
| `pnpm run test:e2e` | 仅跑 [`tests/cluster-v2.test.ts`](../tests/cluster-v2.test.ts) 全链路集群集成测试 |
| `pnpm run db:migrate` | 执行 [`packages/storage-pg/src/migrate-cli.ts`](../packages/storage-pg/src/migrate-cli.ts) 幂等同步 PG Schema |

### 3. 常用压测与恢复一键命令（在 LA VM 执行）

**开启 Mock LLM Overlay：**
```bash
cd /opt/dsh-server
sudo docker compose -p deploy -f deploy/docker-compose.yml -f deploy/docker-compose.bench.yml \
  --env-file .env --profile tls up -d
```

**运行 10 用户 × 3 并发会话 × 每会话 2 题（60 次真实会话，200 tok/s，随机抽 89 题）：**
```bash
sudo docker exec -i deploy-worker-1-1 ./node_modules/.bin/tsx /app/benchmarks/cluster-e2e-load.ts \
  --url=http://gateway:3080 --ops-url=http://control-plane:3090 --mock-url=http://mock-llm:4900/v1 \
  --admin-user=admin --admin-pass=ding1032 --user-prefix=user --user-pass=ding1032 \
  --users=10 --sessions-per-user=3 --tasks-per-session=2 \
  --user-stagger-ms=4000 --session-stagger-ms=1500 --think-ms=1800 \
  --seed=20261230 --cleanup
```

**压测结束立即恢复干净生产（移除 `mock-llm` 并关闭私有端点开关）：**
```bash
cd /opt/dsh-server
sudo docker compose -p deploy -f deploy/docker-compose.yml \
  --env-file .env --profile tls up -d --remove-orphans
```

---

## 三、2C8G 阶段压测基线汇总（升级前对照组）

所有数据均实测于升级前的 LA `e2-standard-2`（2 vCPU / 8 GB RAM）：

| 测试场景 | 版本 | 结果 | 耗时 | 峰值 CPU | 峰值 RAM | EL p99 | 关键延迟（p50 / p95） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 阶梯压测 `C5`（5 并发） | `f147c52` | 5/5 (100%) | 13.35s | 78.3% | 22.4% | 108.4 ms | E2E `13.08s / 13.35s` |
| 阶梯压测 `C10`（10 并发） | `f147c52` | 10/10 (100%) | 17.11s | 92.1% | 26.3% | 106.7 ms | E2E `14.66s / 17.10s` |
| 阶梯压测 `C15`（15 并发） | `f147c52` | 15/15 (100%) | 18.90s | 97.4% | 28.2% | 166.7 ms | E2E `16.40s / 18.89s` |
| 阶梯压测 `C20`（20 并发） | `f147c52` | 20/20 (100%) | 21.05s | 99.1% | 29.9% | 1,137.7 ms | E2E `17.34s / 21.04s` |
| 节点切换后 `C4`（仅 `worker-2`） | `f147c52` | 4/4 (100%) | 6.92s | 36.2% | — | 31.9 ms | 100% 流量切至 `worker-2` |
| 公网 Cloudflare `C3` | `f147c52` | 3/3 (100%) | 6.99s | — | — | 27.9 ms | Login p95 `268ms` / TTFT p95 `409ms` / 0 WAF 拦截 |
| **仿真 `10×3×2`（60 会话，200 tok/s）** | `3cb0b16` | **60/60 (100%)** | **70.32s** | **100%** | **31.8%** | **1,239.4 ms** | Login `1.45s/3.50s` · Create `0.72s/4.19s` · TTFT `3.61s/9.18s` · E2E `28.0s/41.3s` |

### 2C8G 阶段已暴露并修复的关键根因
1. **`config-editor` 覆写全局配置引发多租户崩坏**（`f147c52` 已修）：禁用 `config-editor`/`settings`/`settings-controller`。
2. **2 vCPU 冷启动雪崩导致 `503 workspaceController is unavailable`**（`3cb0b16` 已修）：新增 CPU 自适应冷启动信号量、未就绪 `UserHost` 立即销毁不缓存、PG 连接超时提至 15s、Redis 6s 突发负载平滑分配。
3. **PG `session_events` 仅落盘 `session/end-seed` 未落盘实时对话事件**（`ee31cbd` 已修）：补齐 DSH 0.4.0 `ctx.on('session/event' | 'session/flush' | 'session/disposed')` 实时批量落盘路由（200ms 合并批量写 PG），并修复 `ev.time` 时间戳与 `ev.data` FTS 提取。

---

## 四、接下来要做的事情清单（Roadmap）

### P0 — 8C16G 复测与持久化验证（下一步立即执行）
- [ ] **P0-1：8C16G 对照压测（`10×3×2` 60 会话）+ PG 全量事件落盘实盘核验**
  - 与 2C8G 对比 CPU、EL p99、TTFT p95、总耗时；
  - 实查 PG `session_events` 确认每条会话的 `prompt`/`reasoning`/`tool_call`/`tool_result`/`assistant` 事件均完整落盘、`event_count > 0`、且刷新页面/切 Worker 后历史记录 100% 可回放与检索。
- [ ] **P0-2：8C16G 高并发拐点探测（`10×3` → `20×3` → `30×3` / 90 并发会话）**
  - 测出 8C16G 单机在 2 Worker vs 4 Worker、1 Sandbox vs 2 Sandbox 下的安全舒适水位与硬上限，反推生产推荐 `.env` 参数。
- [ ] **P0-3：压测辅助模型隔离（零外网消耗）**
  - 在 Bench Overlay 下把 DSH 后台自动起标题（`auxiliary-model` / `session-title`）也路由到 Mock LLM 或禁用真实外网 fallback，消除之前 60 次会话顺带打到 `deepseek-official/deepseek-flash`（464 output tokens）的额外消耗。

### P1 — 防打挂过载保护与优雅排水
- [ ] **P1-1：Worker / Gateway 过载准入保护（Load Shedding）**
  - 当 Worker 连续采样 `eventLoopLagP99 > 阈值` 或主机 CPU > 85% 时，对**新建 UserHost 冷启动/新会话请求**返回明确 `503 Retry-After`（带可读排队提示），保护已在线用户的流式对话不被新流量拖垮。
- [ ] **P1-2：改进 `drainAll` 优雅排水**
  - 之前测出 `drainAll` 立刻驱逐 `activeTurns === 0` 但已有活跃 WS 连接的用户会导致刚打开页面准备发消息的连接断开；改为两阶段排水（先标记 `draining` 拒绝新分配、给活跃 WS 宽限窗口，再优雅迁移）。
- [ ] **P1-3：Sandbox Runner 资源与隔离加固**
  - 为每个 `bwrap` 子进程增加 cgroup v2 / `ulimit` 内存与 CPU 限制及僵尸进程定期巡检，防止单个异常脚本拖垮同机沙盒池。

### P2 — Worker & Sandbox 动态扩缩容（Autoscaling）
- [ ] **P2-1：消除 compose 静态容器名绑定，支持 `--scale worker=N --scale sandbox=M`**
  - 目前代码层已通过 Redis `dsh:nodes:*`（5s 心跳 / 15s TTL）和 `os.hostname()` 支持任意新 Worker / Sandbox 启动即自动注册接流、下线即自动摘除；
  - 将 `deploy/docker-compose.yml` 补充可横向 `--scale` 的无编号模板（或 `docker-compose.scale.yml`），让运维/控制面一键拉起 `worker-3..N`、`sandbox-2..M`。
- [ ] **P2-2：基于实时指标的自动扩缩容控制器（Autoscaler）**
  - 定义清晰的扩缩容触发阈值与冷却窗口：
    - **扩容 Worker**：集群 Worker 平均 CPU > 70% 或 `elP99 > 200ms` 或单 Worker 活跃用户 > 阈值，持续 60s → 自动拉起新 Worker；
    - **扩容 Sandbox**：Sandbox 队列 `queued > 0` 或运行槽位占用 > 75%，持续 30s → 自动拉起新 Sandbox；
    - **安全缩容**：低负载持续 10 分钟 → 先调用 `/internal/drain` 排空流量，待活跃会话归零后再销毁容器（绝不硬杀在线对话）。
  - 在 `/ops` 运维面板增加扩缩容事件记录与手动一键扩/缩容按钮。
- [ ] **P2-3：暴露标准 Prometheus `/metrics` 端点（为多机集群 / K8s HPA / GCP MIG 铺路）**
  - 让多台机器场景可以直接对接 K8s HPA / KEDA 或 GCP Managed Instance Group，实现跨主机弹性伸缩。

### P3 — 压测真实度与长稳验证（Soak Test）
- [ ] **P3-1：扩充 `live-exec` 真执行题库（10 道 → 25+ 道）**
  - 将 Terminal-Bench 2.0 中无需重型专用镜像（纯 Python/Bash/Git/SQL/文本处理类）的任务升级为真执行 + 真 pytest/断言校验。
- [ ] **P3-2：1–2 小时中载浸泡测试（Soak Test）**
  - 按 8C16G 测出安全水位的 50–60% 持续跑 1–2 小时，监控 Node RSS 是否趋平、PG 连接数、Redis 内存、孤儿 `bwrap` 进程与磁盘增长。
