# Round-2 Adversarial Re-Verification Findings (`20270101-tenancy-sandbox-env-and-ops-v2`)

- **Reviewer**: Independent `self` subagent (`Tenancy Sandbox Ops v2 L2/L3 Reviewer`, conv `0603058ceda5e543e4118a1fdc717575`)
- **Timestamp**: `2027-01-01 12:02 UTC`
- **Status**: `0 × P0`, `4 × P1` found and immediately fixed:
  - [x] **R2-P1-1 (`packages/sandbox/scripts/bwrap-runner.sh`)**: Replaced `$$` (always `2` inside `bwrap --unshare-pid`) with `mktemp` temp files + `exec -- "$@"` in `IN_SANDBOX_ENV_INIT`.
  - [x] **R2-P1-2 (`apps/worker/src/user-host-manager.ts`)**: Added `acquireWaiters` map around the `evicting` barrier so idle eviction preserves the Redis sticky route when a live `acquire()` arrives mid-dispose.
  - [x] **R2-P1-3 (`apps/worker/src/seams/tenant-bridge-plugin.ts`)**: Added `admittedRootSessions` set (cleared on `session/disposed` & `releaseAllActiveTurns`) so subagent `turn/start` events never insert child sessions into `userRootSessions`.
  - [x] **R2-P1-4 (`packages/cluster-core/src/redis-bus.ts`, `apps/control-plane/src/ui.ts`, `benchmarks/cluster-e2e-load.ts`)**: Exposed top-level `totalTimedOut` & `totalRejectedFull` on `SandboxPoolsSummary` and fixed `sbxInfraBad = totalInfraFailed + totalRejectedFull` (preventing queue-timeout double-counting).
