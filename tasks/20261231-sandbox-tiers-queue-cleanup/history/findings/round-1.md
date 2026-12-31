# Independent Adversarial L2 Review — Round 1 Findings (`20261231-sandbox-tiers-queue-cleanup`)

- **Reviewer**: Independent L2 Sandbox-Tier Reviewer (`7990a8f6545ad380045b829f8b62ecf9`)
- **Date**: 2026-12-31
- **Verdict**: `FAIL` (`2 P0`, `6 P1`, `3 P2` — all empirically reproduced)

## Summary of Findings & Planned Resolutions

| ID | Severity | File(s) | Summary | Status |
| :--- | :---: | :--- | :--- | :--- |
| P0-1 | P0 | `dsh-sandbox-proxy.c`, `proxy-client.ts` | No connect/handshake timeout (hangs on stalled candidate #1 instead of failing over) & C proxy ignores `SIGTERM` during handshake `EINTR` | Fixed (C5: Test 7A/7B) |
| P0-2 | P0 | `proxy-client.ts` | Sync `process.exit(code)` truncates 512KB stdout (44.2% loss); single-packet `101+EXIT` leaks listeners & re-resumes stdin; uncaught `Invalid URL` on bare `host:port` | Fixed (C5: Test 7C/7D) |
| P1-1 | P1 | `sandbox-profile.ts`, `sandbox-runner/src/server.ts` | Classifier misses `bs4`/`requests`/`pytz`/`cc`/`c++`/`pip`, path/env-prefixed binaries, and opaque `python3 script.py`; `server.ts` skips `409` check when `spec.profile` omitted | Fixed (C5: Test 8) |
| P1-2 | P1 | `resource-coordinator.ts` | `updateConfig()` drops all 5 `lightSandbox*` fields; shared-host `worker_pressure` expands light upward; `queueWaitP95Ms` contaminates heavy from light; saturated light & light-only contention misreport `balanced`; `lightSandboxTargetPerUser` unclamped | Fixed (C5: Test 10) |
| P1-3 | P1 | `docker-compose.app-only.yml`, `sandbox-runner/src/server.ts` | `app-only.yml` still sets `SBX_BASE_SLOTS=12` (max `16`) overriding VM-2's 10-slot/5G budget; `DSH_SANDBOX_MAX_MEMORY_MB` unforwarded to `bwrap-runner.sh` | Fixed (`app-only.yml`, `server.ts`) |
| P1-4 | P1 | `dsh-sandbox-proxy.c`, `remote-sandbox-plugin.ts` | IPv6 `--host` / `Host:` brackets broken; comma+space tokens & invalid ports not handled; `HTTP/1.1 101` delimiter missing; `X-Dsh-Retryable` case-sensitive substring bug | Fixed (C5: Test 7E/7F, Test 9) |
| P1-5 | P1 | `remote-sandbox-plugin.ts` | Fail-closed parity broken when Redis has 0 sandboxes; `s.sandboxProfile ?? 'heavy'` ignores `metadata.sandboxProfile`; blank `sandboxPoolUrl` crashes | Fixed (C5: Test 9) |
| P1-6 | P1 | `user-host-manager.ts`, `llm-byok-bridge.ts`, `cluster-e2e-load.ts`, `board.md` | Leftover `'tbench-replay-v1'` fallback instead of `'mock-llm-v1'`, dead `shuffleWithRng` & legacy `MockHealth` fields | Fixed (`mock-llm-v1` parity) |
| P2-1 | P2 | `packages/quota/src/index.ts` | `updateLimits` rejects `maxQueuedGlobal=0` & `queueTimeoutMs<1000` (unified to `>=100`ms preserving `elastic-contracts.test.ts` `50`ms rejection); `drain()` aborts on empty `userId` (`!uid`) | Fixed (C5: Test 8) |
| P2-2 | P2 | `redis-bus.ts`, `ui.ts`, `control-plane/src/server.ts`, `resource-coordinator.ts` | `summarizeSandboxPools` `NaN` propagation & clamps `maxQueued=0` to `1`; `ui.ts` renders `0` as `-`; `/api/ops/autoscale/sandbox-limits` omits `sandboxProfile`; Prometheus omits `profile` label | Fixed (C5: Test 8, Test 10) |
| P2-3 | P2 | `tests/sandbox-tiers-queue.test.ts` | Convert all P0/P1/P2 repros into permanent C5 regression assertions | Fixed (Tests 3, 7–10) |
