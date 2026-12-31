# L2 Adversarial Code Review — Round 2 (`20261231-resource-isolation`)

- **Review Scope**: `/home/antigravity/DinkerLay/dsh-server`, remediation commit `0304857` (full range `dda77a4..0304857`)
- **Spec & Invariants**: `tasks/20261231-resource-isolation/plan.md` (`ISO-1` ~ `ISO-6`)
- **Process Standard**: `dev-rules-v2.md` (Section E2, E3, E5, E6 — same-session incremental Round 2 re-review)
- **Reviewer Mode**: Independent read-only adversarial verification (zero product code/git modifications)

## Verdict: **PASS**

All **1 P0**, **5 P1**, and **6 P2** findings from Round 1 have been verified resolved with zero new P0/P1 regressions. Only two minor non-blocking nits remain documented below for awareness.

---

## Baseline & Gate Verification

| Check | Tag | Result |
|---|---|---|
| `bash -n deploy/setup-cgroups.sh` | `（跑）` | PASS (exit 0) |
| `pnpm run build && pnpm run typecheck && pnpm test` | `（跑）` | PASS (5 test files, 42/42 tests passed, zero regressions) |
| `npx tsc --noEmit --strict ... benchmarks/cluster-e2e-load.ts` | `（跑）` | PASS (exit 0) |
| `systemd-analyze verify` (`MemoryLow=`, `MemoryMax=`, `MemorySwapMax=0`) | `（跑）` | PASS (exit 0) |
| `docker compose config` (prod+iso / dev+bench / 4-file prod+iso+bench+bench.iso `--profile tls`) | `（跑）` | PASS (all exit 0 under Docker Compose v5.8.0) |

---

## Round 1 Finding Closure Verification

### P0 Findings

#### [P0-1] `（跑）` `benchmarks/cluster-e2e-load.ts` unhandled rejection & `finally` cleanup bypass — **CLOSED**
- **Location**: `benchmarks/cluster-e2e-load.ts:466-515`, `701-1297`, `1136-1185`
- **Verification `（跑）`**: Re-ran the exact Round 1 local mock Ops/Gateway reproduction across three failure modes against unmodified `benchmarks/cluster-e2e-load.ts`:
  - `MODE=unhandled_reject` (`req.socket.destroy()` on `session/prompt`): `{ exitCode: 1, elapsedMs: 1292, quotaLifted: true, quotaRestored: true, keyDeleted: true }` (Round 1 had `quotaRestored: false, keyDeleted: false`).
  - `MODE=setup_fail` (HTTP 500 during quota PATCH loop after creating temp mock key): `{ exitCode: 1, elapsedMs: 775, quotaLifted: false, quotaRestored: true, keyDeleted: true }`.
- **Verification `（读）`**: Per-user login (`1136-1166`) and workspace init (`1170-1185`) are both wrapped in `try/catch` recording `userInitErrors` without aborting `Promise.all` while other users are active.

---

### P1 Findings

#### [P1-1] `（跑）` Gateway ↔ Worker / Control-Plane / Caddy Keep-Alive timeout ordering & FIN-in-flight recovery — **CLOSED**
- **Location**: `apps/gateway/src/server.ts:160-169,337,378,396,438-454,669-679,785-799,976-978`, `apps/worker/src/server.ts:415-417`, `apps/control-plane/src/server.ts:1052-1054`, `deploy/Caddyfile:15-17,27-29`
- **Verification `（跑）`**:
  1. **Node 24 `http.Agent({ timeout })` vs `http.request({ timeout })` live probe**: Confirmed an active slow request (`700ms > agent timeout 400ms`) succeeds on **both** fresh (`200:slow-ok`) and reused (`200:slow-ok:reused=true`) sockets because `http.request` timeout governs in-flight requests, while idle sockets returned to `agent.freeSockets` are actively evicted (`free0: 1 -> free200: 1 -> free650: 0`, `freeAfterSlowReused: 0`).
  2. **Real `startGatewayServer` synchronous FIN-in-flight probe**:
     - `GET /api/ops/probe` (Control Plane FIN-in-flight): `200 {"ok":true,"cp":true}` (Round 1 returned `503`).
     - `GET /api/probe-get` (Worker FIN-in-flight): `200` with `failoversDelta: 0` (zero spurious sticky failover).
     - Verified `gw.server.keepAliveTimeout === 130000`, `gw.server.headersTimeout === 131000`.
- **Verification `（读）`**: Full chain strictly ordered: Caddy `55s` (or default `120s` if custom prod Caddyfile retained) `<` Gateway & Control Plane `130s`; Gateway `upstreamAgent` idle eviction `25s` `<<` Worker `65s` & Control Plane `130s`. Same-node retry strictly restricted to `isIdempotent` (`GET`/`HEAD`/`OPTIONS`), preserving RFC 9112 non-idempotent `POST` anti-replay (`tests/cluster-v2.test.ts:626` passes).

#### [P1-2] `（跑）` `mock-llm` resource containment & Physical Core 0 isolation — **CLOSED**
- **Location**: `deploy/docker-compose.bench.yml:18-37`, `deploy/docker-compose.bench.isolation.yml:1-10`
- **Verification `（跑）`**: Resolved 4-file `docker compose config` confirms `mock-llm` runs with `cgroup_parent: dsh-elastic.slice`, `cpuset: 1-3,5-7`, `mem_limit: "536870912"` (`512m`), `oom_score_adj: 300`, `pids_limit: 256`, `ulimits.nofile: 65535`, and `NODE_OPTIONS: --max-old-space-size=384`. Both 2-file prod+iso and 2-file dev+bench compose combos continue resolving cleanly (`exit 0`).

#### [P1-3] `（跑）` `DSH_BENCH_MAX_AGENTS` capacity for 50u×10 `drain-pool` — **CLOSED**
- **Location**: `deploy/docker-compose.bench.yml:61,73`
- **Verification `（跑）`**: Resolved compose config confirms `worker-1` and `worker-2` receive `DSH_GLOBAL_MAX_ACTIVE_AGENTS: "500"` (inherited by autoscaled `worker-3..5` via template `Env` cloning), eliminating premature `GLOBAL_AGENT_LIMIT_REACHED` rejections under 50u×10 sticky binding.

#### [P1-4] `（跑）` `cluster-e2e-load.ts` leaked ref'd `120s` timer & post-settlement 503 counter mutation — **CLOSED**
- **Location**: `benchmarks/cluster-e2e-load.ts:354-380,471,492`
- **Verification `（跑）`**: Re-ran exact Round 1 `MODE=timer_leak` repro (`--timeout-ms=15000`, WS closed while `session/prompt` returns `503`):
  - Round 1: `elapsedMs: 15871` (hung for full timeout).
  - Round 2: `{ exitCode: 1, elapsedMs: 1244, quotaLifted: true, quotaRestored: true, keyDeleted: true }` (immediate clean exit, zero timer hang).

#### [P1-5] `（跑）` `telemetry.ts` cgroup v2 path resolution via `/proc/self/cgroup` — **CLOSED**
- **Location**: `packages/cluster-core/src/telemetry.ts:92-160,287-297`
- **Verification `（跑）`**: Re-ran exact Round 1 bare-metal Linux cgroup v2 probe (`/proc/self/cgroup` = `0::/cmdlauncher.slice`) with 2 busy child CPU burner processes:
  - Round 1: `{ hostCpuPct: 99.8, containerCpuPct: 95.6, containerCpuCores: 3.82 }`.
  - Round 2: `{ selfCgroup: '0::/cmdlauncher.slice', hostCpuPct: 99.8, containerCpuPct: 0.3, containerCpuCores: 0.01 }` (cleanly fell back to `process.cpuUsage()`).
- **Verification `（读）`**: Correctly resolves `/sys/fs/cgroup` under Docker `cgroupns=private` (`/.dockerenv` + `0::/`) and `/sys/fs/cgroup${rel}` under Docker `cgroupns=host` (`0::/dsh-protected.slice/docker-<id>.scope`).

---

### P2 Findings

- **[P2-1] `（跑）` `deploy/setup-cgroups.sh:104-143`** — **CLOSED**: Added `MemoryLow=` (`2816M` protected, `1024M` elastic) and `MemorySwapMax=0`; verified valid with `systemd-analyze verify` (`exit 0`).
- **[P2-2] `（跑）` `deploy/setup-cgroups.sh:27-102`** — **CLOSED**: Replaced lexical glob with `find ... | sort -V` (verified `16vCPU_SORTV_PROT=0-1,2-3`, `ELASTIC=4-5,6-7,8-9,10-11,12-13,14-15` even with offline CPU directory missing `thread_siblings_list`); verified `parse_mem_mib` partial override (`6000M` -> `8346M`, zero overcommit) and explicit overcommit rejection (`8G + 10G` rejected).
- **[P2-3] `（跑）` `apps/control-plane/src/docker-scaler.ts:86,307-360,392-403,476-493`** — **CLOSED**: Verified via mock Docker socket (`REPROBE_6_RESULT`): `Memory < MemoryReservation` omits `MemoryReservation` (`memResvOmitted: true`), `Init: true` inherited (`initInherited: true`), `listEnvDriftedWorkers()` detects `CgroupParent`/`CpusetCpus` drift (`['worker-3']`), and `scaleUpWorker(3)` stops/removes/replaces a running isolation-drifted container (`replacedDriftedRunning: true`).
- **[P2-4] `（跑）` `apps/control-plane/src/resource-coordinator.ts:1130-1137`** — **CLOSED**: Legacy nodes lacking `containerCpuPct` are omitted from `dsh_node_container_cpu_*` families (verified by `tests/elastic-controlplane.test.ts` test #6 + Prometheus 0.0.4 validator).
- **[P2-5] `（读）` `deploy/docker-compose.yml:5-13`** — **CLOSED**: Header comments updated to match actual limits (`4g`, `1843m`, `PG_POOL_MAX=12`, `cpu_shares: 2560`, etc.).
- **[P2-6] `（读）` `benchmarks/cluster-e2e-load.ts:300-309,718-733,983-992,1054-1072,1426`** — **CLOSED**: `steadyStateConcurrencySamples` excludes ramp-up (`elapsedMs >= args.userStaggerMs`) and subtracts `inBackoffSessions`; 5-second `timeSeries` snapshots are recorded and exported in JSON reports.

---

## Minor Non-Blocking Notes (Informational Only)

1. **`（读）` `packages/cluster-core/src/telemetry.ts:98`**: `parseProcSelfCgroupV2Path` returns `'/'` when `!rel.startsWith('/')` before checking `..` segments; harmless because `/proc/self/cgroup` is kernel-generated and always starts with `/`.
2. **`（读）` `benchmarks/cluster-e2e-load.ts:1224-1226`**: `onBackoffDelta(-1)` decrements `inBackoffSessions` without re-evaluating `peakConcurrentSessions` on backoff wakeup (still updated on every slot start/end and 500ms poll).
