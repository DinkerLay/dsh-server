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

## 2. 并发阶梯实测结果（30 → 60 → 100 → 200 → 500 并发 Session）

| 并发阶梯 | 负载规模 | 实测通过率 | 峰值并发 Session / WS | 每流 / 聚合吐字 | TTFT p50 / p95 | 峰值 CPU / RAM | Worker 峰值 RSS | EL p99 | Sandbox 运行 / 排队 | 弹性伸缩与过载保护 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **30 并发** | 10u × 3s × 2t = 60 | **59/60 (98.3%)** *(补包前缺 `python` 软链)* | 30 / 29 | 200.2 / **17,497 tok/s** | 0.27s / 1.17s | 48.5% / **17.0%** | 438 MB | 264 ms | Run 4 / Q 0 | 2 基线 Worker · 0 503 |
| **60 并发** | 20u × 3s × 1t = 60 | **57/57 非配额题 (100.0%)** *(3 题触发 2M 日配额)* | 58 / 57 | 200.2 / **19,613 tok/s** | 1.89s / 2.91s | 76.7% / **22.3%** | 550 MB | 261 ms | Run 11 / Q 1 | 自动扩 `worker-3`，空闲 45s 自动缩回 0（0 幽灵节点） |
| **100 并发** | 25u × 4s × 1t = 100 | **81/100 (非配额 87.1%)** | 93 / 93 | 200.2 / **19,907 tok/s** | 3.98s / 5.10s | 92.7% / **25.0%** | 595 MB | 533 ms | Run 12 / Q 0 | 自动扩 `worker-3` · 0 503 |
| **200 并发（热池）** | 40u × 5s × 1t = 200 | **159/200 (79.5%)** *(~40 题旧号日配额)* | 181 / 181 | 200.2 / **27,395 tok/s** | 5.60s / 10.77s | 98.9% / **33.2%** | 653 MB | 536 ms | Run 6 / Q 22 | 自动扩至 `worker-3/4/5`（5 台满编） |
| **200 并发（2 Worker 冷突发）** | 40u × 5s × 1t = 200 | 43/200 *(157 次由 Gateway `503` 主动卸压)* | 105 / 51 | 200.1 / 11,101 tok/s | 5.79s / 8.67s | **73.3%** / **25.5%** | 659 MB | 368 ms | Run 9 / Q 0 | **Gateway 503=`157`** 保护活体会话并触发扩容 |
| **500 并发（纯净零配额）** | 50 新用户 × 10s = 500 | **457/500 (91.4%)** *(0 崩溃 / 0 OOM / 0 503)* | **463 / 419** | 200.1 / **27,885 tok/s** *(2.93M tok)* | 19.06s / 34.35s | 99.0% / **37.6%** | **846 MB** *(5 节点 267–846M)* | 1,539 ms | Run 6 / **Q 41** | 5 台全员均衡 (`w1:140, w2:170, w3:150, w4:40`) · **0 OOM** |

---

## 3. 双向弹性沙盒突发实证（Scenario C）

24 路重型 Python/NumPy `bwrap` 作业并发压入 `sandbox-1` + `sandbox-2`（Worker 空闲 `EL p99 ≈ 20ms`）：
- **24/24 全通过**；
- 双节点并发槽位自动按 **`6 → 8 → 10 → 12`**（合计 **12 → 24**）扩容消化排队，空闲后自动 **`12 → 10 → 8 → 6`** 回落；
- 即使 `t=+5s` CPU 冲至 **99.5%**，因 Worker 事件循环健康，**全程 0 次误扩 Worker（INV-3）**。

---

## 4. 关键架构收益与单机/集群建议

- **原生 C 沙盒代理（`dsh-sandbox-proxy`, ~0.66 MB RSS）** 替代 Node.js 子进程包装器，50 个并发 Cordis 实例 + 500 并发会话总内存仅占 **37.6%（~6.0 GB / 16 GB）**。
- **PostgreSQL 16 实时落盘 + INV-6 隔离**：全部 1,000+ 道压测任务累计落盘 **`90,681`** 条 `session_events`，同时验证 `usage_logs` 对生产 `deepseek-official` 调用增量严格为 **`0`**。
- **单机 8C16G 推荐生产水位**：**≤ 60 并发活跃会话**可维持高通过率与低 TTFT；**100–200 并发**依赖弹性扩至 4–5 台 Worker 承接；若需长期稳定承接 **500+ 并发并保持低延迟**，推荐水平拆分为独立 Worker 宿主机组与高核 Sandbox 宿主机组（由 Control Plane `/metrics` 对接 K8s HPA / GCP MIG 自动扩缩）。

---

## 5. 历史微基准参考（4 vCPU / 15 GiB RAM 组件调优）

- **PG 16 单语句 CTE 原子落盘（100 活跃 Agent）**：`7,083 ev/s` · P95 `556.82ms` · 0 错误。
- **Auth + RBAC 热路径**：`18,825 req/s` · P95 `0.01ms`。
- **并发 `bwrap` 沙箱隔离（10 用户 × 10 并发 = 100 路）**：总耗时 `677ms` · 0 失败 · 0 跨用户越权泄露。
- **安全与权限验收**：`pnpm run typecheck && pnpm test` 全部 **41/41** 自动化测试通过（覆盖防伪造头、双网关 Token 吊销、RBAC 默认拒绝、C5 自证伪、双向弹性策略、Docker Socket 保护、Control Plane CSRF 与登录限流）。
