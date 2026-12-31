# Round 1 Independent Adversarial L2 Review Findings (Batch 1)

Reviewer: Independent `self` Subagent (`856b2473729571d912e174bd12afda85`), isolated `/tmp` PoCs, zero modifications to main repo.
Verdict: `NEEDS_FIX` (5 P0, 4 P1, 2 P2).

| ID | Severity | Finding | Fix Applied |
|---|---|---|---|
| P0-1 | P0 | `moveFile(..., { hunks })` single-call 3x quota bypass (both within `workspace` and from `userTmp`) | Unified `moveFile` under `withLockedTargetPair` + `estimatePatchResultBytes` + `beginQuotaMutation` + actual post-move disk sizing |
| P0-2 | P0 | Concurrent same-file shrink/grow overwrites corrupt `dirSizeCache` -> unbounded 2.19x bypass (`PoC1`) / `+573 KiB` overcount (`PoC15`) | Added deadlock-free FIFO `withPathLocks` serializing quota admission, mutation, and `finishQuotaMutation` per canonical path |
| P0-3 | P0 | Torn read between `dirSizeCache` and `inFlightWriteBytes` (`PoC2A`, 1.64x) + stale `existingFileBytes` deleted during `forceRefresh` (`PoC3`, 1.46x) | Sequential `readFileSizeSafe` before scan; `min(beforeScan, afterScan)` across scans; single synchronous live `dirSizeCache + inFlightWriteBytes` admission check |
| P0-4 | P0 | `editText`/`patchText` CRLF `restore()` amplification bypass (`PoC5A`, `PoC5B`, `PoC6A`) + `editText(replaceAll)` TOCTOU (`PoC7`) | Exact `detectCrlf` + LF-normalized `estimateEditResultBytes` / `estimatePatchResultBytes` executed inside `withLockedTarget` |
| P0-5 | P0 | `calculateDirectorySizeBytes` `maxEntries = 50_000` silently fails open (`PoC10`, 2.88x) | Fail-closed: throws `FsError(..., 'FS_TOO_LARGE')` when `visited > maxEntries` |
| P1-1 | P1 | `pendingSizeScans` single-entry overwrite drops `positiveDelta` on superseded scan (`PoC8`, 1.15x) | Track all active scans in `activeScans: Map<string, Set<ActiveScanEntry>>` so every active scan accumulates positive deltas |
| P1-2 | P1 | `targetKey` vs `displayPath` symlink repoint mismatch with `SandboxedFileSystem.checkedTarget` (`PoC9`, 1.17x) | `withLockedTarget` re-resolves `target.displayPath` inside lock and passes canonical `lockedTarget` (`displayPath === canonPath`) to `super.*` |
| P1-3 | P1 | `moveFile` `sourceDeleted: false` undercounts cache (`PoC14`); `patchText` falsely rejects shrinking patches (`PoC6B`) | Account `outcome.sourceDeleted` in `moveFile`; use signed `newLines - oldLines` byte deltas in `estimatePatchResultBytes` |
| P1-4 | P1 | Asymmetric `userTmp` quota accounting (`PoC11`) & tautological Test 4 (`PoC12`) | Unified `workspace + userTmp` quota scanning & incremental accounting; fixed Test 4 to use `<15%` write asserting `rootScans.length === 1` |
| P2-1 | P2 | `docker-scaler.ts` `listEnvDriftedWorkers` / `scaleUpWorker` reuse didn't check `UV_THREADPOOL_SIZE` | Added `UV_THREADPOOL_SIZE` drift comparison in both methods |
| P2-2 | P2 | `calculateDirectorySizeBytes` NFS `DT_UNKNOWN` skip & weak Test 2 assertion | Added `lstat` fallback for `DT_UNKNOWN` entries; tightened Test 2 (`succeeded.length === 2` + actual disk bytes `<= 1 MiB`) |
