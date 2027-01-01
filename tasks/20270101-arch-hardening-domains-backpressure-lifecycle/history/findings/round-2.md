# Round-2 Adversarial Review Verdict (`20270101-arch-hardening-domains-backpressure-lifecycle`)

- **Reviewer**: Independent clean-context L2/L3 subagent (`400cf7b25f21b6bf16368fb02c3e50d0`)
- **Round-2 Verdict**: **PASS** (`0 × P0`, `0 × P1`, `2 × P2` minor non-blocking nits)
- **Automated Verification**: `pnpm run build` + `pnpm run typecheck` + strict `benchmarks/cluster-e2e-load.ts` + all 12 test files (`104/104` tests PASS).

## Verification Summary
- `P1-1` [INV-H6]: **RESOLVED** — `ui-trajectory` and `message-feedback` retained in `UserHost`; `deepseek-chat-import`, `action-cards`, `client-ui-action-cards`, `device-hub`, `ui-device-info`, `plugin-inventory` symmetrically disabled in `SharedShell` and `UserHost`.
- `P1-2` + `P2-4` [INV-H3/H4]: **RESOLVED** — Gateway `proxyUpgradeOnce` inspects initial `<=16 KiB` response headers for `503 X-DSH-Reject-Before-Exec: 1` and transparently CAS-reroutes WS Upgrades without suspect-blacklisting the hot Worker; strips internal `x-dsh-reject-*` headers on HTTP & WS external replies; preserves `WORKER_DRAINING` vs `WORKER_MEMORY_PRESSURE`; Worker pushes throttled 1/s immediate heartbeats on `WorkerMemoryPressureError` and clamps `highMemoryPressure` idle TTL `<= 30s`.
- `P1-3` [INV-H5]: **RESOLVED** — `cancelExpiredTurns` prefers `agents.get(sid)?.cancel({ kind: 'user' }, { keepInbox: false })`, arms non-disarmable `forced: true` fallback timers, and `reapIdleHostsInner` exempts active headless HTTP requests (`inFlightHttpRequests > 0`).
- `P1-4` + `P2-1` + `P2-2` [INV-H1]: **RESOLVED** — Per-tier `heavyContentionTicks` & `lightContentionTicks`, unified `reconcileSplitVmHeavySandbox()` across `REGIME 1..4`, `REGIME 3` container-RAM `< 75%` guard, single-VM container-RAM `>= 80%` guard, no step-UP on contention ticks `1..N-1`, and `workerBootLimit` restoration in `REGIME 2.5` & `REGIME 3`.
- `P2-3` [INV-H2]: **RESOLVED** — Remote metrics NX lock TTL raised to `27s`; `insertMetricsSamplesBatch` chunked at 500 rows/query.
- `P2-5` [INV-H6]: **RESOLVED** — `DELETE /api/ops/users/:uid` kills active remote sandboxes before `removeTenantWorkspaceDir`.
- `P2-6` [INV-H7]: **RESOLVED** — `README.md`, `docs/ARCHITECTURE.md`, and both re-rendered PNG diagrams accurately align on `ECONNREFUSED` 5s `suspect` vs `pre-exec 503` exclusion (HTTP + WS Upgrade), `x-dsh-session-hash`, and remote sandbox teardown.

## Post-Review Polish Applied
- Fixed Round-2 non-blocking P2 nit #1 in `apps/gateway/src/server.ts` (`upstream.off('timeout', failBeforeConnect)` on connect & `upstream.off('timeout', onHandshakeAbort)` in `detachHandshakeListeners`).
