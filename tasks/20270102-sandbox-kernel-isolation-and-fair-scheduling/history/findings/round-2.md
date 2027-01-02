# Round-2 L2/L3 Adversarial Re-Review Findings & Resolution Ledger

- **Audited Commits**: `dsh-server@1eaea2d`, `mock-llm@9f06c88`
- **Reviewer**: Independent `self` subagent (`Kernel Isolation L2/L3 Reviewer`, conversation `954be6a5806407b2b795d3e29e92d0f0`)
- **Round-2 Verdicts**:
  - `DinkerLay/mock-llm` @ `9f06c88`: **PASS (`0 P0 / 0 P1 / 0 P2`)**
  - `DinkerLay/dsh-server` @ `1eaea2d`: `CHANGES_REQUESTED` (`0 P0`, `1 NEW P1`, `1 NEW P2`; all 15 Round-1 findings verified fixed)

| ID | Severity | Area | Summary | Resolution |
|---|---|---|---|---|
| `R2-P1-1` | P1 | `cgroup-exec.ts` | Periodic `staleCgroupSweepTimer` raced `allocate() -> active.set()` and `active.delete() -> wasOomKilled()`, risking deletion of live exec cgroup dirs. | Tracked `liveAllocations` inside `CgroupV2ExecManager` (`add()` before `mkdir`, `delete()` in `cleanup()` `finally`), checked in `sweepStaleExecDirs()`, and added unit regression test. |
| `R2-P2-1` | P2 | `dsh-sandbox-proxy.c` | Single-digit `Retry-After: 6..9` bypassed `max_val = 5` because `(5 - 9) / 10 == 0` in C integer division. | Added `digit > max_val` guard before `(max_val - digit) / 10` in `parse_bounded_uint()`. |
