# Implementation Plan: `20261231-sandbox-tiers-queue-cleanup`

## Single Authoritative Invariants (A2 / A5 / B1)
- **INV-1 (Zero In-Repo Mock-LLM Dual Track)**: No `benchmarks/mock-llm-server.ts`, `realistic-workloads.ts`, `tbench-trajectories.ts`, `sync-datasets.py`, `sync-terminal-bench.ts`, `unified-catalog.ts`, or `benchmarks/datasets/` remain in `dsh-server`. `benchmarks/cluster-e2e-load.ts` talks strictly to an external OpenAI-compatible `@dinkerlay/mock-llm` service (`POST /v1/scenarios/sample`, `/health`).
- **INV-2 (Strict Heavy Safety / Light Spillover)**:
  - `SandboxProfile = 'light' | 'heavy'` defined once in `@dsh-server/cluster-core` (`src/sandbox-profile.ts`).
  - `classifySandboxProfile(argv, opts)` deterministically routes heavy toolchains (`g++`/`gcc`/`cmake`/`make`/`pytest`/`sklearn`/`scipy`/`pandas`/`numpy`/`matplotlib`/`seaborn`/`vite`/`esbuild`/`tsc`/`git clone`/`/opt/swe-repos`/large scripts >=6KB) to `'heavy'` and lightweight commands (`ls`/`grep`/`cat`/`git status`/`jq`/stdlib python/node checks) to `'light'`.
  - **Heavy commands NEVER route to `light` nodes** (fail closed if no heavy node exists).
  - **Light commands prefer `light` nodes and automatically spill over to `heavy` nodes** when no `light` node is online or all `light` nodes are busy.
- **INV-3 (Per-User Fair Queueing + Pre-Upgrade Cross-Node Spillover)**:
  - `SandboxExecutionQueue` enforces strict per-user Round-Robin (RR) draining so a bursty tenant cannot starve sibling tenants.
  - `apps/sandbox-runner` checks `nodeStatus === 'draining'`, `canEnqueue()`, and optional `X-Dsh-Overflow-Probe: 1` **BEFORE** sending `HTTP/1.1 101 Switching Protocols`, returning retryable `503` (busy/draining) or `429` (queue full) with `X-Dsh-Retryable: 1`.
  - Both `dsh-sandbox-proxy` (native C) and `proxy-client.ts` receive ordered `--endpoints host1:port1,host2:port2,...`:
    - **Pass 1 (Work-Stealing Probe, when >1 candidates)**: Sends `X-Dsh-Overflow-Probe: 1` across candidates to land on any immediately free slot (<1ms hop).
    - **Pass 2 (Fair Queue Admission)**: If all candidates are currently full, connects without the probe header to the least-loaded candidate (falling over on `429 full`/`503 draining`/connect error) and waits fairly inside `SandboxExecutionQueue` up to `DSH_SANDBOX_QUEUE_TIMEOUT_MS` (default `60000` ms).
- **INV-4 (Cross-User Isolation + Same-User Cross-Sandbox Workspace Continuity)**:
  - Both `sandbox-light` and `sandbox-heavy` mount `/var/lib/dsh-server` (VPC NFSv4.2) and execute the identical allowlist `bwrap-runner.sh`, binding strictly `/var/lib/dsh-server/users/<userId>/workspace`.
  - Cross-user visibility is physically impossible; same-user sequential light -> heavy tasks operate seamlessly in the identical workspace directory.
- **INV-5 (Profile-Aware Autoscaler & Zero VM-2 OOM Overcommit)**:
  - `resource-coordinator.ts` scales `light` and `heavy` sandbox pools independently via `sandboxProfile` on `set_sandbox_limits` so heavy slot caps NEVER crush `sandbox-light` concurrency.
  - VM-2 (`8 vCPU / 16 GiB RAM`) budget: `sandbox-light-1` (`2 GiB`, `24` slots, `128` queue) + `sandbox-heavy-1` (`5 GiB`, `10` slots, `96` queue) + `sandbox-heavy-2` (`5 GiB`, `10` slots, `96` queue) = `12 GiB` total caps (`4 GiB` headroom for OS/NFS/optional 1 GiB bench `mock-llm`).

## Batches
1. **Batch 1**: Task package + `@dsh-server/cluster-core` `sandbox-profile.ts` + `@dsh-server/quota` Per-User RR Fair Queue & telemetry.
2. **Batch 2**: Delete legacy in-repo mock-llm & dataset files; streamline `benchmarks/cluster-e2e-load.ts`, `deploy/docker-compose.bench.yml`, `package.json`, `README.md`, `docs/OPERATIONS_AND_ROADMAP.md`.
3. **Batch 3**: Cross-node spillover & profile routing across `redis-bus.ts`, `sandbox-runner/src/server.ts`, `dsh-sandbox-proxy.c`, `proxy-client.ts`, `remote-sandbox-plugin.ts`.
4. **Batch 4**: `Dockerfile.sandbox-light`, VM-2 dual-tier `docker-compose.sandbox-vm.yml`, profile-aware `resource-coordinator.ts`, Control Plane `/api/ops/sandboxes` & `/ops` UI badges/queue cards.
5. **Batch 5**: Comprehensive C1/C2/C3/C5 regression tests (`tests/sandbox-tiers-queue.test.ts` + existing suite) + independent adversarial L2 review (`PASS`).
6. **Batch 6**: Build & stream upgraded images to Dual-VM (`sandbox-light-1` + `sandbox-heavy-1/2`), verify live light+heavy cross-sandbox workspace continuity smoke.
7. **Batch 7**: Execute live Dual-VM **50u × 10c = 500c** drain-pool benchmark against 1,045-scenario `@dinkerlay/mock-llm`, restore clean 7+3 production state, close board & deliver report.
