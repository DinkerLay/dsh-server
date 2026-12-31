# L2 Adversarial Code Review — Round 1 (`20261231-resource-isolation`)

- **Review Scope**: `/home/antigravity/DinkerLay/dsh-server`, commit range `dda77a4..73473a6` (`f604fe2`, `b8bcbab`, `749d605`, `73473a6`)
- **Spec & Invariants**: `tasks/20261231-resource-isolation/plan.md` (`ISO-1` ~ `ISO-6`)
- **Process Standard**: `dev-rules-v2.md` (Section E2, E3, E6)
- **Reviewer Mode**: Independent read-only adversarial audit (zero product code/git modifications)

## Verdict: **FAIL**

Found **1 P0** (production safety red-line violation: leaked lifted quotas & temp mock key on unhandled rejection) and **5 P1** defects (Gateway Keep-Alive FIN-in-flight 502/503 race, `mock-llm` escaping `dsh-elastic.slice` & Physical Core 0 during bench, `DSH_BENCH_MAX_AGENTS=200` guaranteeing `GLOBAL_AGENT_LIMIT_REACHED` failures under 50u×10, `cluster-e2e-load.ts` leaked 120s timer after WS close + 503, and `telemetry.ts` ignoring `/proc/self/cgroup` under `cgroupns=host`/non-container Linux), plus **6 P2** hardening/spec issues.

---

## Baseline Verification Summary

| Check | Tag | Result |
|---|---|---|
| `bash -n deploy/setup-cgroups.sh` | `（跑）` | PASS (exit 0) |
| `systemd-analyze verify` on generated `dsh-protected.slice` & `dsh-elastic.slice` | `（跑）` | PASS (exit 0; accepts `0,4` and `1,5,2,6,3,7`) |
| `docker compose config` (base / `+isolation` / `+isolation+bench --profile tls`) | `（跑）` | PASS (all exit 0 under Docker Compose v5.8.0) |
| `pnpm run build && pnpm run typecheck && pnpm test` | `（跑）` | PASS (5 test files, 42/42 tests passed) |
| `npx tsc --noEmit --strict ... benchmarks/cluster-e2e-load.ts` | `（跑）` | PASS (exit 0) |
| Memory zero-overcommit math (9 prod containers) | `（读）` | PASS (`2048+1024+640+512+384 = 4608M` + `9738M` + `1638M OS` = `15984 MiB`) |
| `DockerSocketNodeScaler` falsy/sentinel handling (`OomScoreAdj: 0`, `PidsLimit: -1`, `CgroupParent: ""`) | `（跑）` | PASS (properly preserved / omitted) |
| `ClusterResourceCoordinator` / `Gateway.isClusterOverloaded` / Prometheus 0.0.4 compatibility | `（跑）` | PASS (host CPU semantics preserved; false Gateway `HIGH_CPU` eliminated) |
| Gateway `proxyUpgradeOnce` WS Upgrade & `headersTimeout (66s) > keepAliveTimeout (65s)` | `（读）` | PASS (Upgrade bypasses `proxyHttpOnce`; timeout ordering valid) |

---

## Findings

### P0 — Critical (Production Safety Red-Line)

#### [P0-1] `（跑）` Unhandled Promise rejection in `cluster-e2e-load.ts` WS snapshot callback crashes Node and skips `finally` quota/key cleanup
- **Location**: `benchmarks/cluster-e2e-load.ts:460-499` (related: `benchmarks/cluster-e2e-load.ts:687-807`, `1032`, `1080`)
- **Evidence `（跑）`**: Ran unmodified `benchmarks/cluster-e2e-load.ts --users=1 --sessions-per-user=1 --tasks-per-session=1` against a local mock Ops/Gateway server where `POST /api/session/prompt` closed the TCP socket (`req.socket.destroy()`, simulating a transient `ECONNRESET` / keep-alive drop):
  ```text
  === MODE=unhandled_reject === { exitCode: 1, elapsedMs: 1210, quotaLifted: true, quotaRestored: false, keyDeleted: false }
  TypeError: fetch failed at node:internal/deps/undici/undici:15456:13
  ```
- **Root Cause**:
  1. Inside `ws.addEventListener('message', ...)`, lines `460-499` launch an unawaited `void (async () => { ... })()` IIFE calling `callDshRpc` for `permissionPresets/set` (line `461`) and `session/prompt` (line `476`) with **no `try/catch`**. `callDshRpc` (`line 190`) calls `fetch()` without catching network errors. Any single `fetch failed` / `ECONNRESET` under 50u×10 concurrency causes an `UnhandledPromiseRejection`, immediately terminating Node 24 **without executing the `finally` block at line `1212`**.
  2. Result on production LA host: all 50 accounts remain permanently lifted to `maxActiveSessions=11, maxTotalActiveAgents=22, dailyRequestLimit=100000, dailyTokenLimit=500000000`, ephemeral `sim_u_*` users remain in PostgreSQL, and the temporary `openai-compatible` mock platform key is never deleted — directly violating the safety red line in `board.md`.
  3. **Related `（读）`**: Temporary key creation (`695`), ephemeral user creation (`769`), and quota PATCHing (`792`) all happen **before** `try {` (`1018`), so any setup failure also skips cleanup. Similarly, un-caught `fetch()` at login (`1032`) or `throw new Error('Missing token...')` (`1080`) rejects `Promise.all` (`1019`) early and triggers `finally` cleanup (deleting the mock key & restoring quotas) while the other 49 users are still actively running tasks.
- **Fix Guidance**:
  1. Wrap lines `460-499` inside `try { ... } catch (err) { finish({ verifiedMarker: false, error: err instanceof Error ? err.message : String(err) }) }`.
  2. Move `try {` above line `687` (immediately after `adminToken` is acquired) so partial setup failures always run `finally` cleanup.
  3. Wrap per-user login/token acquisition (`1029-1081`) in `try/catch` so a single user's network error pushes to `userInitErrors` and returns cleanly instead of aborting `Promise.all`.

---

### P1 — High (Correctness / Isolation / Acceptance Blockers)

#### [P1-1] `（跑）` Gateway Keep-Alive `upstreamAgent` vs Worker/Control-Plane default 5s `keepAliveTimeout` causes `ECONNRESET` → HTTP 502/503 on healthy upstreams
- **Location**:
  - `apps/gateway/src/server.ts:159-165`, `412-434`, `637-652`, `751-776`
  - `apps/worker/src/server.ts:415-418`
  - `apps/control-plane/src/server.ts:1052-1055`
  - (Also `deploy/Caddyfile:14,23` vs `apps/gateway/src/server.ts:923-924`)
- **Evidence `（跑）`**:
  1. Verified Node 24 `http.Server` default `keepAliveTimeout = 5000` ms (`Keep-Alive: timeout=5`) on Worker and Control-Plane, while Gateway's `new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, scheduling: 'lifo' })` still retains idle sockets in `agent.freeSockets` past `5500ms` (`keepAliveMsecs` only configures TCP `SO_KEEPALIVE` initial probe delay, **not** idle pool eviction).
  2. Executed against compiled `startGatewayServer` when upstream sends a graceful TCP FIN (`socket.end()`, identical to `keepAliveTimeout`) in-flight as Gateway writes on a pooled socket:
     ```text
     [dsh-server:gateway] WARN Upstream HTTP proxy error (http://127.0.0.1:43291/api/session/prompt, preConnect=false) (ECONNRESET: socket hang up)
     POST /api/session/prompt FIN-in-flight -> status: 502 body: {"error":"Worker 节点暂时不可达，正在自动切换健康节点，请重试"}
     ```
     ```text
     [dsh-server:gateway] WARN Upstream HTTP proxy error (http://127.0.0.1:37691/api/ops/probe, preConnect=false) (ECONNRESET: socket hang up)
     GET /api/ops/probe on CP FIN-in-flight -> status: 503 body: {"error":"Control Plane unavailable"}
     ```
- **Root Cause**: Under `scheduling: 'lifo'`, older pooled sockets idle until hitting Worker/Control-Plane's 5s timeout. When reused simultaneously with upstream FIN, `proxyReq.on('socket')` immediately sets `socketConnected = true` (`!sock.connecting`), and `proxyReq.on('error')` gets `ECONNRESET` (`proxyReq.reusedSocket === true`) with `preConnectError = false`. Non-idempotent `POST` requests return `502`, `/api/ops/*` returns `503`, and idempotent `GET` requests trigger spurious sticky failover (`resolveWorkerForRequest(user, failedId)`) off a healthy Worker.
- **Fix Guidance**:
  1. Set `server.keepAliveTimeout = 65_000; server.headersTimeout = 66_000` in both `apps/worker/src/server.ts` and `apps/control-plane/src/server.ts`.
  2. Configure Gateway `upstreamAgent` to evict idle sockets strictly **before** upstream closes them (e.g. `timeout: 30_000` / idle close `< 60s`).
  3. In `proxyHttpOnce`, when `proxyReq.reusedSocket === true` and `code === 'ECONNRESET'` (with `bodyBuf !== null` and `!res.headersSent`), retry once on the **same** upstream target before returning an error or failing over to another Worker.
  4. Align Caddy ↔ Gateway timeouts: Caddy 2 default upstream `keepalive` is `120s` (> Gateway `65s`), so set `transport http { keepalive 55s }` in `deploy/Caddyfile` (or raise Gateway `keepAliveTimeout` > `120s`).

#### [P1-2] `（跑）` `mock-llm` escapes `dsh-elastic.slice`, `cpuset`, and all resource limits during benchmark, violating ISO-1 & ISO-2
- **Location**: `deploy/docker-compose.bench.yml:14-32`, `deploy/docker-compose.isolation.yml:21-56`
- **Evidence `（跑）`**: Ran `docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.isolation.yml -f deploy/docker-compose.bench.yml --profile tls config`. In the resolved manifest, `mock-llm` has **zero** resource isolation directives: no `cgroup_parent`, no `cpuset`, no `mem_limit`, no `pids_limit`, no `oom_score_adj`, and no `ulimits.nofile`.
- **Impact**: Under the 50u×10 (500 concurrent 200 tok/s SSE streams) acceptance run, `mock-llm` runs in Docker's default `system.slice` across **all 8 vCPUs including Physical Core 0 (`0,4`)**, directly competing with `gateway`, `postgres`, `redis`, `caddy`, and `control-plane` (violating `ISO-2`), while consuming unbudgeted RAM out of the `1.6 GiB` OS reserve (violating `ISO-1` zero overcommit).
- **Fix Guidance**: Add `mem_limit: 512m`, `oom_score_adj: 300`, `pids_limit: 256`, `ulimits.nofile: 65535` to `mock-llm` in `deploy/docker-compose.bench.yml`, and pin it into `dsh-elastic.slice` / `${DSH_ELASTIC_CPUS:-1-3,5-7}` when isolation is active (e.g. via `deploy/docker-compose.bench.isolation.yml` or optional env-configured isolation properties verified to work without slices in local dev).

#### [P1-3] `（读）` `DSH_GLOBAL_MAX_ACTIVE_AGENTS` default (`200`/worker) guarantees `GLOBAL_AGENT_LIMIT_REACHED` failures during 50u×10 `drain-pool`
- **Location**: `deploy/docker-compose.bench.yml:49,61`, `deploy/docker-compose.yml:25`, `packages/quota/src/index.ts:205-212`, `apps/worker/src/seams/tenant-bridge-plugin.ts:320-325`, `apps/worker/src/user-host-manager.ts:881-883`
- **Analysis `（读）`**:
  - `QuotaManager.admitRootSession` enforces `DSH_GLOBAL_MAX_ACTIVE_AGENTS` (`200`) **per Worker** and returns HTTP 200 JSON-RPC error `GLOBAL_AGENT_LIMIT_REACHED` (not HTTP 503, so `cluster-e2e-load.ts` never retries it and immediately fails the task).
  - Under the `plan.md` line 108 acceptance command (`--users=50 --sessions-per-user=10 --ramp-ms=20000 --slot-ramp-ms=8000`), autoscaling `worker-3` takes ≥ 15s (`3 ticks × 5s`) + container startup (~5–10s), so ~40–50 users sticky-bind to base `worker-1` & `worker-2` (~20–25 users × 10 sessions = **200–250 active sessions per Worker**).
  - Because `softRebalanceIdle` (`user-host-manager.ts:882`) strictly filters `h.activeTurns === 0 && h.getWsCount() === 0`, continuously refilling `drain-pool` users can **never** be rebalanced off `worker-1`/`worker-2`, hitting `200/200` on base Workers and failing tasks immediately.
- **Fix Guidance**: Raise `DSH_BENCH_MAX_AGENTS` default in `deploy/docker-compose.bench.yml` from `200` to `>= 350` (e.g. `500`), and verify `worker-1`'s env is inherited by autoscaled `worker-3..5`.

#### [P1-4] `（跑）` `cluster-e2e-load.ts` leaks a ref'd `120s` timeout timer & corrupts 503 counters if WS closes while `session/prompt` returns `503`
- **Location**: `benchmarks/cluster-e2e-load.ts:348-368`, `473-490`
- **Evidence `（跑）`**: Executed unmodified `benchmarks/cluster-e2e-load.ts --timeout-ms=15000 --max-503-retries=2` where WS closed while an in-flight `session/prompt` returned HTTP `503`:
  ```text
  === MODE=timer_leak === { exitCode: 1, elapsedMs: 15871, quotaLifted: true, quotaRestored: true, keyDeleted: true }
  ```
  The single task failed in `60ms`, yet the process **hung for `15.87s`** (and hangs for **`120s`** under default `--timeout-ms=120000`).
- **Root Cause**: Line `476` awaits `callDshRpc(..., 'session/prompt')`. If `ws` emits `'close'`/`'error'` during that RPC, `finish()` sets `settled = true` and clears `timer`. When `callDshRpc` then resolves with `status: 503`, there is **no `if (settled) return`** before lines `485-488`, so `gateway503Retries++`, `opts.onGateway503?.()`, and `resetTimer()` still execute — allocating a new uncanceled, ref'd `setTimeout(opts.timeoutMs)` after `finish()` already ran, plus mutating 503 counters post-settlement.
- **Fix Guidance**: Check `if (settled) return` immediately after `await callDshRpc(...)` (lines `464` and `484`), guard `resetTimer()` with `if (settled) return`, and call `timer.unref()`.

#### [P1-5] `（跑）` `telemetry.ts` hardcodes `/sys/fs/cgroup/cpu.stat` instead of resolving `/proc/self/cgroup`, leaking host CPU under `cgroupns=host` / non-container Linux
- **Location**: `packages/cluster-core/src/telemetry.ts:92-108`
- **Evidence `（跑）`**: Instantiated an idle `ClusterNodeReporter` on this cgroup v2 Linux VM (`/proc/self/cgroup` = `0::/cmdlauncher.slice`) while separate processes burned CPU:
  ```text
  PROBE_A_RESULT: { selfCgroup: '0::/cmdlauncher.slice', hostCpuPct: 99.8, containerCpuPct: 95.6, containerCpuCores: 3.82 }
  ```
- **Root Cause**: `readCgroupV2CpuUsageUsec()` and `readCgroupV2EffectiveCpus()` unconditionally read `/sys/fs/cgroup/cpu.stat`, `/sys/fs/cgroup/cpu.max`, and `/sys/fs/cgroup/cpuset.cpus.effective`. While Docker 20.10+ defaults to `cgroupns=private` (`0::/`, where `/sys/fs/cgroup` is the container root), any `cgroupns=host` Docker setup (`0::/dsh-protected.slice/docker-<id>.scope`) or bare-metal/VM Linux deployment reads the **host root cgroup** instead of its own cgroup, silently reintroducing the exact `ISO-5` false-CPU bug.
- **Fix Guidance**: Resolve the unified v2 cgroup path from `/proc/self/cgroup` (`0::<relPath>`): read `/sys/fs/cgroup${relPath === '/' ? '' : relPath}/cpu.stat` (and `cpu.max` / `cpuset.cpus.effective`). When running directly on a bare-metal Linux host (not inside a container and `relPath === '/'` or shared slice), prefer `process.cpuUsage()` fallback.

---

### P2 — Medium / Low (Defense-in-Depth, Edge Cases & Hygiene)

#### [P2-1] `（读）` Parent systemd slices omit `MemoryLow=`, nullifying all container `mem_reservation` protections under cgroup v2
- **Location**: `deploy/setup-cgroups.sh:84-109`, `deploy/docker-compose.yml:40,74,189,231,275,317,359`
- **Detail**: In Linux cgroup v2, effective `memory.low` is bounded by ancestor `memory.low`. Because `dsh-protected.slice` and `dsh-elastic.slice` do not set `MemoryLow=`, every child container's `mem_reservation` (`postgres: 1536m`, `gateway: 512m`, `control-plane: 384m`, `redis: 256m`, `caddy: 128m`, `worker-1/2: 512m`) evaluates to effective `0` in kernel reclaim.
- **Fix Guidance**: Set `MemoryLow=2816M` on `dsh-protected.slice` and e.g. `MemoryLow=1024M` on `dsh-elastic.slice` (plus `MemorySwapMax=0` for portability to hosts with swap enabled).

#### [P2-2] `（跑）` `setup-cgroups.sh` & `docker-compose.isolation.yml` edge cases on non-`(0,4)` SMT topologies & partial memory overrides
- **Location**: `deploy/setup-cgroups.sh:34-38, 66-81`, `deploy/docker-compose.isolation.yml:24-56`
- **Evidence `（跑）`**:
  1. Glob `/sys/devices/system/cpu/cpu[0-9]*/topology/thread_siblings_list` expands lexicographically (`cpu0, cpu1, cpu10, ..., cpu2`). Simulated on 16-vCPU consecutive SMT (`0-1, 2-3, ...`) -> produced `PROTECTED_CPUS=0-1,10-11` instead of `0-1,2-3` (fix with `sort -V`).
  2. Partial env override `DSH_PROTECTED_MEM_MAX=6000M` with unset `DSH_ELASTIC_MEM_MAX` still subtracts `DEFAULT_PROT_MIB=4608` -> produced `6000M + 9738M + 1638M = 17376 MiB > 15984 MiB` (overcommits RAM).
  3. On consecutive-SMT hosts (`0-1, 2-3, 4-5, 6-7`) or 4-vCPU hosts (`0,1,2,3`), running `docker-compose.isolation.yml` without copying `setup-cgroups.sh`'s printed `DSH_PROTECTED_CPUS`/`DSH_ELASTIC_CPUS` into `.env` falls back to `0,4` / `1-3,5-7`, silently cutting protected effective CPUs in half (`{0,1} ∩ {0,4} = {0}`) or failing container startup on 4-vCPU hosts.

#### [P2-3] `（跑）` `DockerSocketNodeScaler` edge cases: `Memory < MemoryReservation`, `Init` not inherited, and no isolation-drift detection
- **Location**: `apps/control-plane/src/docker-scaler.ts:318-320`, `369-384`, `439-475`
- **Evidence `（跑）`**: Probed `DockerSocketNodeScaler` against a mock Docker Unix socket:
  1. When `workerMemoryLimitBytes` (`DSH_AUTOSCALE_WORKER_MEM_BYTES`) is set smaller than template `MemoryReservation` (`256M < 512M`), `HostConfig` sends `Memory < MemoryReservation` (`CASE1_MEM_LT_RESV: true`), which Docker Engine rejects with HTTP 400. Clamp/omit `MemoryReservation` when `>= Memory`.
  2. `HostConfig.Init` is not declared or propagated (`CASE1_INIT_PRESERVED: false`); harmless today since `worker-1` doesn't set `init: true`, easy to copy.
  3. `listEnvDriftedWorkers()` only checks `DSH_MOCK_LLM_URL` / `DSH_SERVER_ALLOW_PRIVATE_LLM_ENDPOINTS`, not `CgroupParent` / `CpusetCpus` drift on pre-existing autoscaled workers after enabling `docker-compose.isolation.yml` (and `scaleUpWorker()` line 318 reuses any running `existing` container without validating isolation parity).

#### [P2-4] `（读）` Prometheus `dsh_node_container_cpu_percent` falls back to host `cpuPct` while `cores` falls back to `0`
- **Location**: `apps/control-plane/src/resource-coordinator.ts:1130-1135`
- **Detail**: For legacy nodes omitting `containerCpuPct`, Prometheus emits `dsh_node_container_cpu_percent = n.cpuPct` (host CPU, e.g. `96.4`) alongside `dsh_node_container_cpu_cores = 0` — both contradictory and conflating host CPU into the container metric family. Prefer omitting container CPU samples for nodes where `n.containerCpuPct === undefined`.

#### [P2-5] `（读）` Stale resource comments in `deploy/docker-compose.yml` header
- **Location**: `deploy/docker-compose.yml:5-13`
- **Detail**: Header still lists old limits (`sandbox-1/2: mem_limit: 6g`, `worker-1/2: mem_limit: 2g`, `postgres`/`gateway`/`control-plane`: `cpu_shares: 2048`) that no longer match the body (`4g`, `1843m`, `1536`/`2560`/`1024`).

#### [P2-6] `（读）` `cluster-e2e-load.ts` steady-state concurrency metric includes ramp-up & 503-backoff wait; no 5s time-series array in JSON report
- **Location**: `benchmarks/cluster-e2e-load.ts:305`, `944-946`, `1330-1331`
- **Detail**:
  1. `steadyStateConcurrencySamples` starts recording at `t=0` (including the 20s `--ramp-ms` + 8s `--slot-ramp-ms` ramp-up window) and counts slots sleeping inside `503` backoff (`onSessionActiveDelta(1)` runs before `session/create`), skewing `steadyStateConcurrencyP50`.
  2. `plan.md` line 95 mentions recording 5-second time-slice metrics (`活跃会话数曲线` etc.), whereas the JSON report only persists peak scalars + concurrency p50/p95 (console prints progress every 15s).
