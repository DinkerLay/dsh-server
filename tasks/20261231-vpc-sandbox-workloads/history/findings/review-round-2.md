# Independent L2 Review Report — Round 2 (`20261231-vpc-sandbox-workloads`)

- **Audit Scope**: Incremental remediation commit `7013f00` (`git diff 827a33f..7013f00`, full range `56a3085..7013f00`)
- **Reviewer Role**: Independent Read-Only L2 Adversarial Review Subagent (`dev-rules-v2.md` E2 / E5 / D7)
- **Verdict**: **`PASS`**
- **Open Blocking / Must-Fix Items**: **0 × P0**, **0 × P1**, **0 × new P2**

> All claims below are tagged strictly with **`（跑）`** (empirically executed and observed) or **`（读）`** (static code/config inspection).

---

## 1. Round-1 Finding Remediation Matrix

| Finding | Severity | Verification Method & Result | Status |
|---|---|---|---|
| **`P0-1`** (`benchmarks/realistic-workloads.ts:1366-1391`) — `data-analytics-telemetry` Turn 1 bash quote bug + Gamma-tail assertion failure | P0 | Rewritten to single-quoted heredoc `python3 - <<'PY' ... PY` with parameterized SQL (`WHERE node = ?`, `params=("worker-2",)`) and rolling-10 mean burst filter (`df["el_p99"].rolling(10).mean() > 180.0`). Python AST verified for both Turn 0 & Turn 1; exact SQLite parameterized query + NumPy `default_rng(42)` rolling-10 check passed empirically (`spike_count: 81, start_tick: 2204, end_tick: 2284`, within `[2190..2220]` and `[2260..2290]`) `（跑）`. *(Full `pandas`/`scipy`/`matplotlib` import runtime remains to be confirmed in VM-2 smoke test inside `dsh-sandbox-heavy:v2`, as those Debian packages are not installed on this devbox.)* | **CLOSED** |
| **`P0-2`** (`benchmarks/mock-llm-server.ts:135-150, 339-360`) — `session-title-first-prompt-llm` bypassed into coding-agent tool calls | P0 | `isAuxiliaryTitlePrompt(body, messages)` now runs unconditionally **before** `parseTbenchTag(messages)`, matching `max_tokens <= 80`, DSH `system` title prompts (verified against both `dsh-session-title-first-prompt-llm` and `dsh-session-title-all-prompts-llm` `（读）`), and `^generate the session title from this json array` in `user` messages. Live probe against `startMockLlmServer` confirmed both `stream=false` (`max_tokens=40`) and `stream=true` (`max_tokens=120`) with embedded `[WORK\|...]` return text-only `finish_reason: "stop"` with zero `tool_calls` and `toolCallsEmitted` unaffected `（跑）`. | **CLOSED** |
| **`P1-1`** (`deploy/docker-compose.app-only.yml:34,41`) — `depends_on: !reset` erased `worker-1`/`worker-2` deps to `null` | P1 | Replaced with `depends_on: !override`. Verified via `docker compose ... config --format json` (Compose v5.8.0) on both VM-1 prod and VM-1 bench overlays: `worker-1.depends_on = {postgres, redis}` (`service_healthy`), `worker-2.depends_on = {postgres, redis, worker-1}` (`service_healthy`), and strictly 7 services (`0` local sandboxes) `（跑）`. | **CLOSED** |
| **`P1-2`** (`benchmarks/realistic-workloads.ts:1447, 1514`) — `find ... \| head -n 20` SIGPIPE (141) under `set -euo pipefail` | P1 | Replaced with SIGPIPE-safe `sed -n "1,20p"` (and `"1,40p"` in `terminal-multistep`). Empirically re-tested on the exact 60-dir × 10-file repro workspace: exited `0` and emitted `SIGPIPE_SAFE_MARKER` `（跑）`. | **CLOSED** |
| **`P1-3`** (`benchmarks/cluster-e2e-load.ts:688-719, 1053`) — detached `rpcWith503Retry('session/prompt')` zombie retries after turn settle | P1 | Added `shouldAbort?: () => boolean` checked before each attempt, immediately after `callDshRpc`, and immediately after `sleepBackoff503`; wired `() => turnState.settled \|\| Boolean(wsFatalError)`. Verified no further RPC attempts or backoff sleeps occur once settled `（读）`. | **CLOSED** |
| **`P1-4`** (`apps/control-plane/src/resource-coordinator.ts`, `deploy/docker-compose.app-only.yml:54-59`, `tests/elastic-controlplane.test.ts:1227-1316`) — Split-VM cross-contamination & per-user slot downgrade | P1 | Added `separateSandboxHost: boolean` (`DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST="true"` in `app-only.yml`), `DSH_AUTOSCALE_SBX_PER_USER_MIN=4` / `MAX=6`, and monotonic `sandboxPerUserBase` (`Math.ceil((min+max)/2)` = `5` in split-VM, `3` in single-VM). Verified via `docker compose config` (`sep="true", min=8, base=12, max=16, puMin=4, puMax=6`) `（跑）` and `tests/elastic-controlplane.test.ts` Test 7 (Cases A/B/C covering VM-2 saturation during VM-1 scale-up, VM-1 contention without clamping VM-2, and simultaneous VM-2 expansion during VM-1 pressure) — 7/7 passed `（跑）`. | **CLOSED** |
| **`P2-1`** (`packages/sandbox/scripts/bwrap-runner.sh:152-155`) — `MPLBACKEND=Agg` & BLAS thread caps inside `bwrap` | P2 | Added `--setenv MPLBACKEND Agg --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 1 --setenv MKL_NUM_THREADS 1`. Empirically executed `bwrap-runner.sh` and confirmed all 4 env vars are present inside the isolated sandbox `（跑）`. | **CLOSED** |
| **`P2-2`** (`deploy/docker-compose.sandbox-vm.yml:23-25, 117`) — `build:` block & configurable `MOCK_LLM_MODEL` | P2 | Verified via `docker compose -f deploy/docker-compose.sandbox-vm.yml --profile bench config --format json` with `DSH_MOCK_LLM_MODEL=custom-model-v2`: `sandbox-heavy-1/2` carry `build: { context, dockerfile: deploy/Dockerfile.sandbox-heavy }` and `mock-llm` resolves `MOCK_LLM_MODEL: custom-model-v2` `（跑）`. | **CLOSED** |
| **`P2-3`** (`apps/worker/src/user-host-manager.ts:513-516, 789-804`, `tests/elastic-dataplane.test.ts:368-580`) — empty env guard, `readyAt`, deeper `beginHttpRequest()` tests | P2 | Guarded empty-string `DSH_REBALANCE_IDLE_GRACE_MS` and refreshed `lastActivityAt = readyAt` after boot `（读）`; `tests/elastic-dataplane.test.ts` now exercises `beginHttpRequest()` double-release idempotency, `reapIdleHosts()`, and `drainAll()` protection — 4/4 passed `（跑）`. | **CLOSED** |
| **`P2-4`** (`benchmarks/cluster-e2e-load.ts:745-755`, `benchmarks/realistic-workloads.ts:548-605, 697, 999-1044`) — `sessionCreateMs`, real `tsc --noEmit`, 3-turn scenarios | P2 | `sessionCreateMs` now captures per-attempt latency (`onAfterAttempt`) `（读）`. Empirically executed all turns of `frontend-ops-dashboard` (3 turns), `frontend-ts-esbuild-widget` (2 turns including `tsc --noEmit --strict` in isolated `/tmp` without `node_modules`), `repo-debug-py-dag` (3 turns), and `repo-debug-cpp-ringbuffer` (2 turns) — every step & golden marker passed `（跑）`. | **CLOSED** |

---

## 2. Full Round-2 Verification Evidence (`（跑）`)

| Verification Command | Result |
|---|---|
| `pnpm run typecheck` | **PASS** (12/13 workspace packages + `tsconfig.test.json`, exit 0) `（跑）` |
| `npx tsc --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --allowImportingTsExtensions --skipLibCheck benchmarks/realistic-workloads.ts benchmarks/mock-llm-server.ts benchmarks/cluster-e2e-load.ts` | **PASS** (exit 0) `（跑）` |
| `npx vitest run --no-file-parallelism tests/elastic-dataplane.test.ts tests/elastic-controlplane.test.ts` | **PASS** (**11/11 tests**, 2/2 files, 14.43s) `（跑）` *(Note: an earlier run without `--no-file-parallelism` executed concurrently with `pnpm run typecheck` hit a transient CPU timing flake on Test 1's 250ms sliding-window check; sequential execution matching `package.json`'s `vitest run --no-file-parallelism` passed cleanly.)* |
| `docker compose config --format json` (VM-1 prod, VM-1 bench, VM-2 prod, VM-2 bench) | **PASS** (all 4 manifests valid; VM-1 has strictly 7 services, valid `depends_on`, Redis VPC-only bind, `separateSandboxHost="true"`, `8/12/16` & `4/6` budgets; VM-2 binds strictly to `DSH_SANDBOX_VPC_IP`) `（跑）` |
| All-108 realistic workloads audit + live execution of 5 custom scenarios (including new Turn 3s & isolated `/tmp` `tsc --noEmit`) | **PASS** (`total: 108`, `threeTurnCount: 2`, `tagErrors: 0`, `markerCollisions: 0`, `unpacedNonStep0: 0`; all locally runnable scenarios & Turn 3s passed `marker=true`; `data-analytics-telemetry` AST + SQLite parameterized query + rolling-10 math passed) `（跑）` |
| `bwrap-runner.sh` live env probe | **PASS** (`MPLBACKEND=Agg`, `OPENBLAS_NUM_THREADS=1`, `OMP_NUM_THREADS=1`, `MKL_NUM_THREADS=1`) `（跑）` |
| `mock-llm-server.ts` live title & Turn-3 probe | **PASS** (`stream=false` & `stream=true` title prompts with `[WORK\|...]` return text-only `stop`; Turn 3 `[WORK\|frontend-ops-dashboard\|...\|2]` routes to step 0 `grep`; `toolCallsEmitted === 1`) `（跑）` |

---

## 3. Invariant & D7 Final Check

- **`VPC-1`**: **PASS** `（跑）` (0 local sandboxes on VM-1, Redis strictly bound to `${DSH_VPC_INTERNAL_IP}`, `worker-1/2` `depends_on` cleanly preserved via `!override`, split-VM coordinator config `separateSandboxHost=true`, `8/12/16` global & `4/6` per-user).
- **`VPC-2`**: **PASS** `（跑）`/`（读）` (VM-2 ports strictly bound to `${DSH_SANDBOX_VPC_IP}`, HMAC auth & per-user `bwrap` workspace jail intact).
- **`VPC-3`**: **PASS** `（跑）`/`（读）` (`Dockerfile.sandbox-heavy` toolchain aligns with `bwrap-runner.sh` allowlist + `SAFE_PATH` + new `MPLBACKEND`/`*BLAS*` env vars; `init: true`, `pids_limit: 512`, `mem_limit: 6g`, `oom_score_adj: 500`, `build:` block present).
- **`VPC-4` (`L-6`)**: **PASS** `（跑）`/`（读）` (`inFlightHttpRequests`, idempotent `beginHttpRequest()`, `rebalanceIdleGraceMs=15_000` with empty-string guard & post-boot `readyAt` refresh, HTTP + WS upgrade `try/finally`, 4/4 dataplane tests pass).
- **`VPC-5`**: **PASS** `（跑）`/`（读）` (5-category 108-scenario realistic suite with 2–3 turns, strict 200 tok/s pacing on all agent code, `P0-1`/`P0-2`/`P1-2`/`P1-3` resolved and verified).
- **`VPC-6`**: **PASS** `（跑）`/`（读）` (VM-2 `mock-llm` isolated under `--profile bench`, dual-VM telemetry split in `cluster-e2e-load.ts`, and split-VM resource coordination isolated in `resource-coordinator.ts` with 7/7 control-plane tests passing).
- **Remaining Operational Verification (Live VM-1 / VM-2 Step 6)**:
  - Build `dsh-sandbox-heavy:v2` on VM-2 and run live smoke test covering `data-analytics-telemetry` (full Debian `python3-pandas`/`python3-scipy`/`python3-matplotlib` imports inside `bwrap`), cross-VM NFS workspace visibility, cross-user isolation, and `iptables`/`DOCKER-USER` `/32` rules before launching the 500-concurrency benchmark.

---

## 4. Verdict

**`PASS`** — All Round 1 P0, P1, and P2 findings are cleanly resolved with zero new regressions found in `827a33f..7013f00`. Cleared for dual-VM VPC deployment, live smoke verification, and 500-concurrency realistic workload benchmarking.
