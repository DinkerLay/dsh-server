# 2-Hour Real-Compute Soak Test Evidence & First-Principles Postmortem (`500U / 250-Online / 1–2 Sessions`)

- **Date / Window**: `2027-01-02T03:58:39Z` → `2027-01-02T06:01:47Z` (`7,370.14s` wall clock = 2h 02m 50s, including graceful drain & `--cleanup`)
- **Commits Under Test**:
  - `DinkerLay/dsh-server`: `8f135cc` (`INV-H1`..`INV-H7` arch hardening + per-user persistent `/tmp` + offline Office/PDF/science toolchain)
  - `DinkerLay/mock-llm`: `83d8f81` (`profile=executable`, 210 `bwrap`-verified offline self-bootstrapping traces, `1,335` real bash commands)
- **Topology**: Dual GCP `e2-standard-8` (8 vCPU / 16 GiB RAM each):
  - **VM-1 (`dsh-server-vm`, `10.168.0.9`)**: Protected `gateway-1` + `control-plane-1` + `postgres-1` + `redis-1` + `caddy-1` + 5 Workers (`worker-1/2` + `worker-3/4/5-elastic`, each `1.8 GiB` cap)
  - **VM-2 (`dsh-sandbox-vm`, `10.168.0.10`, `NONE_AIRGAPPED`)**: `sandbox-light-1` (`2G`), `sandbox-heavy-1` (`5G`), `sandbox-heavy-2` (`5G`), plus benchmark-only `mock-llm` (`1.5G`, removed on prod restore)

## 1. Pre-Flight 90s Smoke Verification (`20U / 10 Online / 1–2 Sessions`)
- **Result**: **`45/45 PASSED (100%)`**, `Turns = 60/60`, `First-Attempt = 45/45 (100%)`, `503Backoffs = 0`
- **Real Sandbox Execution**:
  - `infraHealth = 100%` (`infraFailed = 0`, `queueTimeout = 0`, `rejectedFull = 0`)
  - `commandExitZero = 98.9%` (`360/364` `exit 0`; only `4` intentional TDD red `pytest` `exit 1`s, all fixed & turned green on subsequent step)
  - `LIGHT`: `193/193` `exit 0` (`100%`, `w95 = 1ms`)
  - `HEAVY`: `167/171` `exit 0` (`97.7%`, `4` intentional TDD red, `w95 = 1ms`)
- **Post-Smoke Integrity**: `PG_USERS = 12`, `NFS_DIRS = 12`, `0` critical warnings.

## 2. Full 2-Hour Before/After Comparison (`500U / 250-Online / 1–2 Sessions`)

| Metric | Pre-Hardening 1h Baseline (`dc78ce0` / `balanced`) | Post-Hardening 2h Real-Compute (`8f135cc` / `executable`) | Delta / Verdict |
|---|---:|---:|---|
| Wall Duration | `3,550s` (~59 min) | **`7,370.14s` (2h 03m)** | **2.08× duration** |
| Total Tasks / Rotations | `2,268` tasks / `967` rotations | **`16,564` tasks / `7,456` rotations** | **7.3× throughput** |
| Task Pass Rate | `809 / 2,268` (**`35.7%`**) | **`14,383 / 16,564` (`86.8%`)** | **+51.1 pp** |
| Worker OOM / Restarts | **5 / 5 Workers OOM-killed (`5` restarts)** | **`0` OOM / `0` restarts across all 13 containers** | **INV-H3 verified** |
| Worker Working-Set RAM Peak | Hit `1.8 GiB` cgroup limit → OOM | **`1,341–1,386 MiB` / `1,843 MiB` (`~75%` flat plateau)** | `1,166` memory-pressure idle reaps (`231–237` / worker) |
| Orphan Turn Drift (`turns - live`) | **`+154`** (`turns=443` vs `live=289`) | **median `-2`, p95 `+4`, `0` at drain** | **INV-H5 verified** |
| Protected Gateway (`gateway-1`) | `EL99 = 19.6–23.0ms` | **`EL99 p50=21.7ms / p95=22.3ms / max=24.1ms`**, `CPU avg 17.8% / peak 36.2%`, `RAM 93.9 MiB` | Zero degradation |
| VM-2 Telemetry in PG (`INV-H2`) | `0` samples (blank charts) | **`181/181` samples with `sandboxHostCpuPct` (`1.1–99.7%`) & `sandboxMemPct` (`7.3–34.3%`)** | **INV-H2 verified** (`NONE_AIRGAPPED`, zero `DATABASE_URL`) |
| Post-Cleanup Tenant Parity (`INV-H6`) | `500` orphan NFS user dirs left behind | **`PG_USERS = 12`, `NFS_DIRS = 12` (`errors = 0`)** | **INV-H6 verified** |
| Sandbox Real `exit 0` Rate | `29.0%` (`20,265 / 69,980`) | **90s light: `98.9%` · 2h full load: `72.84%` (`73,072 / 100,320`)** | Under full saturation, Heavy `429` cascaded to Light `exitNZ` |
| True Sandbox Infrastructure Crashes | `35` real execution errors | **`0`** (`totalInfraFailed = totalTimedOut = 2,216`) | Zero `bwrap`/container crashes |
| Failure Breakdown | Mixed OOM / 503 / WS drop / timeout | **`turn_timeout = 2,180` (`99.95%`), `stall = 0`, `http_503 = 0`, `server_error = 0`, `other = 1`** | Single converged bottleneck |

### Per-Category 2h Results (All `210 / 210` Distinct Traces Exercised)
| Category | Passed | Total | Pass Rate | Turns |
|---|---:|---:|---:|---:|
| `coding-terminal` | 4,268 | 4,991 | 85.5% | 5,888 / 6,815 |
| `finance-docs` | 1,531 | 1,681 | 91.1% | 2,110 / 2,297 |
| `search-swarm` | 762 | 799 | 95.4% | 1,034 / 1,074 |
| `social-safety` | 456 | 481 | 94.8% | 622 / 649 |
| `tool-orchestration` | 1,454 | 2,030 | 71.6% | 1,941 / 2,710 |
| `workplace-office` | 3,569 | 4,142 | 86.2% | 4,857 / 5,593 |
| `writing-content` | 2,343 | 2,440 | 96.0% | 3,207 / 3,304 |

### Sandbox Tier Totals (2h Delta)
- **LIGHT (`sandbox-light-1`, 1 node)**: `admitted=69,039`, `ok=47,063`, `exitNZ=21,975`, `queued=34,586`, `w95=18,501ms`, `full=0`, `to=0`, `infraErr=0`.
- **HEAVY (`sandbox-heavy-1/2`, 2 nodes)**: `admitted=31,645`, `ok=26,369`, `exitNZ=5,273`, `queued=34,748`, `w95=60,006ms`, `full=68,297`, `to=2,216`, `infraErr=2,216` (`0` non-timeout crashes).

## 3. Root-Cause Findings Exposed by Real-Compute Load (Next Task Inputs)
1. **Unpartitioned VM-2 CPU + Host-Level Contention Bleeding into `light` Tier**: All 4 containers on VM-2 ran with `NanoCpus=0, Cpuset="", CpuShares=1024`; `resource-coordinator` used whole-host `sandboxHostCpuPct=99%` to clamp `sandbox-light-1` from `24 → 10` slots, driving Light queue P95 from `1ms` to `18.5s`.
2. **Stale Dual-Image Regex Classifier + Missing Per-Exec cgroup v2 CPU/Mem Caps**: `classifySandboxProfile` routed `660/1,335 (49.4%)` of bash commands—including `--version` and 50ms `bs4`/`sklearn` probes—into Heavy even though `sandbox-light-1` uses the identical `dsh-sandbox-heavy:v2` image; `systemd-run --user` was inactive in Docker so per-command `cpu.max`/`memory.max` was unenforced.
3. **Oversized Heavy Queue (`192`) + 3:1 Compute Deficit**: Single 8-vCPU VM-2 running 12 heavy + 10 light concurrent real compute processes saturated CPU (`load 22+`), causing `68,297` `429 Full` rejections, `2,216` 60s queue timeouts, `2,180` 180s turn timeouts (`99.95%` of all task failures), and `21,975` downstream Light `FileNotFoundError` cascade exits.
4. **Worker Cold-Ramp 503 Burst, `StatWatcher` Warning & Idle RSS Tail**: `782/791 (98.9%)` Gateway 503s occurred in the first 60s cold ramp (`bootLimit=1`); 2 `MaxListenersExceededWarning [StatWatcher]` lines appeared once per Worker at startup (non-growing); idle Worker RSS settled at `~870 MiB/worker` post-soak without an idle host TTL.
5. **`mock-llm` & Benchmark Harness Realism Gaps**:
   - `mock-llm` itself handled `233,590` requests / `55.05M` tokens at `200.1 tok/s` with `0` errors (`114.9 MiB` peak RAM, `3,110` genuine DSH background `job_output` polls), **but** (a) it advances `stepCursor` blindly on tool `429`/error instead of retrying or failing, masking broken runs as `PASSED` and triggering downstream `Exit≠0` cascades; (b) it ran co-located on VM-2 consuming `28% avg / 80% peak` CPU alongside sandboxes; (c) `executable` traces have shorter reasoning (`~3.3k` tok/session) and higher heavy-bash density than real human sessions, amplifying sandbox QPS by `2–4×`.

## 4. Clean Production Restoration Verified
- **VM-1**: Strictly 7 healthy prod containers (`gateway`, `control-plane`, `worker-1/2`, `postgres`, `redis`, `caddy`), `DSH_MOCK_LLM_URL=<UNSET>`, `minWorkers=2, maxWorkers=5, separateSandboxHost=true`.
- **VM-2**: Strictly 3 healthy prod sandboxes (`sandbox-light-1`, `sandbox-heavy-1/2`), `dsh-sandbox-mock-llm-1` removed, `NONE_AIRGAPPED`.
- **Data Integrity**: `users=12`, `provider_keys=2` (`pk_5ebb40638718470b`, `pk_cc22a7dae4a94e43`), `user_quotas=12`, `nfs_dirs=12`, `https://dsh.dongdesign.uk/health` HTTP `200`.
