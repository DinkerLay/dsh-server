# `dsh-server` 压力测试与双向弹性容量报告（8C16G 分布式集群版）

> **最新实机压测日期**：2026-12-30（GCP 洛杉矶 `e2-custom-8-16384` · 8 vCPU / 16 GiB RAM · 9 容器 HA + 2~5 弹性 Worker + 双活 `bwrap` Sandbox 池）  
> **详细逐轮实测原始归档**：[`tasks/20261230-elastic-autoscaling/history/evidence/benchmark-report-8c16g.md`](../tasks/20261230-elastic-autoscaling/history/evidence/benchmark-report-8c16g.md)

---

## 1. 线上 8C16G 分布式集群压测环境

| 项目 | 实测配置 |
| :--- | :--- |
| **宿主规格** | GCP `e2-custom-8-16384`（**8 vCPU / 16 GiB RAM**，`us-west2-b` 洛杉矶，公网 `https://dsh.dongdesign.uk`） |
| **核心拓扑（9 容器 HA）** | `postgres` (PG 16, `max_connections=250`) · `redis` (Redis 7) · `sandbox-1` · `sandbox-2` · `worker-1` · `worker-2` · `gateway` · `control-plane` · `caddy` |
| **动态弹性范围** | Worker 池 **`2 ~ 5` 台**（Docker Socket 自动扩缩 `worker-3..5`）；Sandbox 池每节点动态 **`3 ~ 12` 槽**（双节点合计 **`6 ~ 24`** 路并发 `bwrap`） |
| **CPU / 内存分配模型** | 底座服务 `cpu_shares: 2048` 优先保活；Worker（`mem_limit: 2g`, `cpu_shares: 1024`）与 Sandbox（`mem_limit: 6g`, `cpu_shares: 1024`）共享宿主机 8 核并由 Control Plane 每 5 秒双向动态调度 |
| **测试负载** | 统一 8 大官方基准集（**2,770 题索引 / 960 题 `verified-native`**，含 Alibaba Terminal-Bench Pro、Harbor TB-3.0/2.0、HumanEval+、MBPP+、Aider Polyglot、BigCodeBench）+ 严格 **200 tok/s** 流式推理/工具调用 + 真实 `bwrap` 白名单沙箱单测验收 |

---

## 2. 并发阶梯实测结果（`e8cc8ec`，30 → 60 → 100 → 200 → 500 并发 Session）

| 并发阶梯 | 负载规模 | 实测通过率 | 峰值并发 Session / WS | 每流 / 聚合吐字 | TTFT p50 / p95 | 峰值 CPU / RAM | Worker 峰值 RSS | EL p99 | Sandbox 运行 / 排队 | 弹性伸缩与过载保护 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **30 并发** | 10u × 3s = 30 | **30/30 (100.0%)** | 30 / 30 | 200.2 / **9,913 tok/s** | 1.07s / 1.32s | 71.3% / **19.9%** | 436 MB | 436 ms | Run 9 / Q 1 | `w1:15, w2:15` · 触发扩 `worker-3` · 0 503 |
| **60 并发** | 20u × 3s = 60 | **60/60 (100.0%)** | 60 / 60 | 200.2 / **22,444 tok/s** | 1.14s / 2.34s | 99.8% / **24.2%** | 483 MB | **98 ms** | Run 12 / Q 3 | `w1:21, w2:21, w3:18` · 扩 `worker-4` · 0 503 |
| **100 并发** | 25u × 4s = 100 | **100/100 (100.0%)** | 100 / 100 | 200.2 / **25,459 tok/s** | 2.14s / 3.87s | 98.7% / **30.3%** | 517 MB | 573 ms | Run 6 / Q 22 | `w1:28, w2:32, w3:24, w4:16` · 扩 `worker-5` · 0 503 |
| **200 并发** | 40u × 5s = 200 | **200/200 (100.0%)** | 200 / 199 | 200.1 / **29,421 tok/s** *(1.41M tok)* | 4.23s / 7.86s | 100.0% / **35.7%** | 576 MB | 1,317 ms | Run 7 / Q 48 | `w1:55, w2:45, w3:30, w4:25, w5:45` (5 台) · 0 503 |
| **500 并发** | 50u × 10s = 500 | **313/500 (准入 313/314 = 99.7%)** *(186 次 Gateway `503` 主动卸压)* | **371 / 308** | 200.1 / **26,038 tok/s** *(2.01M tok)* | 8.58s / 18.88s | 100.0% / **39.0%** | **674 MB** *(5 节点 511–674M)* | 872 ms | Run 6 / **Q 59** | 5 台全员负载 · **503=`186`** · **0 WS 断连 / 0 OOM**；压测结束 **65s 内 5→2 全自动缩容回 0**（0 PG 幽灵行） |

---

## 3. 双向弹性沙盒突发实证（Scenario C）

24 路重型 Python/NumPy `bwrap` 作业并发压入 `sandbox-1` + `sandbox-2`（Worker 空闲 `EL p99 ≈ 20ms`）：
- **24/24 全通过**；
- 双节点并发槽位自动按 **`6 → 8 → 10 → 12`**（合计 **12 → 24**）扩容消化队列，空闲后自动 **`12 → 10 → 8 → 6`** 回落；
- 即使 `t=+5s` CPU 冲至 **99.5%**，因 Worker 事件循环健康，**全程 0 次误扩 Worker（INV-3）**。

---

## 4. 关键架构收益与单机/集群建议

- **原生 C 沙盒代理（`dsh-sandbox-proxy`, ~0.66 MB RSS）** 替代 Node.js 子进程包装器，50 个并发 Cordis 实例 + 500 并发会话总内存仅占 **39.0%（~6.2 GB / 16 GB）**，单 Worker 峰值仅 674 MB。
- **PostgreSQL 16 实时落盘 + INV-6 隔离**：累计落盘 **`121,477`** 条 `session_events`，同时验证 `usage_logs` 对生产 `deepseek-official` 调用增量严格为 **`0`**。
- **单机 8C16G 推荐生产水位**：**≤ 200 并发活跃会话**可依托弹性 2→5 Worker 池实现 **100% 零失误承接**（其中 ≤60 并发 TTFT ~1.1s 体验最佳）；冲至 **500 并发** 时由 Gateway `HTTP 503` 主动卸压保护活体会话不崩溃、不 OOM；若需长期低延迟承接 500+ 并发，按 Control Plane `/metrics` 对接多机 Worker 组 + 高核 Sandbox 组横向扩展即可。

---

## 5. 历史微基准参考（4 vCPU / 15 GiB RAM 组件调优）

- **PG 16 单语句 CTE 原子落盘（100 活跃 Agent）**：`7,083 ev/s` · P95 `556.82ms` · 0 错误。
- **Auth + RBAC 热路径**：`18,825 req/s` · P95 `0.01ms`。
- **并发 `bwrap` 沙箱隔离（10 用户 × 10 并发 = 100 路）**：总耗时 `677ms` · 0 失败 · 0 跨用户越权泄露。
- **安全与权限验收**：`pnpm run typecheck && pnpm test` 全部 **41/41** 自动化测试通过（覆盖防伪造头、双网关 Token 吊销、RBAC 默认拒绝、C5 自证伪、双向弹性策略、Docker Socket 保护、Control Plane CSRF 与登录限流）。
