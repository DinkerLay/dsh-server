# Kernel Isolation, Physical Core Partitioning & Fair Scheduling — Live GCP Verification Evidence

- **Task**: `20270102-sandbox-kernel-isolation-and-fair-scheduling` (L2/L3)
- **Date**: `2027-01-02`
- **Hardware (Strictly Unchanged — Zero Scale-Out)**:
  - **VM-1 (`dsh-server-vm`, `10.168.0.9`, GCP `e2-standard-8`, 8 vCPU / 16 GiB RAM)**: Protected `gateway-1` + `control-plane-1` + `postgres-1` + `redis-1` + `caddy-1` + Workers (`worker-1..2` prod, `worker-1..5` during 500U benchmark)
  - **VM-2 (`dsh-sandbox-vm`, `10.168.0.10`, `NONE_AIRGAPPED`, GCP `e2-standard-8`, 8 vCPU / 16 GiB RAM, Linux `7.0.0-1022-gcp`, Docker `29.10.2`, cgroup v2)**:
    - `sandbox-light-1`: `cpuset=0-1` (2 dedicated cores), `mem_limit=2 GiB`, `pids_limit=1024`, `cgroupns=private`, 16 slots (`12–24`), `4/user`, `64` queue, `30s` timeout, per-exec `0.75C / 512 MiB / 32 pids` + `3s` MLFQ demotion (`0.30C / weight=15`)
    - `sandbox-heavy-1`: `cpuset=2-6` (5 dedicated cores, unified M/M/c queue), `mem_limit=10 GiB`, `pids_limit=768`, `cgroupns=private`, 6 slots (`4–8`), `1/user` (`1–2`), `96` queue, `60s` timeout, per-exec `1.0C / 1024 MiB / 64 pids / swap=0 / oom.group=1`
    - `Core 7`: Reserved for Linux OS + NFSv4.2 kernel I/O (during benchmarks only, `mock-llm` pinned to `cpuset=7, cpus=0.75, mem=1.5 GiB`; removed on prod restore)
- **Commits Verified Live**:
  - `DinkerLay/dsh-server`: `ce69b2f` (includes `c96eb5d`, `1eaea2d`, `d6ecd79`, Linux 7.0 `mountinfo` RO cgroup2 fix `251e247`, empirical classifier calibration `ce69b2f`)
  - `DinkerLay/mock-llm`: `9f06c88` (`toolErrorPolicy: 'aware' | 'blind'`, `maxToolInfraRetries: 1`, `profile=executable`, 210 traces)

---

## 1. Live Linux 7.0 Kernel cgroup v2 Enforcement Proofs (VM-2)

Executed end-to-end through the native C proxy (`dsh-sandbox-proxy`) on VM-1 -> VPC HTTP/1.1 raw stream -> VM-2 `sandbox-runner` -> `bwrap-runner.sh` atomic `$$` enrollment into `/sys/fs/cgroup/exec/<execId>`:

| Proof | Target Pool & Limit | Workload | Observed Live Result | Verdict |
|---|---|---|---|---|
| **A2 (Hard CPU Cap, Zero GIL)** | `sandbox-heavy-1` (`cpu.max = 100000 100000`, 1.0C) | 2 forked Python `multiprocessing` processes spinning 2.0s (demanding `2.00` cores) | `wall=2.013s`, `total_2proc_cpu=1.970s`, **`eff_cores=0.98`**, `cgroup=0::/exec/sbx_b177f9ac5f7c7480` | **PASS** (hard-capped at 1.0 core inside 5-core container) |
| **B (Light MLFQ Live Demotion)** | `sandbox-light-1` (`0.5C` for `2.0s` -> auto-demote `0.25C / weight=15`) | 3.2s continuous Python CPU loop (theoretical `2.0*0.5 + 1.2*0.25 = 1.300s`) | `wall=3.200s`, **`cpu=1.320s`**, **`eff_cores=0.41`**, `totalDemotions` incremented live (`1 -> 2`) | **PASS** (within 1.5% of kernel theoretical math) |
| **C (Per-Exec Group OOM Kill)** | `sandbox-light-1` (`memory.max=512M`, `swap=0`, `oom.group=1`) | `bytearray(700 * 1024 * 1024)` (700 MiB allocation) | **`code=137`**, stderr: `dsh-sandbox: sandbox killed: exceeded per-command memory limit (512 MB)`, `totalOomKills` `0 -> 1`, daemon untouched | **PASS** (blast radius isolated to single exec cgroup) |

> **Real-Hardware Fix Captured During Bring-Up (`251e247`)**: On Linux `7.0.0-1022-gcp` + Docker `29.10.2` (`--cgroupns=private`), Node 24's `fs.mkdir('/sys/fs/cgroup/daemon', { recursive: true })` surfaced `ENOENT` instead of `EROFS` on the read-only cgroup2 mount. Fixed by proactively parsing `/proc/self/mountinfo` (`isMountReadOnlyInMountInfo`) before `mkdir` and remounting `/sys/fs/cgroup` `rw` inside the container-private cgroupns (`cap_add: [SYS_ADMIN]`, zero `privileged: true`).

---

## 2. Empirical Classifier Calibration Discovery (Run-1 -> Run-2)

During initial Run-1 (`500U / 250-Online`), routing heavy scientific/Office/ML Python import probes (`python3 -c "import pandas, seaborn, docx, pptx"` and `pytest --version`) into 2-core `sandbox-light-1` inverted the bottleneck: Heavy (`5` cores) idled at `60%` (`429=0`, `w95=515ms`), while Light (`2` cores) jammed at `12q64` (`43,844` Light 429s, `693` MLFQ demotions).

Single-core microbenchmark inside `dsh-sandbox-heavy:v2` on VM-2 revealed the true CPU cost:

| Command Pattern | Single-Core Measured CPU | Calibrated Tier (`ce69b2f`) |
|---|---:|---|
| `python3 --version` / `node -v` / `esbuild --version` | **`3–8 ms`** | **`light`** |
| `python3 -c "import json"` (stdlib) | **`34 ms`** | **`light`** |
| `python3 -c "from PIL import Image"` | **`52 ms`** | **`light`** |
| `python3 -c "from bs4 import BeautifulSoup"` (`bs4+lxml`) | **`221 ms`** | **`light`** |
| `docx + pptx` | `325 ms` | **`heavy`** |
| `openpyxl` / `fastapi+httpx` / `fitz+openpyxl` | `566–710 ms` | **`heavy`** |
| `yaml+lxml+scipy+sympy` / `reportlab+pdfplumber+pandas` | `1,052–1,260 ms` | **`heavy`** |
| `sqlite3+sklearn` / `numpy+pandas+scipy+reportlab+fitz` | `1,323–1,363 ms` | **`heavy`** |
| **`pytest --version`** (plugin autoload scan) | **`1,722 ms`** | **`heavy`** |
| `pandas+sympy+openpyxl+matplotlib` / `sklearn+pandas+numpy` / `pandas+seaborn+docx+pptx` | **`1,853–2,180 ms`** | **`heavy`** |

Calibrating `classifySandboxProfile` at the empirical `>= 300ms` cold-import boundary (`ce69b2f`) balanced the 1,335 commands cleanly to **`660` Light (`49.4%`, every command `<250ms`)** vs **`675` Heavy (`50.6%`)** and immediately drove Light queue P95 from `29,629ms` -> **`0ms`**!

---

## 3. Before / After Full Cluster Benchmark Comparison (Fixed Dual 8C16G)

### 3.1 Pre-Flight 90s Smoke (`20U / 10-Online / 1–2 Sessions`, `executable`)
- **Result**: **`43/43 PASSED (100%)`**, `Turns=57/57`, `First-Attempt=43/43 (100%)`, `503Backoffs=0`, `infraHealth=100%`, `commandExitZero=98.85% (343/347)`, `toolInfraAborts=0`, `StatWatcher=0` across all 5 Workers, `PG=12 / NFS=12`.

### 3.2 Within-Capacity Sustainable Envelope (`200U / 80-Online / 1–2 Sessions`, `116` Parallel Sessions, 180s, Honest `toolErrorPolicy=aware`)
- **Honest Task Pass Rate**: **`230 / 232 PASSED (99.14%)`** (`Turns = 296/298 = 99.3%`; `6/7` categories at **`100%`**, only `2` `turn_timeout`s on the same user running 2 heavy QBR sessions simultaneously under `perUser=1` fairness)
- **Failure Breakdown**: `sandbox_infra_error = 0`, `http_503 = 0`, `stall_timeout = 0`, `server_error = 0`, `turn_timeout = 2`
- **Sandbox Tiers**:
  - **LIGHT**: `admitted=900`, **`ok=900 (100.0% exit 0)`**, `exitNZ=0`, **`full=0`**, **`to=0`**, **`realInfraErr=0`**, `w95=816ms` (burst) / `0ms` (end)
  - **HEAVY**: `admitted=944`, **`ok=927 (98.2% exit 0)`**, `exitNZ=17` (intentional TDD red `pytest`), **`full=0`**, **`to=0`**, **`realInfraErr=0`**, `peakQ=95/96`
- **Protected Gateway & Workers**: `GW EL99=22.68ms` (`9%` CPU / `119.9 MiB`), `Worker Peak RSS=899.6 MiB`, `0` OOM / `0` restarts, `mock-llm toolInfraRetries=0 / toolInfraAborts=0`.

### 3.3 Extreme Overload Resilience (`500U / 250-Online / 1–2 Sessions`, `~310` Parallel Sessions, `1.8×` Physical Compute Demand)

| Metric | Pre-Overhaul Baseline (`8f135cc`, 2h, **blind** `mock-llm`) | Post-Overhaul Run-2 (`ce69b2f`, 17m / `1,042s`, **aware** `mock-llm`) | Improvement / Verdict |
|---|---:|---:|---|
| VM-2 Container Topology | 3 unpinned containers (`light-1` + `heavy-1/2`, no `cpuset`) | **2 pinned containers (`light-1` `0-1`, `heavy-1` `2-6`, `mock-llm` `7`)** | **Zero cross-tier CPU bleed (`INV-S1`)** |
| Per-Exec Kernel Isolation | None (`systemd-run` inactive in Docker) | **Native Linux cgroup v2 (`cpu, memory, pids`) + `cgroup.kill`** | **Verified live (`INV-S2`)** |
| **LIGHT Queue P95 Latency** | **`18,501 ms`** (clamped `24->10` by Heavy host CPU) | **`0 ms` steady / `338 ms` max** (slots held `16–20`, CPU P50 `25.4%`) | **55×–∞ faster (`INV-S1` + `INV-S4`)** |
| **LIGHT Real `exit 0` Rate** | `68.2%` (`47,063 / 69,038` — cascading `FileNotFoundError`) | **`99.84%`** (`4,287 / 4,294`, `429=0`, `to=0`, `realInfraErr=0`) | **+31.6 pp** |
| **HEAVY Real `exit 0` Rate** | `83.3%` (`26,369 / 31,642`) | **`96.5%`** (`3,604 / 3,735`, rest = intentional TDD red) | **+13.2 pp** |
| **HEAVY Queue Timeouts** | `2,216` (`7.0%` of admitted) | **`1`** (`0.027%` of `3,744` admitted) | **-99.95%** |
| **HEAVY Queue Wait P95** | `60,006 ms` (pegged at timeout ceiling) | **`30,926 ms` final / `37,439 ms` P50** | **-48%** |
| **True Sandbox Infra Crashes** | `0` (conflated with `2,216` timeouts & `68,297` 429s) | **`0`** (`totalExecInfraFailed=0`, cleanly separated in `/ops`) | **5-way honest metrics (`INV-S4`)** |
| **VM-2 Host Load Average (1m)** | **`22.8`** (severe CFS thrashing) | **`8.53` median / `7.6–7.9` steady / `10.74` max** | **2.7× lower load** |
| **VM-2 Useful Compute Efficiency** | `99.7%` host CPU wasted in thrashing | Heavy container **`94.1%` P50 / `98.3%` P95** of 5 cores; Light `25.4%` of 2 cores; Core 7 unstarved (`mock-llm` `20%`) | **Clean physical isolation** |
| **Worker `StatWatcher` Warnings** | `2` per Worker (`10` total across 5 Workers) | **`0` across all 5 Workers (`0, 0, 0, 0, 0`)** | **100% eliminated (`INV-S5`)** |
| **Worker Peak RSS / OOMs** | `1,386 MiB` / `0` OOM | **`1,218.7 MiB` / `0` OOM / `0` restarts** (`117` smooth pressure reaps) | **-167 MiB peak RSS** |
| **Protected Gateway `EL99`** | `p50=21.7ms / p95=22.3ms` | **`p50=21.61ms / p95=22.56ms / max=23.48ms`** | **Rock-solid flat** |
| **Task Pass Rate Semantics** | `86.8%` (*inflated*: blind `mock-llm` ignored `68,297` Heavy 429s!) | **`23.2%` honest under `1.8×` overload** (`1,523` honest `[MOCK_LLM_TOOL_INFRA_FAILURE]` aborts); **`99.14%` honest at `80`-online (`116` parallel) within physical capacity** | **Zero fake passes (`INV-S6`)** |

### Capacity Law Summary (Fixed Dual 8C16G Hardware — Zero Scale-Out)
- **Measured Heavy Physical Throughput (5 dedicated cores)**: `3,744` Heavy commands / `1,042s` = **`3.59` Heavy commands/sec** (`~1.35` CPU-sec/command).
- **Sustainable Real-Compute Envelope on 1× 8C16G Sandbox VM (`executable` @ `200 tok/s`)**: **`<= 80–90` concurrent online active users (`~120–135` parallel active sessions)** -> **`>= 99%` honest pass rate, `0` 429s, `0` timeouts, `0ms` Light P95**.
- **Under Extreme Overload (`250` online / `~310` parallel = `1.8×` physical CPU demand)**: Light tier SLA remains **`0ms` P95 / `99.84% exit 0`**, Heavy sustains `97%` pure compute efficiency (`load 8.5`, `96.5% exit 0`, `1` timeout), Gateway stays `21.6ms EL99`, Workers stay `0` OOM / `0` warnings, and excess Heavy demand fails fast and honestly via `429 Retry-After` backpressure rather than collapsing the VM.

---

## 4. Clean Production Restoration Verification

Verified `2027-01-02T09:09Z` immediately following benchmark completion:
- **VM-1 (`34.94.211.6`)**: Strictly `7` production containers (`gateway-1`, `control-plane-1`, `worker-1`, `worker-2`, `postgres-1`, `redis-1`, `caddy-1`), all healthy; `DSH_MOCK_LLM_URL=<UNSET>` and `StatWatcher=0` on both Workers; autoscale reset to `minWorkers=2, maxWorkers=5, separateSandboxHost=true, Heavy=[4,6,8]/perUser=[1,2], Light=[12,16,24]/perUser=[4,8]`.
- **VM-2 (`10.168.0.10`)**: Strictly `2` production containers (`sandbox-light-1` `cpuset=0-1`, `sandbox-heavy-1` `cpuset=2-6`), both `cgroupns=private` + `cgroupV2.enabled=true` (`["cpu","memory","pids"]`); `dsh-sandbox-mock-llm-1` removed and port `4900` closed; `NONE_AIRGAPPED` verified (outbound HTTPS blocked).
- **Data & Endpoint Parity**: `PG_USERS=12`, `PG_QUOTAS=12`, `NFS_DIRS=12`, `provider_keys=2` (`pk_5ebb40638718470b`, `pk_cc22a7dae4a94e43`), Control Plane `/health` = HTTP `200`, `https://dsh.dongdesign.uk/health` = HTTP `200`.
