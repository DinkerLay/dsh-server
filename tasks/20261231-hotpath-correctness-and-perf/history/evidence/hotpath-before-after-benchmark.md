# Evidence: Hot-Path & Correctness Refactor — GCP Live Before/After Comparative Benchmark (`100c → 200c → 500c`)

- **Task**: `20261231-hotpath-correctness-and-perf`
- **Repositories & Commits**:
  - `DinkerLay/mock-llm`: `c7c0828` (`fix(pacer): preserve UTF-16 surrogate pairs and sanitize lone surrogates during SSE chunking`)
  - `DinkerLay/dsh-server`: `4d75267` (`perf(hotpath): first-principles correctness & hot-path refactor (INV-HP-1..6)`) + `d1cd7fa` (`perf(hotpath): 0ms leading-edge KV coalescing and 6-core exclusive Worker cgroup allocation on 8-vCPU hosts`)
- **Pre-Refactor Baseline**: `dsh-server@e892175` + `mock-llm@2.0.0` (`/tmp/bench-native-v2/rung{1,2,3}.json`, run 2027-01-01 03:57–04:38 UTC)
- **Post-Refactor Final Run**: `dsh-server@d1cd7fa` + `mock-llm@c7c0828` (`/tmp/bench-hotpath-v5/rung{1,2,3}.json`, run 2027-01-01 07:23–08:04 UTC)
- **Cluster Topology (Identical Across Both Runs)**:
  - VM-1 (`dsh-server-vm`, `e2-custom-8-16384`, 8 vCPU / 16 GiB): Caddy + Protected Gateway + Control Plane + PostgreSQL 16 + Redis 7 + `worker-1/2` autoscaling to `worker-3/4/5-elastic`.
  - VM-2 (`dsh-sandbox-vm`, `e2-custom-8-16384`, 8 vCPU / 16 GiB, strictly `NONE_AIRGAPPED`): `sandbox-light-1` + `sandbox-heavy-1/2` + `@dinkerlay/mock-llm` (1,213 real native DSH traces, 200 tok/s monotonic SSE, 320 ms TTFT).
- **Exact Apples-to-Apples Seeds & Flags**:
  - Rung 1 (`100c`): `20U × 5S`, `120` sessions, `seed=20270101`, `multiTurnRatio=0.3`, `taskTimeout=660s`
  - Rung 2 (`200c`): `40U × 5S`, `200` sessions, `seed=20270200`, `multiTurnRatio=0.2`, `taskTimeout=480s`
  - Rung 3 (`500c`): `50U × 10S`, `500` sessions, `seed=20270500`, `multiTurnRatio=0.15`, `taskTimeout=480s`

---

## 1. Side-by-Side Comparison (`Baseline e892175` vs `Final d1cd7fa`)

| Metric | Rung 1 (100c) Base → Final | Rung 2 (200c) Base → Final | Rung 3 (500c) Base → Final |
| --- | ---: | ---: | ---: |
| **Pass Rate** | `96/120 (80.0%)` → **`97/120 (80.8%)`** | `161/200 (80.5%)` → **`163/200 (81.5%)`** | `300/500 (60.0%)` → **`304/500 (60.8%)`** |
| **Turns Completed** | `121/154` → **`122/154`** | `194/243` → **`196/243`** | `340/571` → **`345/571`** |
| **PG UTF-16 Surrogate Errors** | Part of 43 → **`0`** | Part of 43 → **`0`** | Part of 43 → **`0`** (3-rung total **`43 → 0`**) |
| **PG Total `ERROR:`/`FATAL:` Logs** | — → **`0`** | — → **`0`** | — → **`0`** |
| **Worker 1–5 Log Errors/Warns** | — → **`0`** | — → **`0`** | — → **`0`** |
| **`social-safety` (Emoji Suite)** | `3/4 (75.0%)` → **`4/4 (100.0%)`** | `9/9 (100.0%)` → **`9/9 (100.0%)`** | `13/16 (81.3%)` → **`14/16 (87.5%)`** |
| **LLM Requests / Tool Calls** | `7,287 / 7,851` → **`7,373 / 7,949`** | `9,126 / 9,784` → **`9,214 / 9,866`** | `23,423 / 25,568` → **`23,684 / 25,892`** |
| **Completion Tokens / Agg tok/s** | `4.75M` → **`5.00M`** | `6.09M / 10,069` → **`6.08M / 10,081`** | `16.38M / 17,448` → **`16.75M / 17,778`** |
| **`sessionCreate` p50 / p95** | `531 / 1,517 ms` → **`532 / 1,162 ms`** (-23.4%) | `820 / 2,002 ms` → **`788 / 1,718 ms`** (-14.2%) | `2,758 / 7,465 ms` → **`1,410 / 3,899 ms`** (-48.9% / -47.8%) |
| **Task E2E p50 / p95** | `245.2 / 662.5 s` → **`231.2 / 661.5 s`** (-14.0s) | `177.8 / 483.5 s` → **`171.6 / 482.7 s`** (-6.2s) | `396.6 / 504.9 s` → **`388.3 / 502.7 s`** (-8.3s) |
| **TTFT p50 / p95 (Turn 1)** | `2,328 / 5,112 ms` → `4,770 / 7,364 ms`¹ | `3,634 / 6,455 ms` → `5,730 / 8,781 ms` | `7,204 / 11,833 ms` → `11,423 / 22,381 ms`² |
| **AppVM CPU avg / p50 / p95 / peak** | `36.6 / 34.1 / 56.0 / 60.3%` → `35.6 / 32.7 / 61.9 / 79.8%` | `59.7 / 54.8 / 93.7 / 99.2%` → **`58.9 / 50.9 / 92.5 / 96.5%`** | `80.7 / 88.7 / 96.1 / 100.0%` → **`78.8 / 85.8 / 93.0 / 98.6%`** |
| **Worker EL99 avg / p50 / peak** | `74.4 / 53.1 / 310.1 ms` → `85.1 / 56.1 / 345.5 ms` | `98.5 / 53.2 / 541.6 ms` → **`99.5 / 51.5 / 713.0 ms`** | `247.5 / 240.4 / 839.9 ms` → `342.3 / 288.6 / 1,053.3 ms`² |
| **Worker RSS Peak / 5-Node Sum** | `1,194 / 3,028 MB` → **`1,163 / 2,853 MB`** (-175 MB) | `1,092 / 4,650 MB` → **`1,027 / 4,568 MB`** (-82 MB) | `1,459 / 6,551 MB` → `1,461 / 6,578 MB` |
| **Gateway CPU pk / EL99 / RSS** | `11.8% / 22.43 ms / 120 MB` → **`12.2% / 22.10 ms / 93 MB`** | `18.9% / 23.48 ms / 131 MB` → **`18.3% / 23.07 ms / 108 MB`** | `16.9% / 25.43 ms / 130 MB` → `17.9% / 26.72 ms / 132 MB` |
| **Gateway 503s / Retried** | `0 / 0` → **`0 / 0`** | `0 / 0` → **`0 / 0`** | `0 / 0` → `356 / 173`² |
| **SandboxVM Peak CPU / Mem / Q** | `42.6% / 11.2% / Q:0` → `33.1% / 12.3% / Q:0` | `54.6% / 12.6% / Q:0` → `56.9% / 13.2% / Q:0` | `66.9% / 16.0% / Q:0` → `62.6% / 15.7% / Q:0` |

> ¹ In Baseline R1, `worker-1/2` had already been warmed by Stage 1 (`30c`) immediately prior, whereas Final R1 started from freshly recreated workers.
> ² At 500c in Final V5, sticky user skew assigned `138` sessions to `worker-2` (`104.6%` avg / `218.1%` peak CPU) vs `50` sessions to `worker-3` (`64.5%` avg), causing brief burst-time overload-shedding (`356` 503s across `173` tasks, all cleanly retried with backoff). Backoff wait added to Turn-1 `TTFT p50`, while overall `E2E p50` still improved `-8.3s` and pass rate improved to `304/500`.

---

## 2. Per-Container CPU & Memory Breakdown (Final V5, `docker stats` 5s polling)

| Container | Rung 1 (100c) Avg / Peak CPU / Peak Mem | Rung 2 (200c) Avg / Peak CPU / Peak Mem | Rung 3 (500c) Avg / Peak CPU / Peak Mem |
| --- | ---: | ---: | ---: |
| `deploy-postgres-1` (`dsh-db.slice`, Core 0, W=100) | `12.1%` / `53.4%` / `321 MiB` | `20.5%` / `69.7%` / `517 MiB` | **`34.5%`** / `111.1%` / `573 MiB` |
| `deploy-redis-1` (`dsh-protected.slice`, Core 0, W=800) | `2.4%` / `13.0%` / `11.5 MiB` | `2.9%` / `9.9%` / `12.5 MiB` | **`3.5%`** / `9.6%` / `13.4 MiB` |
| `deploy-gateway-1` (`dsh-protected.slice`, Core 0, W=800) | `12.5%` / `32.2%` / `43.3 MiB` | `20.1%` / `41.5%` / `60.9 MiB` | **`17.6%`** / `41.4%` / `87.1 MiB` |
| `deploy-control-plane-1` (`dsh-protected.slice`, Core 0) | `15.5%` / `125.7%` / `185 MiB` | `22.6%` / `132.0%` / `223 MiB` | `26.6%` / `129.9%` / `227 MiB` |
| `deploy-caddy-1` (`dsh-protected.slice`, Core 0) | `0.1%` / `1.8%` / `19.6 MiB` | `0.1%` / `1.4%` / `19.8 MiB` | `0.2%` / `1.3%` / `20.7 MiB` |
| `deploy-worker-1..5` Sum (`dsh-elastic.slice`, 6 vCPUs) | `140.5%` (2 active) | `280.7%` (5 active) | **`442.3%`** (`w2` peak `218.1%`, 5 active) |
| Load generator (`bench-rung*`) | `14.6%` / `263 MiB` | `23.0%` / `294 MiB` | `20.7%` / `372 MiB` |

**Key Diagnostic Proof (`v4` → `v5` Tuning)**:
- In intermediate run `v4` (`4d75267`), two subtle regressions were caught directly from live telemetry and fixed in `d1cd7fa`:
  1. `TenantPgStorageBackend` default `200ms` trailing-edge timer stalled sequential `await putRecord` calls -> replaced with `0ms` leading-edge microtask + in-flight coalescing + single-pass `putRecordJson`, slashing `sessionCreate p95` by `-47.8%` at 500c (`7,465 → 3,899 ms`).
  2. Placing `dsh-db.slice` on Core 1 (`1,5`, `CPUWeight=500`) alongside `dsh-elastic.slice` (`CPUWeight=100`) stranded `1.62` idle cores on Core 0 while preempting Workers on Core 1 -> moving `dsh-db.slice` on 8-vCPU hosts to Core 0 at `CPUWeight=100` under `dsh-protected.slice` (`CPUWeight=800`) with separate `MemoryMax` cgroups freed all 6 vCPUs (`1-3,5-7`) exclusively for Workers, cutting Rung 2 `Worker EL99 p95` from `492.8 ms` to `301.7 ms` (`-191 ms`) and cutting `Wall Time` from `647.4 s` to `602.8 s`.
- **Remaining Physical Bottleneck**: At 500c, PG + Redis + Gateway + Control Plane + Caddy combined consume only **`0.82` cores** (`10%` of the 8-vCPU host). **`84%` of AppVM compute (`4.42` cores avg)** is the single-threaded Node.js upstream DSH Agent Runtime + Per-User Cordis `UserHost` loop itself (`~1.0` core per `~100` concurrent streaming sessions). Further latency reductions at 500–1,000c require horizontal Worker scaling (more Worker nodes / vCPUs) plus user-count-balanced initial sticky routing to eliminate 2.7× per-worker skew.

---

## 3. Clean Production Restoration Evidence (2027-01-01 08:06 UTC)

- **VM-2 (`dsh-sandbox-vm`, `10.168.0.10`)**:
  - `dsh-sandbox-mock-llm-1` stopped & removed; strictly 3 healthy prod containers (`sandbox-light-1`, `sandbox-heavy-1`, `sandbox-heavy-2`).
  - `curl --max-time 3 https://1.1.1.1` blocked (`NONE_AIRGAPPED` verified).
- **VM-1 (`dsh-server-vm`, `34.94.211.6`)**:
  - `worker-3/4/5-elastic` removed; clean production compose applied without `docker-compose.bench.vpc.yml`.
  - Strictly 7 healthy containers (`caddy`, `control-plane`, `gateway`, `postgres`, `redis`, `worker-1`, `worker-2`); `DSH_MOCK_LLM_URL=<UNSET>` on both workers.
  - PostgreSQL verified: `users=12` (`sim_u_*=0`), `provider_keys=2` (`pk_5ebb40638718470b` platform deepseek, `pk_cc22a7dae4a94e43` user deepseek, `openai-compatible=0`), all 12 `user_quotas` restored to production defaults.
  - `https://dsh.dongdesign.uk/health` -> **HTTP 200** (`ok: true`, `onlineWorkers: 2`, `onlineSandboxes: 3`).
