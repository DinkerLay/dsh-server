# Task Board: `20261231-sandbox-tiers-queue-cleanup`

- **Status**: `DONE`
- **Owner**: Antigravity
- **Created**: 2026-12-31

| Batch | Scope | Status | Evidence / Commit |
| :--- | :--- | :--- | :--- |
| Batch 1 | Task package, `sandbox-profile.ts` contract, Per-User RR Fair Queue in `@dsh-server/quota` | `DONE` | `pnpm build && typecheck` PASS; `sandbox-tiers-queue.test.ts` Tests 1, 2, 8 PASS (`4f94b38`) |
| Batch 2 | Delete legacy mock-llm & old datasets; streamline `cluster-e2e-load.ts`, `docker-compose.bench.yml`, default `mock-llm-v1` parity, docs | `DONE` | Legacy files physically deleted; `tbench-replay-v1` defaults migrated to `mock-llm-v1` (`4f94b38`) |
| Batch 3 | Pre-upgrade `503/429/409` spillover, hardened multi-endpoint native C & JS proxy, profile-aware Redis & Worker routing | `DONE` | `gcc -O2 -Wall -Wextra -Wpedantic -Wshadow` 0 warnings; Tests 3, 4, 7, 9 PASS (`4f94b38`) |
| Batch 4 | `Dockerfile.sandbox-light`, VM-2 dual-tier compose + `app-only.yml` budget alignment, profile-aware autoscaler & `/ops` UI | `DONE` | Tests 5, 10 + `elastic-controlplane.test.ts` PASS (`4f94b38`) |
| Batch 5 | C1/C2/C3/C5 regression tests + independent L2 adversarial review (Rounds 1–3) | `DONE` | All 12 findings fixed (`history/findings/round-{1,2}.md`), `pnpm test` **53/53 PASS** (6 files), Round 3 **`OVERALL VERDICT: PASS`** (`4f94b38`) |
| Batch 6 | Live Dual-VM deploy (`7+3` containers) & light+heavy shared-workspace E2E smoke | `DONE` | Dual-VM `7+3` healthy (`light=1/24`, `heavy=2/20`); 16-session all-8-category smoke **16/16 (100%, 32/32 turns, 31.73s)**, **26 light + 16 heavy** live NFSv4.2 shared-workspace runs, `0` zombies |
| Batch 7 | Live Dual-VM `50u × 10c (500c)` full drain-pool benchmark & clean `7+3` prod restore | `DONE` | **1,019/1,045 (97.5%)** across all 14 datasets / 8 categories (`383.35s`, peak `500/500c`, `200.1 tok/s`); **2,123 light (67.3%, Q=0, w95=1ms) + 1,031 heavy (233 RR-queued, 0 timeouts, 0 full-rejects, 0 OOMs, 0 zombies)**; all 24 `swe-repo` fails traced in PG `session_events` to `dsh-tool-bash` 60s foreground->background handoff (`exit code 0` / `SWE_PATCH_PASS_OK` completed later); clean `7+3` prod restored (`VM2_EXTERNAL_IP=NONE_AIRGAPPED`, HTTPS `200`, `12` users & `2` DeepSeek keys intact) |
