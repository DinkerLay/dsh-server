# `dsh-server` v2 Distributed Architecture & Security Contract

> Horizontally scalable, multi-domain hardened multi-user Web Server & standalone Control Plane built on **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** with zero upstream fork.

![DSH Server v2 Architecture Overview](images/architecture-overview.png)

---

## 1. Multi-Domain Distributed Topology

In v1, all tenants shared one process-global Cordis context, requiring fragile outer monkey-patches (`stream-guard` frame filtering, workspace-path owner reverse-lookup, local `workspace.json` + local SQLite FTS, and `bwrap` privileges inside the main server process).

**`dsh-server` v2** eliminates every single-machine assumption by splitting the cluster into **four horizontally scalable service roles** across **two physical fault domains** (or three Linux systemd `cgroup v2` slices on a single host):

- **App / Control / Storage Domain (VM-1)**: Runs `Caddy`, `Gateway`, `Control Plane`, `Redis 7`, `PostgreSQL 16`, and pure zero-privilege `Worker` nodes. With `deploy/docker-compose.isolation.yml` + `deploy/setup-cgroups.sh`:
  - `dsh-protected.slice` (Physical Core 0, `CPUWeight=800`, `MemoryMax=2.5 GiB`, `oom_score_adj=-800`): `gateway`, `control-plane`, `redis`, `caddy`.
  - `dsh-db.slice` (Separate `MemoryMax=2.2 GiB`, `oom_score_adj=-800`): `postgres` (isolating DB cache churn from Gateway/Redis).
  - `dsh-elastic.slice` (Dedicated Worker cores, `CPUWeight=100`, `MemoryMax=9.3 GiB`): `worker-1/2` + autoscaled `worker-3..N` (automatically inheriting `cgroup_parent`, `cpuset`, and `MALLOC_ARENA_MAX=2`).
- **Air-Gapped Sandbox Compute Domain (VM-2, `deploy/docker-compose.sandbox-vm.yml`)**: Runs the Dual-Tier Unified Sandbox Fleet (`sandbox-light-1`, `sandbox-heavy-1`, `sandbox-heavy-2`) on an isolated VPC-internal host with **zero public egress** and **zero `DATABASE_URL` credentials**. Sandboxes connect strictly to VM-1's VPC-bound Redis `:6379` (protected by `DOCKER-USER` iptables) and mount `/var/lib/dsh-server` over VPC-internal NFSv4.2.

### Four Service Roles

1. **`apps/gateway` (Layer 1 — Stateless Container-RAM-Aware Sticky Gateway)**
   - Validates browser Cookie / Bearer tokens (short local cache + instant cross-node invalidation via Redis Pub/Sub `revoke_token` / `kick_user`).
   - Strictly validates HTTP & WebSocket Upgrade request targets as `origin-form` (`parseOriginFormRequestTarget()`), rejecting `//host`, absolute-form URLs, backslashes, and CR/LF smuggling.
   - Strips ALL inbound `x-dsh-*` headers from untrusted clients and signs verified internal identity headers (`x-dsh-user-id`, `x-dsh-username`, `x-dsh-user-role`, `x-dsh-session-id`, `x-dsh-session-hash`, `x-dsh-internal-ts`, `x-dsh-internal-sig`) with HMAC-SHA256 using `DSH_INTERNAL_SECRET`.
   - Routes each user stickily via Redis `route:userId → workerNodeId`, scoring Workers by active/bound users, event-loop p99, CPU, and **container working-set memory ratio** (`>=75%` progressive penalty, `>=85%` steep cliff).
   - **Sub-100ms `preConnect` & `pre-exec 503` Failover (HTTP + WebSocket Upgrade)**: When TCP connect fails pre-connect (`ECONNREFUSED`/`ENOTFOUND`/`EHOSTUNREACH`/`ENETUNREACH`), Gateway immediately marks the dead Worker locally `suspect` for 5s, invalidates the user's sticky route cache, and atomically CAS-switches to a healthy Worker on the same request — compressing crash failover from 25s heartbeat TTL to `<100ms`. When a hot/draining Worker rejects a brand-new user pre-boot (`503` + `x-dsh-reject-before-exec: 1`, stripped before external replies), Gateway **does not** blacklist the hot Worker (protecting its existing loaded sessions) and instead invalidates only that user's sticky route cache + excludes the hot Worker to transparently CAS-reroute both HTTP requests and WebSocket upgrades (`proxyUpgradeOnce` inspects initial upstream response headers up to `\r\n\r\n`).
   - Protects the cluster with a `32 MiB` streaming `413` cap, per-IP + global login burst limiting (`429`), and global Worker overload shedding (`503` when ALL online shared Workers exceed EL p99, host RAM, or `>=88%` container working-set RAM — never blocking `/health`, `/ops`, `/logout`, or admins).

2. **`apps/worker` (Layer 2 — Elastic Shared-Pool Worker, Zero `bwrap` Privileges)**
   - Runs **one process-shared shell** (`node:http.Server`, `dsh-client-modules` static combo cache, Per-User `BootComposer`, modular self-service routes in `self-service-routes.ts`, internal Control Plane routes in `internal-routes.ts`, and shared PG/Redis pools).
   - Serves static assets (`/assets/*`, `/plugins/*`), dynamic `GET /` boot HTML, and `/keys` / `/studio` / `/account` **without waking any `UserHost`**.
   - Routes dynamic user traffic (`/api/*`, `/api/remote.mux`) through `UserHostManager.acquire(userId)` into a slimmed per-user Cordis `Context` backed by a **zero-port in-memory `ScopedWebServer`** (`apps/worker/src/scoped-web-server.ts`).
   - Trims host/desktop/process-global and 50+ browser-only `ui-*` plugins from per-user `UserHost` instances (preserving server-side RPC plugins like `ui-trajectory` and `message-feedback`, cutting warm steady-state footprint to `~7.35 MB RSS/host`, paired with `MALLOC_ARENA_MAX=2` and `process.setMaxListeners(256)`), and injects a strictly sanitized minimal `env` (never passing `DATABASE_URL`, `REDIS_URL`, or cluster secrets into tenant plugins).
   - **Container-Memory Anti-OOM Loop**: Reads Linux `cgroup v2` working-set memory (`memory.current - inactive_file`, matching `docker stats` and excluding reclaimable NFS page cache). Tightens strictly offline (`ws=0, activeTurns=0, inFlightHttp=0`) idle eviction at `>=60%` (30s) and `>=80%` (15s), and guards **brand-new cold boots** at `>=88%` (`DSH_WORKER_ADMISSION_MEM_PCT`): first attempts synchronous idle reap; if still `>=88%`, pushes a throttled immediate heartbeat and rejects only the new cold-boot with `503 WORKER_MEMORY_PRESSURE` + `x-dsh-reject-before-exec: 1` (transparently rerouted by Gateway) instead of OOM-killing 50+ active sessions.
   - **Turn Cross-Disconnect Lifecycle Closure**: Tracks per-turn start timestamps, `zeroWsSince`, and active headless HTTP requests (`inFlightHttpRequests` / `lastHttpActivityAt`); automatically sweeps offline orphan turns past `DSH_ORPHAN_TURN_GRACE_MS` (default `10m`, protecting brief network drops and active headless HTTP requests) and runaway turns past `DSH_MAX_TURN_WALL_MS` (default `45m`), invoking `agent.cancel({ kind: 'user' }, { keepInbox: false })` / `sessionController.cancel` with a non-disarmable forced cleanup timer and releasing `activeTurns` + quota leases.
   - Reserves `TENANCY_MODE=single` + `DSH_NODE_TIER=vip` on the exact same container image for dedicated single-tenant VIP pods.

3. **`apps/sandbox-runner` (Layer 3 — Air-Gapped Dual-Tier Unified Allowlist-`bwrap` Sandbox Pool)**
   - The **ONLY** container tier granted Linux namespace privileges (`SYS_ADMIN`/`NET_ADMIN`), which `bwrap` immediately drops (`--cap-drop ALL`, `--new-session`).
   - Both `light` (24 slots, fast CLI/git/research/HTML lane avoiding head-of-line blocking) and `heavy` (10+10 slots, compilers/pytest/data-science lane) run the **unified `dsh-sandbox-heavy:v2` image** so any command routed to either tier sees identical toolchains, with automatic `light → heavy` spillover on queue saturation.
   - **Cross-Node Unified Per-User Environment**: Every `bwrap` invocation mounts `/var/lib/dsh-server/users/<uid>/workspace` at `/workspace` AND `/var/lib/dsh-server/users/<uid>/env` at `/opt/user-env` (`PATH`, `PYTHONUSERBASE`, `PIP_CACHE_DIR`, `NPM_CONFIG_PREFIX`, `XDG_CACHE_HOME` pre-wired), so packages/venvs installed by a user persist seamlessly across `light` and `heavy` nodes while remaining strictly isolated per tenant.
   - Workers never execute untrusted code locally: `TenantRemoteSandboxProvider` spawns the **26 KB native C proxy (`apps/sandbox-runner/native/dsh-sandbox-proxy.c`, measured `0.66 MB` RSS vs `79.12 MB` Node proxy — `119.1×` memory reduction)**, which dynamically picks the least-loaded healthy sandbox node from Redis and opens an HMAC-authenticated HTTP Upgrade full-duplex binary stream (`stdin`/`stdout`/`stderr`/`signal`/`exit`).
   - Enforces canonical Per-User Round-Robin `SandboxExecutionQueue` global & per-user concurrency caps (`@dsh-server/quota`) with `AbortSignal` queue cancellation, Base64 UTF-8 CWD (`X-Dsh-Sandbox-Cwd-B64`), symlink-safe `assertPathInsideRoot()`, and allowlist `--tmpfs /` `bwrap`.

4. **`apps/control-plane` (Independent Multi-Domain Ops Console & Coordinator at `/ops`)**
   - Completely decoupled from DSH and Worker processes; Caddy routes `/ops`, `/ops/*`, `/api/ops/*`, `/admin`, `/admin/*` directly to `control-plane:3090`.
   - **Multi-Domain Resource Coordinator (`apps/control-plane/src/resource-coordinator.ts`)**: When `DSH_AUTOSCALE_SEPARATE_SANDBOX_HOST=true`, evaluates AppVM Worker scaling and SandboxVM slot tuning independently — AppVM `contention` (`REGIME 1`) never starves or locks remote `heavy`/`light` sandbox slots, and sandbox step-down requires `3` consecutive per-tier ticks (`heavyContentionTicks` / `lightContentionTicks`) with gradual `-2`/`-4` adjustments plus container working-set RAM protection.
   - **Single-Ingress Remote Telemetry**: Every 30s (guarded by a 27s Redis NX lock for multi-CP HA) and on manual `/api/ops/metrics/sample`, Control Plane reads Redis-only remote nodes (`metadata.pgMetricsPersisted !== true`) and chunked-batch-inserts their heartbeats into PostgreSQL `cluster_nodes` + `server_metrics_samples`, keeping VM-2 sandboxes strictly zero-`DATABASE_URL` while giving `/ops` complete dual-VM 7-day time-series curves.
   - **Complete Cross-Layer Tenant Teardown**: `DELETE /api/ops/users/:uid` atomically deletes the PostgreSQL user row, broadcasts `revoke_token` + `kick_user` + `invalidate_user`, deletes Redis `dsh:route:user:<uid>`, kills any active remote sandboxes for the user, and performs strictly path-validated recursive removal of `users/<uid>` on NFS (with `EBUSY` retries).

![Worker 3-Branch Routing, Anti-OOM Backpressure and Owner Fence Failover](images/worker-3branch-and-failover.png)

---

## 2. Four Cloud-Native DSH Seams (Hard-Bound to `tenantId`)

Every `UserHost` binds its four storage & execution seams to `user.id` at construction time, eliminating cross-tenant state and single-node files:

| DSH Seam | Implementation | Persistence & Isolation Invariant |
| :--- | :--- | :--- |
| **`ctx.sessionPersistence`** | `apps/worker/src/seams/session-persistence-pg-plugin.ts` + `packages/storage-pg/src/session-persistence.ts` | Per-batch atomic CTE flush to PG `session_events` (NUL & lone UTF-16 surrogate sanitization + poison-pill tombstone isolation), PG `tsvector`/ILIKE search replacing local SQLite, closed-loop `owner_fence` state machine: in-process `acquiringWriters`/`activeWriters` prevents same-process sync/concurrent double-open; non-force SQL allows immediate 0ms recovery for same-`nodeId` crash-restart; dead-owner takeover uses atomic CAS `(expectedOwnerNodeId, expectedFence)`; Worker-level batched `renewLeases()` checks both `owner_node_id` and `owner_fence`; stale writers receive `SESSION_FENCE_STALE`. |
| **`ctx.storage`** | `apps/worker/src/seams/storage-pg-plugin.ts` + `packages/storage-pg/src/kv-storage.ts` | PostgreSQL `storage_kv (user_id, namespace, key, value)` replacing local `workspace.json` / `storage-sqlite`. Workspaces, pins, archives, and ordering survive Worker failover untouched. |
| **`ctx.attachments`** | `apps/worker/src/seams/attachments-pg-plugin.ts` + `packages/storage-pg/src/attachments.ts` | PostgreSQL `attachments (id, user_id, ...)` storing binary payloads per tenant (with S3 driver slot ready) so uploaded images/files never 404 after node migration. |
| **`ctx.fs` + `ctx.sandbox`** | `packages/server-plugin/src/strict-fs-plugin.ts` + `apps/worker/src/seams/remote-sandbox-plugin.ts` | Strict-Read/Strict-Write canonical path fencing + `workspaceQuotaMb` enforcement on `/var/lib/dsh-server/users/<uid>/workspace`, paired with native C `dsh-sandbox-proxy` → Redis Dual-Tier Sandbox Pool → allowlist `bwrap` (`/workspace` + `/opt/user-env`). |

---

## 3. Unified Security Invariants

1. **Unified Default-Deny RBAC (`packages/server-plugin/src/rbac.ts` + `apps/worker/src/seams/tenant-bridge-plugin.ts`)**:
   - Wraps **both** `typertGateway.dispatchRpc` (HTTP RPC) and `typertGateway.openWireStream` (WebSocket `/api/remote.mux`) with the single canonical Default-Deny policy.
   - Recursively extracts leaf strings and normalizes whitespace when checking `commands.execute` and `permissionPresets.set` (`danger-full-access` is permanently blocked for non-admins; `workspace-auto` provides zero-prompt automation strictly inside the user's sandbox).
   - Errors thrown inside `openWireStream` carry `isDSHRemoteError: true` so `RemoteStreamMuxServer` maps them cleanly to structured `FORBIDDEN` / quota error frames.
2. **Zero-DB-Credential Air-Gapped Sandbox Isolation**:
   - Untrusted user code runs exclusively inside `bwrap` on VM-2 containers that hold **neither** `DATABASE_URL` **nor** public internet access; Redis & NFSv4.2 traffic is restricted strictly to VPC-internal `/32` peers via `DOCKER-USER` iptables and `/etc/exports`.
3. **Production Secret Fail-Fast**:
   - Both `DSH_INTERNAL_SECRET` (`packages/cluster-core/src/internal-auth.ts`) and `DSH_SERVER_KEY_ENCRYPTION_SECRET` (`packages/storage-pg/src/key-vault.ts`) refuse to start in `NODE_ENV=production` if unset, weak (`< 16` chars), or matching dev placeholders.
4. **SSRF Protection (`packages/server-plugin/src/ssrf-guard.ts`)**:
   - Canonical IPv4 + RFC 6890 8×16-bit IPv6 validation blocking loopback, link-local, RFC1918, CGNAT, ULA, IPv4-mapped IPv6, cloud metadata (`169.254.169.254`, `metadata.google.internal`), and DNS rebinding across both `web_fetch` and `/keys` `baseUrl` connectivity checks.
5. **Live Quota, Role & Tenant Lifecycle Synchronization**:
   - `QuotaConcurrencyManager` enforces per-user `maxActiveSessions`, `maxTotalActiveAgents`, `dailyRequestLimit` (strongly consistent PG query on `checkDailyBudget`), and `dailyTokenLimit`.
   - When an admin updates or deletes a user in `/ops`, Control Plane broadcasts `revoke_token` / `kick_user` / `invalidate_user` over Redis Pub/Sub, deletes sticky routes, and cleans up NFS workspace directories.

---

## 4. PostgreSQL Schema (`sql/migrations/`)

All migrations are idempotent and applied automatically on boot (or via `pnpm run db:migrate`):

- `0001_init.sql`: `users`, `invite_codes`, `user_quotas`, `auth_sessions`, `resource_ownership`, `session_meta`, `session_events`, `usage_logs`, `audit_logs`, `server_settings`.
- `0002_user_api_keys.sql`: `provider_keys` (AES-256-GCM encrypted user BYOK & admin platform keys).
- `0003_user_frontend_plugins.sql`: `user_frontend_profiles`, `user_frontend_plugins` (compiled browser TSX plugins).
- `0004_provider_allowed_models.sql`: `provider_keys.allowed_models` whitelist for shared platform keys.
- `0005_server_metrics.sql`: `server_metrics_samples` (7-day telemetry retention).
- `0006_cluster_v2.sql`: `session_meta` (`owner_node_id`, `owner_fence`, `lease_expires_at`), `storage_kv`, `attachments`, `server_metrics_samples.node_id`, `cluster_nodes`, and PG full-text search indexes.
