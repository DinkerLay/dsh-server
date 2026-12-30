# `dsh-server` v2 Distributed Architecture & Security Contract

> Horizontally scalable multi-user Web Server & standalone Control Plane built on **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)** with zero upstream fork.

![DSH Server v2 Architecture Overview](images/architecture-overview.png)

---

## 1. Architectural Shift: Why v2 Replaces Single-Process Shared Cordis

In v1, all tenants shared one process-global Cordis context, requiring fragile outer monkey-patches (`stream-guard` frame filtering, workspace-path owner reverse-lookup, local `workspace.json` + local SQLite FTS, and `bwrap` privileges inside the main server process).

**`dsh-server` v2** eliminates every single-machine assumption and dual-track code path by splitting the system into **four horizontally scalable service roles** backed by one shared state layer (PostgreSQL 16 + Redis 7):

1. **`apps/gateway` (Layer 1 — Stateless Sticky-Routing Gateway)**
   - Validates browser session cookies (with short local cache + instant cross-node invalidation via Redis Pub/Sub `revoke_token` / `kick_user`).
   - Strictly validates HTTP & WebSocket Upgrade request targets as `origin-form` (`parseOriginFormRequestTarget()`), rejecting `//host`, absolute-form URLs, backslashes, and CR/LF smuggling to prevent SSRF / TCP tunneling.
   - Strips ALL inbound `x-dsh-*` headers from untrusted clients and signs verified internal identity headers (`X-DSH-User-Id`, `X-DSH-User-Role`, `X-DSH-Token-Hash`, `X-DSH-Internal-Ts`, `X-DSH-Internal-Sig`) with HMAC-SHA256 using `DSH_INTERNAL_SECRET`.
   - Routes each user stickily via Redis `route:userId → workerNodeId`, automatically performing atomic CAS failover to the least-loaded healthy Worker when a node drains or crashes.
   - Streams HTTP request/response bodies with a hard 10 MiB `413 Payload Too Large` cap and retries non-idempotent `POST`/`PUT`/`PATCH`/`DELETE` ONLY on pre-connect errors (never after upstream socket connect), preventing double execution or double billing.

2. **`apps/worker` (Layer 2 — Horizontally Scalable Shared-Pool Worker, Zero `bwrap` Privileges)**
   - Runs **one process-shared shell** (`node:http.Server`, `dsh-client-modules` static combo cache, Per-User `BootComposer`, modular self-service routes in `self-service-routes.ts`, internal Control Plane routes in `internal-routes.ts`, and shared PG/Redis pools).
   - Serves static assets (`/assets/*`, `/plugins/*`), dynamic `GET /` boot HTML, and `/keys` / `/studio` / `/account` **without waking any `UserHost`**.
   - Routes dynamic user traffic (`/api/*`, `/api/remote.mux`) through `UserHostManager.acquire(userId)` into a per-user Cordis `Context` backed by a **zero-port in-memory `ScopedWebServer`** (`apps/worker/src/scoped-web-server.ts`).
   - Disables host/desktop/process-global plugins inside every `UserHost` (`terminal-controller`, `schedule`, `mcp-manager`, `job-controller`, `session-query-sqlite`, `deepseek-account`, `cli-account`, `ui-connector-account`, `client-ui-connectors`, `cordis-inspect-providers`) and injects a sanitized minimal `env` (never passing `DATABASE_URL`, `REDIS_URL`, or secrets into tenant plugins).
   - Automatically evicts warm `UserHost` instances on idle timeout, role change, or `SIGTERM` graceful Drain (waiting for active turns to flush to PG before releasing fences and closing WebSockets).
   - Reserves `TENANCY_MODE=single` + `DSH_NODE_TIER=vip` on the exact same container image for dedicated single-tenant VIP pods.

3. **`apps/sandbox-runner` (Layer 3 — Independent Allowlist-`bwrap` Sandbox Pool)**
   - The **ONLY** container tier granted Linux namespace privileges (`SYS_ADMIN`/`NET_ADMIN`), which `bwrap` immediately drops (`--cap-drop ALL`, `--new-session`).
   - Workers never execute untrusted code locally: `TenantRemoteSandboxProvider` spawns the **21.8 KB native C proxy (`apps/sandbox-runner/native/dsh-sandbox-proxy.c`, measured `0.66 MB` RSS vs `79.12 MB` Node proxy — `119.1×` memory reduction)**, which dynamically picks the least-loaded healthy `sandbox-*` node from Redis and opens an HMAC-authenticated HTTP Upgrade full-duplex binary stream (`stdin`/`stdout`/`stderr`/`signal`/`exit`).
   - Enforces canonical `SandboxExecutionQueue` global & per-user concurrency caps (`@dsh-server/quota`) with `AbortSignal` queue cancellation (attaching flowing TCP socket listeners prior to `acquire()` so queued disconnects never spawn zombie `bwrap` processes).
   - Validates `SAFE_USER_ID_RE`, rejects NUL bytes in `argv`, decodes Base64 CWD (`X-Dsh-Sandbox-Cwd-B64`) with symlink-safe `assertPathInsideRoot()`, and runs unified allowlist `--tmpfs /` `bwrap` (only read-only bind-mounting `/usr`, `/bin`, `/lib`, `/lib64`, `/etc/ssl`, `/etc/resolv.conf`, masking `/app` and host config completely).
   - Publishes active executions to Redis so Control Plane admins can remotely `SIGKILL` runaway commands.

4. **`apps/control-plane` (Independent Cluster Ops & Monitoring Console at `/ops`)**
   - Completely decoupled from DSH and Worker processes; Caddy routes `/ops`, `/ops/*`, `/api/ops/*`, `/admin`, `/admin/*` directly to `control-plane:3090`.
   - Provides 6 operational views: Cluster Overview & 7-day multi-node time-series telemetry (`server_metrics_samples` keyed by `(node_id, sampled_at)`), Node Inventory & Drain control, Connectivity Probes & Sticky Routing Table, Sandbox Pool Monitor & `SIGKILL`, Daily Inventory & PG/Disk Capacity, and Users / Quotas / Platform API Keys / Audit Logs with instant cross-node Redis `revoke_token` + `kick_user` broadcasts.

![Worker 3-Branch Routing and Owner Fence Failover](images/worker-3branch-and-failover.png)

---

## 2. Four Cloud-Native DSH Seams (Hard-Bound to `tenantId`)

Every `UserHost` binds its four storage & execution seams to `user.id` at construction time, eliminating cross-tenant state and single-node files:

| DSH Seam | Implementation | Persistence & Isolation Invariant |
| :--- | :--- | :--- |
| **`ctx.sessionPersistence`** | `apps/worker/src/seams/session-persistence-pg-plugin.ts` + `packages/storage-pg/src/session-persistence.ts` | Per-batch atomic CTE flush to PG `session_events` (NUL bytes stripped), PG `tsvector`/ILIKE search replacing local SQLite, closed-loop `owner_fence` state machine: in-process `acquiringWriters`/`activeWriters` prevents same-process sync/concurrent double-open; non-force SQL allows immediate 0ms recovery for same-`nodeId` crash-restart (bumping `owner_fence`); dead-owner takeover uses atomic CAS `(expectedOwnerNodeId, expectedFence)`; `renewLeases()` checks both `owner_node_id` and `owner_fence`; stale writers receive `SESSION_FENCE_STALE`. |
| **`ctx.storage`** | `apps/worker/src/seams/storage-pg-plugin.ts` + `packages/storage-pg/src/kv-storage.ts` | PostgreSQL `storage_kv (user_id, namespace, key, value)` replacing local `workspace.json` / `storage-sqlite`. Workspaces, pins, archives, and ordering survive Worker failover untouched. |
| **`ctx.attachments`** | `apps/worker/src/seams/attachments-pg-plugin.ts` + `packages/storage-pg/src/attachments.ts` | PostgreSQL `attachments (id, user_id, ...)` storing binary payloads per tenant so uploaded images/files never 404 after node migration. |
| **`ctx.fs` + `ctx.sandbox`** | `packages/server-plugin/src/strict-fs-plugin.ts` + `apps/worker/src/seams/remote-sandbox-plugin.ts` | Strict-Read/Strict-Write canonical path fencing + `workspaceQuotaMb` enforcement on `/var/lib/dsh-server/users/<uid>/workspace`, paired with native C `dsh-sandbox-proxy` -> Redis Sandbox Pool -> allowlist `bwrap`. |

---

## 3. Unified Security Invariants

1. **Unified Default-Deny RBAC (`packages/server-plugin/src/rbac.ts` + `apps/worker/src/seams/tenant-bridge-plugin.ts`)**:
   - Wraps **both** `typertGateway.dispatchRpc` (HTTP RPC) and `typertGateway.openWireStream` (WebSocket `/api/remote.mux`) with the single canonical Default-Deny policy.
   - Recursively extracts leaf strings and normalizes whitespace when checking `commands.execute` and `permissionPresets.set` (`danger-full-access` is permanently blocked for non-admins; `workspace-auto` provides zero-prompt automation strictly inside the user's sandbox).
   - Errors thrown inside `openWireStream` carry `isDSHRemoteError: true` so `RemoteStreamMuxServer` maps them cleanly to structured `FORBIDDEN` / quota error frames.
2. **Production Secret Fail-Fast**:
   - Both `DSH_INTERNAL_SECRET` (`packages/cluster-core/src/internal-auth.ts`) and `DSH_SERVER_KEY_ENCRYPTION_SECRET` (`packages/storage-pg/src/key-vault.ts`) refuse to start in `NODE_ENV=production` if unset, weak (`< 16` chars), or matching dev placeholders.
3. **SSRF Protection (`packages/server-plugin/src/ssrf-guard.ts`)**:
   - Canonical IPv4 + RFC 6890 8×16-bit IPv6 validation blocking loopback, link-local, RFC1918, CGNAT, ULA, IPv4-mapped IPv6, cloud metadata (`169.254.169.254`, `metadata.google.internal`), and DNS rebinding across both `web_fetch` and `/keys` `baseUrl` connectivity checks.
4. **Live Quota & Role Synchronization**:
   - `QuotaConcurrencyManager` enforces per-user `maxActiveSessions`, `maxTotalActiveAgents`, `dailyRequestLimit` (strongly consistent PG query on `checkDailyBudget`), and `dailyTokenLimit`.
   - When an admin updates a user's role, password, status, or `allowSandboxNetwork` in `/ops`, Control Plane broadcasts `revoke_token` / `kick_user` over Redis Pub/Sub; warm `UserHost` instances refresh live quota & evict on role drift immediately.

---

## 4. PostgreSQL Schema (`sql/migrations/`)

All migrations are idempotent and applied automatically on boot (or via `pnpm run db:migrate`):

- `0001_init.sql`: `users`, `invite_codes`, `user_quotas`, `auth_sessions`, `resource_ownership`, `session_meta`, `session_events`, `usage_logs`, `audit_logs`, `server_settings`.
- `0002_user_api_keys.sql`: `provider_keys` (AES-256-GCM encrypted user BYOK & admin platform keys).
- `0003_user_frontend_plugins.sql`: `user_frontend_profiles`, `user_frontend_plugins` (compiled browser TSX plugins).
- `0004_provider_allowed_models.sql`: `provider_keys.allowed_models` whitelist for shared platform keys.
- `0005_server_metrics.sql`: `server_metrics_samples` (7-day telemetry retention).
- `0006_cluster_v2.sql`: `session_meta` (`owner_node_id`, `owner_fence`, `lease_expires_at`), `storage_kv`, `attachments`, `server_metrics_samples.node_id`, and PG full-text search indexes.
