# Round-1 Adversarial Review Findings (`20270101-arch-hardening-domains-backpressure-lifecycle`)

- **Reviewer**: Independent clean-context L2/L3 subagent (`400cf7b25f21b6bf16368fb02c3e50d0`)
- **Round-1 Verdict**: **FAIL** (`0 × P0`, `4 × P1`, `6 × P2`)

## P1 Findings (Mandatory Fixes)
1. **`P1-1` [INV-H6] (`apps/worker/src/user-host-manager.ts`)**: `buildUserHostPatches` disabled server-side RPC/stream plugins `ui-trajectory` (`toolResults/watch`), `message-feedback` (`messageFeedback.*`), and `deepseek-chat-import` while their browser UI bundles remained enabled in `SharedShell`.
2. **`P1-2` [INV-H3 + INV-H4] (`apps/gateway/src/server.ts`)**: `proxyUpgradeOnce` resolved immediately on TCP `connect` and piped raw bytes without inspecting `HTTP/1.1 503` + `X-DSH-Reject-Before-Exec: 1`, trapping newly connected WS clients on hot/draining Workers instead of CAS-rerouting to a healthy Worker.
3. **`P1-3` [INV-H5] (`apps/worker/src/seams/tenant-bridge-plugin.ts`, `apps/worker/src/user-host-manager.ts`)**: `cancelExpiredTurns` armed a non-forced `cancelFallbackTimers` entry that ANY streaming `session/event` frame cleared, used `keepInbox: true`, and `reapIdleHostsInner` treated active headless HTTP turns (`inFlightHttpRequests > 0` or recent HTTP polling) as disconnected orphans.
4. **`P1-4` [INV-H1] (`apps/control-plane/src/resource-coordinator.ts`)**: (a) `REGIME 4` failed to recover clamped heavy slots when `heavyRunning > 0`; (b) `REGIME 3` missed `heavyMaxContainerMemPct < 75` and single-VM ignored sandbox container RAM; (c) idle-base branches stepped UP during ticks 1–2 of 95% VM-2 contention.

## P2 Findings (Hardening & Polish)
1. **`P2-1` [INV-H1]**: `workerBootLimit` stayed stuck at `1` during `REGIME 2.5` and `REGIME 3` even when AppVM returned calm.
2. **`P2-2` [INV-H1]**: Shared `sandboxContentionTicks` allowed cross-tier hysteresis bleed between `light` and `heavy` pools.
3. **`P2-3` [INV-H2]**: Control Plane remote-metrics lock TTL `20s < 30s` interval; `insertMetricsSamplesBatch` unchunked.
4. **`P2-4` [INV-H3]**: Trigger throttled heartbeat push on `WorkerMemoryPressureError`; clamp `highMemoryPressure` TTL `<= 30s`; strip internal `x-dsh-reject-before-exec` header before external response; preserve `WORKER_DRAINING` vs `WORKER_MEMORY_PRESSURE` fallback code.
5. **`P2-5` [INV-H6]**: Kill active remote sandboxes for deleted user before `removeTenantWorkspaceDir`.
6. **`P2-6` [INV-H7]**: Align docs & diagrams on `pre-exec 503` (no 5s suspect blacklist; only route-cache invalidation + exclusion) and `x-dsh-session-hash` header name.
