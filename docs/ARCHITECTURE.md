# `dsh-server` Architecture & Design Blueprint

> Multi-user & Admin Web Server based on **DeepSeek Harness (`@deepseek-ai/dsh` `0.4.0-rc.2`)**.

## 1. Design Goals & Product Shape

`dsh-server` turns single-user DeepSeek Harness (`dsh web`) into a managed, multi-user Web platform while **sharing a single DSH 0.4.0 Cordis backend runtime**:

- **Zero-fork upstream compatibility**: Compose official `@deepseek-ai/dsh@0.4.0-rc.2` via a dedicated server profile (`profiles/dsh-server/cordis.patch.yml`) and Cordis host/client plugins instead of modifying DSH core source.
- **Per-user isolation on a shared runtime**:
  - Dedicated user accounts, roles (`admin` / `user`), invite codes, enable/disable controls, and resource quotas.
  - Strictly isolated Sessions, Workspaces, Attachments, and Sandbox directories per user.
  - Hard lockdown of global Cordis runtime configuration, plugins, credentials, and host paths for non-admin users.
- **Per-user code sandbox & "Full Access inside Sandbox"**:
  - Each user gets an isolated workspace root (`/data/users/<userId>/workspace`) and private `/tmp`.
  - Redefine `@deepseek-ai/dsh-permission-presets` so ordinary users **never** get host-level `danger-full-access`, while offering a **Full Access (Sandboxed)** preset (`sandbox: workspace-write` + `approval: never`) plus Strict-Read filesystem isolation and `bwrap` execution isolation.
- **PostgreSQL-backed multi-tenant persistence**:
  - Control-plane tables (`users`, `invite_codes`, `auth_sessions`, `quotas`, `resource_ownership`, `usage_logs`) in PostgreSQL (with an adapter layer for Firestore/Firebase SQL on Cloud Run Starter Tier).
  - Custom `ctx.sessionPersistence` PostgreSQL plugin (`@dsh-server/session-persistence-pg`) replacing local JSONL/SQLite when running stateless/multi-user deployments.

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
    Browser["User / Admin Browser (Native DSH Web UI + Admin Plugin)"]
    Proxy["Reverse Proxy / HTTPS (Caddy or Cloud Run Ingress)"]

    subgraph Runtime["Shared DSH 0.4.0 Cordis Runtime (Node 24)"]
        Auth["server-auth (ctx.connection.authentication -> PeerScope{userId, role})"]
        RBAC["server-rbac (dsh-api-remote-access + connection/request + attachment guard)"]
        Quota["server-quota (Per-User & Global Session / In-Process Subagent Pool)"]
        Presets["server-sandbox (Strict-Read fs + Custom bwrap Runner + Sandboxed Presets)"]
        DSHCore["DSH 0.4.0 Core (agent-loop, session, in-process subagent, web-app)"]
        PGPersist["server-storage-pg (Tenant DB + ctx.sessionPersistence PG)"]
    end

    PG[("PostgreSQL 16 (Users, Invites, Quotas, Ownership, Session Events)")]
    Bwrap["Per-User Linux bwrap Sandbox (/data/users/<uid>/workspace + private /tmp)"]

    Browser --> Proxy --> Auth --> RBAC --> DSHCore
    RBAC --> Quota --> DSHCore
    DSHCore --> Presets --> Bwrap
    Auth --> PGPersist
    RBAC --> PGPersist
    Quota --> PGPersist
    DSHCore --> PGPersist --> PG
```

---

## 3. Disabled Client-Only Capabilities (Server Profile Hardening)

In `profiles/dsh-server/cordis.patch.yml`, desktop/single-host packages are explicitly disabled:

| Category | Packages / Features Disabled | Reason |
|---|---|---|
| Desktop / Local Host | `computer-use`, `cua-*`, `open-in-app`, `directory-picker-native`, `authentication-desktop`, `shared-texture` | Requires local GUI display / host desktop |
| Local Browser Attach | Local Chrome attach `browser-use` provider | Single-session exclusive lock on host browser; headless Chromium per session causes OOM |
| Subprocess Subagents | `subagent-dsh-sdk`, `subagent-acp`, `subagent-codex`, `subagent-claude-code` | Spawns heavy child processes per subagent; retain lightweight in-process `subagent-spawn-in-process` & `subagent-fork-in-process` |
| Cordis Self-Mutation (Users) | `ui-plugin-manager`, `ui-plugin-market`, `plugin-inventory`, global `credentials`, global `ui-settings-models` keys | Mutating shared Cordis context affects all tenants and enables RCE |

---

## 4. Security Boundaries: Per-User Sandbox & "Sandboxed Full Access"

### 4.1 Closing DSH 0.4.0's Native Read-Isolation Gap

Native `@deepseek-ai/dsh-fs-sandbox` and `@deepseek-ai/dsh-sandbox-local` (`bwrap`) restrict **writes** to the workspace, while mounting host `/` read-only. On a shared multi-user server, this leaks other users' files and DSH host credentials.

`packages/server-sandbox` closes this at both layers:
1. **Strict-Read Filesystem Wrapper (`ctx.fs` + `glob`/`grep`)**: Canonicalizes paths (`fs.realpath`) and denies reads, directory listings, searches, and writes outside `/data/users/<userId>/workspace` and the user's private `/tmp`.
2. **Custom `bwrap` Runner (`dsh-sandbox-local` `runnerCommand`)**:
   - Bind-mounts system binaries (`/usr`, `/bin`, `/lib`, `/etc/ssl`, `/etc/resolv.conf`) read-only.
   - Masks `/data/users`, `$DSH_HOME`, `/home`, and server config directories with empty `--tmpfs`.
   - Bind-mounts ONLY `/data/users/<userId>/workspace` (RW) and a private `--tmpfs /tmp`.
   - Clears host secrets (`DATABASE_URL`, `DEEPSEEK_API_KEY`, etc.) from child environment (`--clearenv` + allowlisted `PATH`/`LANG`/`HOME`).
   - Enforces per-command CPU, memory, PIDs, and timeout limits (`prlimit` / `timeout`).

### 4.2 Permission Presets (No `danger-full-access` for Ordinary Users)

| Preset ID | Label | `sandbox` | `approval` | Behavior |
|---|---|---|---|---|
| `read-only` | 仅可查看 | `read-only` (+ Strict-Read) | `ask` | Read-only within user's own workspace |
| `workspace-write` | 工作区内修改 | `workspace-write` (+ Strict-Read) | `ask` | Write/run within user's sandbox with approval prompts |
| `workspace-auto` | 沙箱内完全授权 | `workspace-write` (+ Strict-Read) | `never` | Zero-prompt full automation strictly confined inside the user's sandbox & directory |

`danger-full-access` is blocked at the server boundary (`dsh-sandbox-policy` & `/permission` command guard) for all non-admin principals.

---

## 5. Multi-User Concurrency & Quota Controls

Native DSH 0.4.0 enforces `maxActiveSubagents` (default `8`) **per root session tree** without a cross-user global cap. `packages/server-quota` adds:

- **Per-user quotas** (Admin-configurable):
  - `maxActiveSessions` (default: `2`)
  - `maxActiveSubagentsPerTree` (default: `3`)
  - `maxTotalActiveAgents` per user (default: `4`)
  - `dailyRequestLimit` / `dailyTokenLimit`
  - `allowSandboxedFullAccess` (`boolean`)
  - `workspaceQuotaMb` (default: `1024`)
- **Global runtime caps** (tuned via 4C/15GB load testing):
  - `globalMaxActiveAgents` (default: `40`, tunable after benchmark)
  - `globalMaxWsConnections` (default: `300`)

---

## 6. PostgreSQL Schema (`sql/migrations/`)

Core multi-tenant tables (`0001_init.sql` + `0002_user_api_keys.sql`):
- `users (id, email, username, password_hash, role, status, sandbox_root, created_at, last_login_at)`
- `invite_codes (code, role, max_uses, used_count, expires_at, disabled, note, quota_preset, created_by)`
- `user_quotas (user_id, max_active_sessions, max_subagents_per_tree, max_total_active_agents, daily_request_limit, daily_token_limit, workspace_quota_mb, allow_sandbox_auto, allow_sandbox_network, allow_byok, allow_platform_keys)`
- `provider_keys (id, scope, user_id, provider, label, base_url, default_model, key_ciphertext, key_hint, is_default, enabled, last_used_at)` — AES-256-GCM encrypted per-user BYOK & Admin platform keys (DeepSeek / Anthropic Claude / Google Gemini / OpenAI / OpenAI-Compatible)
- `auth_sessions (id, user_id, token_hash, expires_at, revoked_at, ip, user_agent, created_at)`
- `resource_ownership (resource_kind, resource_id, user_id, created_at)` — covers `session`, `workspace`, and `attachment`
- `session_meta` & `session_events (session_id, seq, event_type, ts_ms, payload)` — backing `@dsh-server/server-plugin/session-persistence-pg`
- `usage_logs` & `audit_logs` & `server_settings`

### 6.1 Per-User BYOK & Platform Key Resolution

1. Every user manages their own **DeepSeek / Claude / Gemini / OpenAI / Custom** API keys at `/keys` (`/api/dsh-server/keys`).
2. Keys are encrypted at rest in PostgreSQL using **AES-256-GCM** (`v1:<iv>:<tag>:<ciphertext>`) derived from `DSH_SERVER_KEY_ENCRYPTION_SECRET`; browsers and audit logs only ever receive masked hints (e.g. `sk-a****9999`).
3. Admins manage shared platform keys in `/admin` → **平台模型密钥** and control per-user `allow_byok` & `allow_platform_keys` flags.
4. Resolution priority at runtime: **User's own active BYOK key** → **Platform shared key fallback**. Plaintext keys never enter `bwrap` sandboxes and never leak across users.

---

## 7. Deployment Targets Matrix

| Target | Auth | Database | Sandbox | Best For |
|---|---|---|---|---|
| **Self-Hosted Linux / Docker / GCE VM** | Built-in accounts + Invite codes (optional OIDC) | PostgreSQL 16 (Docker / Cloud SQL) | Native Linux `bwrap` per-user sandbox + Strict-Read | Full production multi-user code generation & execution |
| **Google Cloud Starter Tier (Cloud Run)** | Firebase Auth (Google Sign-In) | Firestore / Firebase SQL Connect | Strict-Read workspace isolation (no privileged `bwrap` in gVisor, 512 MiB / `--max=1`) | Zero-cost live public demo & admin portal preview |
