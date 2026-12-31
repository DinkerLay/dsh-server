# Task Board: `20261231-sandbox-tiers-queue-cleanup`

- **Status**: `IN_PROGRESS`
- **Owner**: Antigravity
- **Created**: 2026-12-31

| Batch | Scope | Status | Evidence / Commit |
| :--- | :--- | :--- | :--- |
| Batch 1 | Task package, `sandbox-profile.ts` contract, Per-User RR Fair Queue in `@dsh-server/quota` | `DONE` | `pnpm build && typecheck` PASS; `sandbox-tiers-queue.test.ts` Tests 1, 2, 8 PASS |
| Batch 2 | Delete legacy mock-llm & old datasets; streamline `cluster-e2e-load.ts`, `docker-compose.bench.yml`, default `mock-llm-v1` parity, docs | `DONE` | Legacy files physically deleted; `tbench-replay-v1` defaults migrated to `mock-llm-v1` |
| Batch 3 | Pre-upgrade `503/429/409` spillover, hardened multi-endpoint native C & JS proxy, profile-aware Redis & Worker routing | `DONE` | `gcc -O2 -Wall -Wextra -Wpedantic -Wshadow` 0 warnings; Tests 3, 4, 7, 9 PASS |
| Batch 4 | `Dockerfile.sandbox-light`, VM-2 dual-tier compose + `app-only.yml` budget alignment, profile-aware autoscaler & `/ops` UI | `DONE` | Tests 5, 10 + `elastic-controlplane.test.ts` PASS |
| Batch 5 | C1/C2/C3/C5 regression tests + independent L2 adversarial review (Rounds 1–3) | `DONE` | All 12 findings fixed (`history/findings/round-{1,2}.md`), `pnpm test` **53/53 PASS** (6 files), Round 3 **`OVERALL VERDICT: PASS`** |
| Batch 6 | Live Dual-VM deploy (`7+3` containers) & light+heavy shared-workspace E2E smoke | `IN_PROGRESS` | — |
| Batch 7 | Live Dual-VM `50u × 10c (500c)` full drain-pool benchmark & clean `7+3` prod restore | `PENDING` | — |
