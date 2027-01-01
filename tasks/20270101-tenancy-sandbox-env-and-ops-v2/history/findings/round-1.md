# Round-1 Adversarial Review Findings (`20270101-tenancy-sandbox-env-and-ops-v2`)

- **Reviewer**: Independent `self` subagent (`Tenancy Sandbox Ops v2 L2/L3 Reviewer`, conv `0603058ceda5e543e4118a1fdc717575`)
- **Timestamp**: `2027-01-01 11:49 UTC`
- **Verdict**: **BLOCK** (`1 × P0`, `8 × P1`, `6 × P2`) — all P0/P1/P2 scheduled for immediate structural remediation before Round-2 verification.

## Findings Checklist

### P0
- [x] **P0-1 (`packages/sandbox/scripts/bwrap-runner.sh`)**: Host-side (`root`) writes (`printf >`, `ln -s`, `chmod`, `mkdir -p`) inside tenant-writable `$USER_ENV/*` vulnerable to symlink TOCTOU under concurrent executions. **Fix**: Host only ensures non-symlink top-level `$USER_ENV` dir; move all `/opt/user-env/*` scaffolding inside `bwrap` (`--tmpfs / --cap-drop ALL`) with atomic temp-file + `mv`/`ln -snf`.

### P1
- [x] **P1-1 (`packages/sandbox/scripts/bwrap-runner.sh`)**: Concurrent fresh-user `workspace-write` commands race on `ln -s`/`printf >` under `set -eu` -> exit `1`. **Fix**: In-sandbox concurrency-safe atomic scaffolding (`mv -f`/`ln -snf`, tolerating concurrent writers).
- [x] **P1-2 (`apps/worker/src/seams/tenant-bridge-plugin.ts`, `packages/quota/src/index.ts`)**: `agent/turn-stopping` arms uncancelled 10s timer that zeroes `activeTurns` mid-turn on steered turns; >30s pending start desyncs quota; concurrent dual `session.prompt` can roll back sibling prompt. **Fix**: Remove `agent/turn-stopping` timer, clear `cancelFallbackTimers` on any streaming `session/event`, add per-call pending generation token, and add `ensureRootSessionTracked()` called on `turn/start`.
- [x] **P1-3 (`apps/worker/src/user-host-manager.ts`)**: `evict()` vs `acquire()` race during `inst.dispose()` can clobber `owner_fence` and delete Redis route for newly booted host; `reapIdleHosts()` lacks singleflight guard. **Fix**: Add `evicting` barrier map awaited by `acquire()`, guard `deleteUserRoute` by `!this.hosts.has(uid) && !this.booting.has(uid)`, and singleflight `reapIdleHosts()`.
- [x] **P1-4 (`packages/cluster-core/src/redis-bus.ts`)**: `effectiveUsers = max(activeUsers + recent(30s), boundUsers)` double-counts recent assignments on top of 5s heartbeats during scale-out; `redis.eval` throws leak `recordAssignment`. **Fix**: Use `max(activeUsers, boundUsers)` when `boundUsersByNode` is provided (else `6s` window), and wrap `redis.eval` in `try/catch` with `rollbackAssignment`.
- [x] **P1-5 (`apps/sandbox-runner/src/server.ts`, `apps/control-plane/src/ui.ts`, `benchmarks/cluster-e2e-load.ts`)**: OOM/`SIGKILL`/`SIGXCPU` and mid-exec client disconnects misclassified as `exited_nonzero`; `terminateChild` lacks `SIGKILL` escalation; HTTP 429 `rejectedFull` omitted from Ops v2 health/chips and soak `infraHealthPct`. **Fix**: Classify `clientClosed`/`entry.killed` as `'killed'`, `SIGKILL`/`SIGXCPU`/`137`/`126` as `'failed'` + `totalInfraFailed++`, escalate `SIGTERM -> SIGKILL` after 3s, and surface `totalTimedOut` + `totalRejectedFull` in Ops chips & health %.
- [x] **P1-6 (`packages/cluster-core/src/telemetry.ts`, `apps/control-plane/src/server.ts`, `ui.ts`)**: Node table container RAM % uses Node.js parent `nodeRssMb` (~80MB) instead of cgroup v2 `memory.current`, hiding child `bwrap` memory. **Fix**: Read `memory.current` as `containerMemUsedMb` and prefer it in Ops node table.
- [x] **P1-7 (`benchmarks/cluster-e2e-load.ts`)**: Poller reads `cl.summary.totalAgents` (always `undefined`) instead of `cl.summary.totalActiveAgents`. **Fix**: Read `cl.summary.totalActiveAgents`.
- [x] **P1-8 (`benchmarks/cluster-e2e-load.ts`)**: No `SIGINT`/`SIGTERM` graceful cleanup handler; silent `.catch(() => {})` on cleanup; spurious `userInitErrors` on transient 503 fallback. **Fix**: Install `SIGINT`/`SIGTERM` graceful stop triggering `finally`, log cleanup errors explicitly, and only record `userInitErrors` when retries/fallback genuinely fail.

### P2
- [x] **P2-1 (`packages/server-plugin/src/strict-fs-plugin.ts`)**: Include `$USER_ROOT/env` in `resolveUserQuotaRoots` disk quota accounting.
- [x] **P2-2 (`packages/sandbox/scripts/bwrap-runner.sh`)**: Drop `PIP_PREFIX` (rely on PEP 405 venv) and export `VIRTUAL_ENV`/`PIP_*`/`NPM_CONFIG_*` only when `USER_ENV_READY=1`.
- [x] **P2-3 (`deploy/docker-compose.sandbox-vm.yml`)**: Restore `DSH_SANDBOX_NODE_MAX_OLD_SPACE_MB: 256` on `sandbox-light-1` and update stale header comment.
- [x] **P2-4 (`apps/control-plane/src/ui.ts`)**: Set `hasDualSbx = !monNodeId && history.some((p) => p.sandboxHostCpuPct != null)` to avoid duplicate curves when filtering a single sandbox node.
- [x] **P2-5 (`apps/control-plane/src/ui.ts`)**: Use `data-*` + delegated click listener instead of inline `onclick` string interpolation, and announce 120-row truncation in `sbxExecMeta`.
- [x] **P2-6 (`benchmarks/cluster-e2e-load.ts`)**: Support `--user-churn-tasks=N`, default soak `--user-prefix` to `soak_u_` (protecting production `user0..user9`), and wait 5.5s before `sbxCountersAfter` snapshot.
