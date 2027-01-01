# Round-1 Independent L2/L3 Adversarial Review Findings (`20261231-hotpath-correctness-and-perf`)

- **Reviewer**: Independent `self` subagent (`519fcd8084ff7ca95364a9dab8e58940`)
- **Date**: 2027-01-01
- **Verdict**: `FAIL` — **4 P0 / 8 P1 / 4 P2**

## Summary of Findings to Fix at Root Cause

### P0
- **P0-1**: `PgSessionLogStore.evictLostFences` & `SESSION_FENCE_STALE` leave `pendingBuffers` intact while deleting `activeWriters`/`activeFences`; `flushSession` does not check `activeWriters.has(sessionId)`, causing `heldFence === undefined` to fall through to unfenced SQL write (Red Line #2).
- **P0-2**: `TenantPgStorageBackend.deleteRecord` / `deleteRecords` run outside `flushChain` while `flushPending` loops `while (pending.size > 0)`, allowing a post-delete `putRecord` to flush inside `flushChain` and then be silently wiped by the pending `DELETE`.
- **P0-3**: `DELETE /api/ops/users/:uid` broadcasts `revoke_token`/`kick_user`/`invalidate_user` BEFORE `store.deleteUser(uid)` commits in PG, allowing pre-commit MVCC reads to repopulate 15–20s caches.
- **P0-4**: `apps/control-plane/src/server.ts` never subscribes to `bus.onControl(...)`, leaving revoked admin tokens valid on `/api/ops/*` for up to 15s via `store.authCache`.

### P1
- **P1-1**: `DshServerStore` security caches (`authCache`, `userCache`, `providerKeyCache`) lack generation guards against in-flight DB reads repopulating stale values after invalidation.
- **P1-2**: `PgSessionLogStore.flushSession` uses `if (existing) await existing` instead of `while (this.flushing.has(sessionId))`, allowing concurrent waiters to bypass the active flush barrier.
- **P1-3**: Poison-pill `22*` isolation runs tombstone `executeBatchWrite` outside `try/catch` (dropping remaining batch on transient error) and does not sanitize non-finite/float `tsMs`/`seq`.
- **P1-4**: `TenantPgSessionHandle.flush()` clears `batchTimer` via `drainBuffered()` without rescheduling retry backoff on transient PG failures.
- **P1-5**: `DshServerStore.recordUsage` micro-batching: readers skip `await this.usageFlushChain` when a flush is already in flight (`pendingUsageRows.length === 0`), and a single FK (`23503`) or int4 (`22P02`/`22003`) error rolls back and drops all 99 sibling tenants' usage rows.
- **P1-6**: `QuotaConcurrencyManager`: `bumpCachedUsage` lost during in-flight `getDailyUsage`, `llm-byok-bridge.ts` passes `0` requests while `getDailyUsage` uses `COUNT(*)`, and `getDailyUsageCached` stamps `dayKey` post-query instead of pre-query.
- **P1-7**: `RedisClusterBus` `listLiveNodes` and `stickyRouteCache` lack generation guards so in-flight fetches can repopulate stale snapshots/routes after `drain_node`/`kick_user`/`reroute_user`/`deleteUserRoute`.
- **P1-8**: `TenantPgStorageBackend.close()` sets `unitClosed`/`this.closed` after awaiting flush (TOCTOU), buffers live mutable `value` references across 200ms debounce, and bypasses `flushChain` when `debounceMs === 0`.

### P2
- **P2-1**: `apps/worker/src/self-service-routes.ts` uses fire-and-forget `void bus.publishControl(...)` on BYOK mutations instead of `await`.
- **P2-2**: `sanitizePgJsonString` skips raw unescaped lone surrogates/NUL bytes (and has dead `'\\U'` check); `extractSearchText` slices `.slice(0, 16_000)` AFTER `sanitizePgText` (splitting trailing surrogate pairs).
- **P2-3**: `invalidate_user`/`kick_user` misses `UserHost` instances currently in `this.booting`.
- **P2-4**: `mock-llm` `splitIntoChunks` non-finite `chunkChars`, `QuotaConcurrencyManager.dailyCache` unbounded Map size, stale `cpus: 1.2` comment in `deploy/docker-compose.yml`, and `parse_mem_mib` accepting `0` in `deploy/setup-cgroups.sh`.
