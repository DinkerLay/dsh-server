# Independent L2 Review Report — Round 1 (`20261231-vpc-sandbox-workloads`)

- **Audit Scope**: `56a3085..827a33f` (`892f706`, `6248eaf`, `827a33f`) — 13 files (`+2833 / -141`)
- **Reviewer Role**: Independent Read-Only L2 Adversarial Review Subagent (`dev-rules-v2.md` E2 / D7)
- **Verdict**: **`CHANGES_REQUESTED`**
- **Blocking / Must-Fix Summary**: **2 × P0 (Blocking)**, **4 × P1 (Must Fix Before Deploy)**, **4 × P2 (Nice-to-Have)**

> All claims below are tagged strictly with **`（跑）`** (empirically executed and observed) or **`（读）`** (static code/config inspection).

---

## 1. Verification Commands Executed (`（跑）`)

| Check | Command | Result |
|---|---|---|
| Repo typecheck | `pnpm run typecheck` | **PASS** (12/13 workspace packages + `tsconfig.test.json`, exit 0) `（跑）` |
| Benchmarks strict TS | `npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --allowImportingTsExtensions --skipLibCheck benchmarks/realistic-workloads.ts benchmarks/mock-llm-server.ts benchmarks/cluster-e2e-load.ts` | **PASS** (exit 0) `（跑）` |
| L-6 / Data-plane tests | `npx vitest run tests/elastic-dataplane.test.ts` | **PASS** (4/4 tests, 10.08s) `（跑）` |
| Compose config (VM-1 prod) | `docker compose -p deploy -f deploy/docker-compose.yml -f deploy/docker-compose.isolation.yml -f deploy/docker-compose.app-only.yml --profile tls config --format json` | **SCHEMA PASS, SEMANTIC FAIL** — `worker-1.depends_on: null`, `worker-2.depends_on: null` (`P1-1`) `（跑）` |
| Compose config (VM-1 bench) | `docker compose -p deploy -f deploy/docker-compose.yml -f deploy/docker-compose.isolation.yml -f deploy/docker-compose.app-only.yml -f deploy/docker-compose.bench.vpc.yml --profile tls config --format json` | **SCHEMA PASS, SEMANTIC FAIL** — same `depends_on: null` (`P1-1`); ports & `DSH_SERVER_TRUSTED_HOSTS` merge OK `（跑）` |
| Compose config (VM-2 prod & bench) | `docker compose -p dsh-sandbox -f deploy/docker-compose.sandbox-vm.yml [--profile bench] config` | **PASS** (ports bound strictly to `10.168.0.10`, `init: true`, `mem_limit: 6g`, `pids_limit: 512`, `oom_score_adj: 500`) `（跑）` |
| Compose `!override` fix probe | `sed 's/depends_on: !reset/depends_on: !override/g' deploy/docker-compose.app-only.yml \| docker compose ... -f - config --format json` | **CONFIRMED FIX** — restores `worker-1 -> {postgres, redis}` and `worker-2 -> {postgres, redis, worker-1}` `（跑）` |
| All 108 realistic workloads audit | `tsx` probe over `REALISTIC_WORKLOADS` (`[WORK\|...]` regex round-trip, `REALISTIC_MAP` lookup, duplicate IDs, marker uniqueness, `paceArgs`, bash quote check) | **FOUND `P0-1`** (`data-analytics-telemetry#T1[1]` raw `'` inside `python3 -c '...'`); 0 tag errors, 0 duplicate IDs, 0 unpaced non-step-0 `（跑）` |
| Empirical execution of 5 custom scenarios | `tsx` runner executing `write`/`read`/`edit`/`grep`/`bash` steps in `/tmp/rw-audit-*` | **4/5 PASS** (`frontend-ops-dashboard`, `frontend-ts-esbuild-widget`, `repo-debug-py-dag`, `repo-debug-cpp-ringbuffer`); **`data-analytics-telemetry` Turn 1 CRASHED** on SQLite quoting (`P0-1`, `sqlite3.OperationalError: no such column: worker`) and NumPy RNG math (`P0-1`, `start_tick=162`, `end_tick=4059`) `（跑）` |
| `coding-multiturn` Turn 1 SIGPIPE probe | `bash -c 'set -euo pipefail && find . -maxdepth 2 -type f \| head -n 20 && echo MARKER'` in 60-dir × 10-file workspace | **REPRODUCED `P1-2`** — exited `141` (`SIGPIPE`), `MARKER` never printed `（跑）` |
| `mock-llm-server` live probe | `startMockLlmServer` + exact `@deepseek-ai/dsh-session-title-first-prompt-llm` payload & multi-turn Turn 0/Turn 1 | **REPRODUCED `P0-2`** — title request returned `finish_reason: "tool_calls"` (`write index.html`); Turn 0 → Turn 1 routing OK `（跑）` |
| Docker UID-0 `prlimit --nproc` check | `docker run --rm --cap-add SYS_ADMIN ... debian:bookworm-slim` with `setpriv --inh-caps=-all ... prlimit --nproc=10` | **VERIFIED SAFE** — Linux exempts `INIT_USER` (UID 0) from `RLIMIT_NPROC`, leaving container cgroup `pids_limit: 512` as the active cap `（跑）` |

---

## 2. Findings

### P0 — Blocking (Must Fix Before Any Deployment or Benchmark)

#### `P0-1` (`VPC-5`): `data-analytics-telemetry` Turn 1 has TWO independent 100%-deterministic crashes (bash single-quote bug + Gamma-tail `AssertionError`) `（跑）`
- **File**: `benchmarks/realistic-workloads.ts:1261-1277`
- **Defect A — Bash single-quote termination (line 1265)**:
  ```ts
  `python3 -c '
  ...
  df = pd.read_sql_query("SELECT ts, el_p99, cpu_pct FROM samples WHERE node = \x27worker-2\x27 ORDER BY ts", conn)
  ```
  In TypeScript template literals, `\x27` evaluates to a literal single quote `'`. Inside bash's single-quoted `python3 -c '...'` string, `'worker-2'` closes and reopens the single-quoted literal, stripping the quotes so Python executes `WHERE node = worker-2`. SQLite parses `worker-2` as column `worker` minus `2` and **crashes 100% of the time**:
  ```
  sqlite3.OperationalError: no such column: worker
  ```
  Empirically reproduced against the exact generated command string (`（跑）`).
- **Defect B — Deterministic Gamma tail assertion failure (lines 1267 & 1277)**:
  Even after fixing Defect A, `analyze.py` generates `worker-2` baseline latencies from `Gamma(shape=3.0, scale=16.0)` across 5,000 samples (`np.random.default_rng(42)`), where $P(X > 180) \approx 0.00098$ (~4.8 expected non-spike outliers). Running the exact NumPy RNG code from lines 1152–1163 empirically produces (`（跑）`):
  ```
  worker-2: anomalies(z>3.5)=81, spike_count(>180)=87, start_tick=162, end_tick=4059
  Non-spike >180 ticks: [162, 1444, 1689, 1727, 2454, 2636, 4059]
  Assertion (2190 <= start <= 2220 and 2260 <= end <= 2290): False
  ```
  Because `spike["ts"].min()` is `162` and `spike["ts"].max()` is `4059`, line 1277 fails with `AssertionError` 100% of the time!
- **Impact**: `data-analytics` has only 1 scenario carrying **15%** weight in `--workload=realistic`, guaranteeing a ~15% session failure rate across the entire 500-concurrency benchmark.
- **Required Fix**:
  1. Replace `python3 -c '...'` with a single-quoted heredoc `python3 - <<'PY' ... PY` and use parameterized SQL: `pd.read_sql_query("SELECT ts, el_p99, cpu_pct FROM samples WHERE node = ? ORDER BY ts", conn, params=("worker-2",))`.
  2. Detect the sustained burst window via a rolling mean (e.g., `roll = df["el_p99"].rolling(10).mean(); spike = df[roll > 180.0]` — empirically verified `（跑）` to yield `count=81, start_tick=2204, end_tick=2284`, or `df[df["el_p99"] > 250.0]` yielding `count=79, start_tick=2200, end_tick=2279`), which is immune to single-tick Gamma tail outliers.
  3. Note also: `analyze.py` passed Python AST parsing (`（跑）`), and Turn 0 `z > 3.5` yielded `anomalies=81 >= 40` (`（跑）`); full runtime execution with `pandas`/`scipy`/`matplotlib` must still be verified on VM-2 where those Debian packages are installed.

#### `P0-2` (`VPC-5`): `mock-llm-server.ts` fails to intercept DSH's `session-title-first-prompt-llm` auxiliary calls when the prompt contains `[WORK|...]` / `[BENCH|...]`, streaming full 200 tok/s tool calls into background auto-titling `（跑）`
- **File**: `benchmarks/mock-llm-server.ts:135-140, 329-348`
- **Root Cause**:
  In DSH (`@deepseek-ai/dsh-session-title-first-prompt-llm/lib/index.js:52-55`, `（读）`), the auto-titler wraps the user's first prompt verbatim inside a JSON array:
  ```
  Generate the session title from this JSON array of human messages:
  ["[WORK|frontend-ops-dashboard|abcd1234|user0|0]\nBuild a complete standalone ..."]
  ```
  with system prompt `"Create a concise title for an AI coding-assistant session..."` and a small `max_tokens`.
  In `benchmarks/mock-llm-server.ts:329-332`:
  ```ts
  const tag = parseTbenchTag(messages)

  // 1. Background session auto-titling calls stay fast and lightweight
  if (!tag && isAuxiliaryTitlePrompt(body, messages)) {
  ```
  Because `parseTbenchTag` finds `[WORK|...]` inside the JSON array, `!tag` is `false` and the request falls straight into the coding-agent tool-call branch!
- **Proof (`（跑）`)**: Sending the exact DSH `session-title-first-prompt-llm` request to `startMockLlmServer` returned:
  ```
  SESSION-TITLE RESPONSE finish_reason: tool_calls has_tool_calls: true content: Creating the interactive Cluster Operations Dashboard in `rw_frontend_ops_dashboard_abcd1234/index.html`.
  ```
- **Impact**:
  1. Every single session's background auto-title call triggers a fake Step-0 `tool_calls` SSE stream (for `frontend-ops-dashboard`, streaming 7,326 bytes of HTML at 200 tok/s for ~10s!), then fails inside DSH's `titleFromResponse()` (`Error: session-title-llm: title output must contain text only`).
  2. At 500 concurrency, this spawns up to 500 extra concurrent SSE streams on VM-2 `mock-llm`, distorting `peakActiveStreams`, `requestsTotal`, `toolCallsEmitted`, and `completionTokens` (and potentially masking real LLM throughput metrics).
- **Required Fix**:
  Check `isAuxiliaryTitlePrompt(body, messages)` **before** `!tag` (i.e., `if (isAuxiliaryTitlePrompt(body, messages))` unconditionally), and tighten `isAuxiliaryTitlePrompt` so it matches `(typeof maxTok === 'number' && maxTok <= 80)` OR DSH's specific title-generation prompt signatures (`Create a concise title for an AI coding-assistant session`, `Generate the session title from this JSON array`, `generate a (concise |short )?title`) rather than a loose substring `session title` that could appear in ordinary user prompts.

---

### P1 — Must Fix Before Deploy

#### `P1-1` (`VPC-1`): `deploy/docker-compose.app-only.yml` uses `depends_on: !reset`, erasing `worker-1`/`worker-2` dependencies to `null` `（跑）`
- **File**: `deploy/docker-compose.app-only.yml:33-47`
- **Proof (`（跑）`)**: Running `docker compose ... config --format json` (Docker Compose v5.8.0) on both VM-1 prod and VM-1 bench overlays evaluates:
  ```json
  "worker1_deps": null,
  "worker2_deps": null
  ```
  Per the Compose Specification, `!reset` discards the attribute completely (ignoring the indented `postgres`/`redis`/`worker-1` keys). The replacement tag is **`!override`**. Testing `sed 's/depends_on: !reset/depends_on: !override/g'` via stdin verified (`（跑）`) that `worker-1` depends on `{postgres, redis}` (`service_healthy`) and `worker-2` depends on `{postgres, redis, worker-1}` (`service_healthy`), cleanly removing ONLY `sandbox-1`.
- **Impact**: On VM-1 cold start or reboot, `worker-1` and `worker-2` launch immediately alongside unready `postgres`/`redis`, causing startup crash-loops and simultaneous migration races between `worker-1` and `worker-2`.
- **Required Fix**: Change `depends_on: !reset` to `depends_on: !override` on lines 34 and 41.

#### `P1-2` (`VPC-5`): `coding-multiturn` Turn 1 fails with `SIGPIPE` (exit 141) under `set -euo pipefail` once workspace files accumulate `（跑）`
- **File**: `benchmarks/realistic-workloads.ts:1404`
- **Code**:
  ```ts
  command: `set -euo pipefail && find . -maxdepth 2 -type f | head -n 20 && echo "${marker}"`,
  ```
- **Proof (`（跑）`)**: Executed in a temp directory with 60 task subdirs × 10 files (representative of a user's persistent `workspace/default` shared across concurrent sessions and tasks): `head -n 20` exits early, `find` receives `SIGPIPE` (141), `pipefail` fails the pipeline, and `echo "${marker}"` never runs (`exit=141`).
- **Required Fix**: Use `find . -maxdepth 2 -type f | sed -n '1,20p'` (drains stdin cleanly without SIGPIPE) or `(find . -maxdepth 2 -type f || true) | head -n 20`.

#### `P1-3` (`VPC-5`): `runRealisticMultiTurnSession` detached `rpcWith503Retry('session/prompt')` does not abort when `turnState.settled` becomes `true`, leaking zombie retries and corrupting `inBackoffSessions` `（读）`
- **File**: `benchmarks/cluster-e2e-load.ts:688-704, 1013-1048`
- **Root Cause**: Unlike `runSingleSessionTask` (lines 518 & 528), `runRealisticMultiTurnSession` starts `rpcWith503Retry('session/prompt', ...)` inside an unawaited `void (async () => { ... })()` without passing an abort check. If the WebSocket drops or `turnTimer` fires while `rpcWith503Retry` is inside `sleepBackoff503`, `runRealisticMultiTurnSession` finishes, closes the WS, and decrements `liveConcurrentSessions`, while the orphaned retry loop continues sending up to 6 `session/prompt` HTTP RPCs and mutating `inBackoffSessions` / `totalGateway503Events` for ~30s afterward (even overlapping with post-run cleanup).
- **Required Fix**: Add `shouldAbort?: () => boolean` to `rpcWith503Retry` (checking before each attempt, before sleeping, and immediately after `sleepBackoff503`), passing `() => turnState.settled || Boolean(wsFatalError)`.

#### `P1-4` (`VPC-1` / `VPC-6`): Split-VM Control Plane autoscaler misattributes VM-2 CPU/RAM pressure to VM-1 and downgrades VM-2 per-user sandbox slots `（读）`
- **Files**: `deploy/docker-compose.app-only.yml:51-55`, `deploy/docker-compose.sandbox-vm.yml:62,86`, `apps/control-plane/src/resource-coordinator.ts:45-58, 178-179, 260, 287, 337, 350`
- **Details**:
  1. `docker-compose.sandbox-vm.yml` configures `DSH_SANDBOX_MAX_CONCURRENT_PER_USER=6`, while `docker-compose.app-only.yml` only overrides `DSH_AUTOSCALE_SBX_{MIN,BASE,MAX}_SLOTS=8/12/16` and leaves `DSH_AUTOSCALE_SBX_PER_USER_MIN/MAX` at single-VM defaults (`2/4`). The first coordinator `set_sandbox_limits` tick immediately cuts VM-2 per-user concurrency from `6` to `2..4`.
  2. In `apps/control-plane/src/resource-coordinator.ts:178-179`, `hostCpuPct` and `hostMemPct` take `Math.max(...)` across **all** nodes (both VM-1 workers/gateway and VM-2 sandboxes). During the 500-concurrency dual-VM benchmark (`VPC-6`), VM-2 runs heavy `g++`/`python`/`esbuild` sandboxes **plus** `mock-llm` **plus** the load driver. As soon as VM-2 hits `cpuPct >= 82%` or `memPct >= 75–80%`, `evaluateResourcePolicy` enters `contention`, clamps VM-1 `workerBootLimit=1`, and **blocks VM-1 Worker scale-up (`worker-3..5`)** via `hostMemPct < 75` / `< 78` even when VM-1 itself has plenty of spare CPU and RAM!
- **Required Fix**:
  1. Add `DSH_AUTOSCALE_SBX_PER_USER_MIN: ${DSH_AUTOSCALE_SBX_PER_USER_MIN:-4}` and `DSH_AUTOSCALE_SBX_PER_USER_MAX: ${DSH_AUTOSCALE_SBX_PER_USER_MAX:-6}` to `deploy/docker-compose.app-only.yml`.
  2. In `resource-coordinator.ts`, separate App-host (`workers`/`gateway`/`control-plane`) CPU/RAM from remote Sandbox-host CPU/RAM when sandboxes run on a distinct host (or gate `workerBootLimit` / `canScaleUp` strictly on App-host CPU/RAM so VM-2 load never blocks VM-1 worker scaling).

---

### P2 — Nice-to-Have / Non-Blocking

1. **`P2-1` (`VPC-3`) — Dead `ENV MPLBACKEND=Agg` in `deploy/Dockerfile.sandbox-heavy:58` & OpenBLAS thread oversubscription (`（读）`)**:
   - `apps/sandbox-runner/src/server.ts:505-514` passes a fixed allowlisted `env` to `bwrap-runner.sh`, and `bwrap-runner.sh:144` passes `--clearenv`. Thus `ENV MPLBACKEND=Agg` in `Dockerfile.sandbox-heavy` is never visible inside `bwrap` (`analyze.py` survives because line 1149 calls `matplotlib.use("Agg")`). Additionally, under 12–16 concurrent `numpy`/`scipy` sandboxes on 8-vCPU VM-2, unset `OPENBLAS_NUM_THREADS`/`OMP_NUM_THREADS` lets each Python process spawn 8 OpenBLAS threads (96–128 threads fighting for 8 vCPUs). Consider passing `--setenv MPLBACKEND Agg --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 1` in `bwrap-runner.sh`.
2. **`P2-2` (`VPC-3`) — `deploy/docker-compose.sandbox-vm.yml` build & model-env consistency (`（读）`)**:
   - `x-sandbox-heavy-common` declares `image: dsh-sandbox-heavy:v2` with no `build:` section (`context: ..`, `dockerfile: deploy/Dockerfile.sandbox-heavy`), so `docker compose build` won't build the image automatically.
   - `mock-llm` line 114 hardcodes `MOCK_LLM_MODEL: tbench-replay-v1` instead of `${DSH_MOCK_LLM_MODEL:-tbench-replay-v1}` (unlike `docker-compose.bench.yml`).
3. **`P2-3` (`VPC-4`) — Minor edge cases and unit test coverage depth in `UserHostManager` (`（读）`)**:
   - `apps/worker/src/user-host-manager.ts:513`: if `DSH_REBALANCE_IDLE_GRACE_MS=""` (empty string), `Number("")` yields `0` and silently disables the 15s grace period instead of falling back to `15_000`.
   - `apps/worker/src/user-host-manager.ts:660` vs `800`: `lastActivityAt` is initialized *before* `await boot(...)` and the up-to-10s service readiness wait rather than refreshed when `inst` is inserted into `this.hosts` (`createdAt: Date.now()`).
   - `tests/elastic-dataplane.test.ts:447-448`: tests `inFlightHttpRequests` by mutating a raw property on the mock `UserHostInstance` rather than exercising `beginHttpRequest()` double-release idempotency, `drainAll()` waiting on `inFlightHttpRequests > 0`, and `reapIdleHosts()` skipping `inFlightHttpRequests > 0`.
4. **`P2-4` (`VPC-5`) — Benchmark metric & prompt polish (`（读）`)**:
   - `benchmarks/cluster-e2e-load.ts:729-733`: `sessionCreateMs` in `runRealisticMultiTurnSession` includes 503 backoff sleep time (unlike `runSingleSessionTask:352-356`, which measures the final RPC attempt).
   - `benchmarks/realistic-workloads.ts:563,639`: `frontend-ts-esbuild-widget` Turn 0 prompt requests `tsc --noEmit`, while `buildSteps` only runs `esbuild` (adding `tsc --noEmit` would also smoke-test global `typescript` inside `Dockerfile.sandbox-heavy`). Also, all 108 realistic scenarios currently have 2 turns (`plan.md` specifies 2–3 turns; within range, though 0 scenarios have 3 turns).

---

## 3. Invariant & D7 Checklist Matrix

| Invariant / D7 Item | Status | Evidence |
|---|---|---|
| **`VPC-1`** (App-only VM-1, 0 local sandboxes, Redis VPC bind, no `sandbox-1` dep, 8/12/16 slots) | **FAIL (`P1-1`, `P1-4`)** | 7 services & Redis `${DSH_VPC_INTERNAL_IP}` bind verified `（跑）`; `depends_on: !reset` erased `postgres`/`redis`/`worker-1` deps to `null` `（跑）`; coordinator per-user & split-VM pressure mismatch `（读）`. |
| **`VPC-2`** (VM-2 VPC-only binds, HMAC auth, shared workspace isolation) | **PASS** | `sandbox-heavy-1/2` & `mock-llm` bind strictly `${DSH_SANDBOX_VPC_IP:?...}` `（跑）`; `sandbox-runner` enforces HMAC + `assertPathInsideRoot` + `bwrap-runner.sh` allowlist `（读）`. |
| **`VPC-3`** (Heavy toolchain + `bwrap-runner.sh` compatibility, `init/pids/mem/oom`) | **PASS (with `P2-1`, `P2-2`)** | Global `pnpm`/`tsc`/`esbuild`/`vite` under `/usr/local/bin` and Debian Python/C++ under `/usr` match `bwrap-runner.sh` `--ro-bind /usr` + `SAFE_PATH` `（读）`; `init: true`, `pids_limit: 512`, `mem_limit: 6g`, `oom_score_adj: 500` verified `（跑）`; UID-0 `prlimit --nproc` kernel behavior verified in Docker `（跑）`. |
| **`VPC-4` (`L-6`)** (`inFlightHttpRequests`, `rebalanceIdleGraceMs`, HTTP + WS upgrade wrap) | **PASS (with `P2-3`)** | No ref-count leak in `server.ts` HTTP/WS `try/finally`; `dsh-api-gateway` `mux.handleUpgrade` returns synchronously after handshake so `drainAll` Phase 2 is unaffected `（读）`; `evict` TOCTOU-safe & NaN-safe `（读）`; `vitest` 4/4 passed `（跑）`. |
| **`VPC-5`** (Realistic multi-turn suite, strict 200 tok/s pacing, `mock-llm`, `cluster-e2e-load`, `bench.vpc.yml`) | **FAIL (`P0-1`, `P0-2`, `P1-2`, `P1-3`)** | `paceArgs` audit passed (0 unpaced agent-code steps) `（跑）`; `bench.vpc.yml` `DSH_SERVER_TRUSTED_HOSTS` merge & autoscaler env inheritance verified `（跑）`/`（读）`; 4/5 custom scenarios passed empirically `（跑）`; **`data-analytics-telemetry` Turn 1**, **`mock-llm` session-title bypass**, **`coding-multiturn` SIGPIPE**, and **`rpcWith503Retry` zombie loop** require fixes before live run. |
| **`VPC-6`** (Dual-VM zero-pollution benchmark architecture) | **PARTIAL (`P1-4`)** | `mock-llm` cleanly isolated to VM-2 `--profile bench` `（跑）`; `cluster-e2e-load.ts` cleanly splits `appHost` vs `sandboxHost` telemetry `（读）`; `resource-coordinator.ts` still mixes VM-2 CPU/RAM into VM-1 Worker scaling gates (`P1-4`) `（读）`. |
| **D7 ⓪..⑥** (Architecture removal, real integration, types, single truth, failure paths, decomposition, honest evidence) | **CHANGES_REQUESTED** | `pnpm typecheck` + `tsc --strict` + `vitest` green `（跑）`; local sandboxes cleanly profile-gated on VM-1 `（跑）`; failure-path & runtime audits uncovered `P0-1`, `P0-2`, `P1-1..P1-4` above. |

---

## 4. Verdict

**`CHANGES_REQUESTED`**

Fix **`P0-1`**, **`P0-2`**, **`P1-1`**, **`P1-2`**, **`P1-3`**, and **`P1-4`** (and add C5 regression tests / probes for `P0-1`, `P0-2`, `P1-1`, and `P1-2` per `dev-rules-v2.md` C5), then resubmit for Round 2 review before deploying to VM-1 / VM-2 and running the 500-concurrency benchmark.
