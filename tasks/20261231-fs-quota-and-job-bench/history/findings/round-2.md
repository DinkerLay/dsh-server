# Round 2 Independent Adversarial L2 Review Findings (Batch 1)

Reviewer: Independent `self` Subagent (`856b2473729571d912e174bd12afda85`), isolated `/tmp/review-batch1-r2`.
Round-1 PoC Re-Verification: **15/15 FIXED** + 100-concurrency deadlock/leak stress test **CLEAN**.
New Round-2 Verdict: `NEEDS_FIX` (2 P0, 1 P1).

| ID | Severity | Finding | Fix Applied |
|---|---|---|---|
| R2-P0-1 | P0 | Syntactic `estimatePatchResultBytes` bypassed by `trimWhitespace` (`R2_A1`/`R2_A2`, 3.00x), `normalizePunctuation` (`R2_A3`, 1.43x), embedded `\n` under CRLF (`R2_A4`, 1.17x), and overlapping `isEndOfFile: true` hunks (`R2_A5`, 1.17x) | Added `@deepseek-ai/dsh-fs-patch` (`0.4.0-rc.2`) dependency to `@dsh-server/server-plugin`; `estimatePatchResultBytes` now invokes real `applyHunks(norm, hunks)` + exact `restore` CRLF byte sizing; fail-closed cap branch never subtracts untrusted `oldLines` |
| R2-P0-2 | P0 | `moveFile` without `hunks` still triggers `dsh-util-file-operations` `readForEdit` + `restore(content, crlf)` (`R2_A6`, 1.17x bypass) | `moveFile` now runs `estimatePatchResultBytes(src.canonPath, hunks, srcBytes, maxQuotaBytes)` unconditionally (empty `hunks` computes exact CRLF restored byte size) |
| R2-P1-1 | P1 | Post-scan `actualNetDelta` subtracted stale pre-scan `existingBytes` after external deletion during scan (`R2_A7`, 1.29x bypass) | `QuotaWriteLease` now carries post-scan `effectiveReplacedBytes` and `effectiveReplacedByPath`; all mutating methods compute `actualNetDelta` against those clamped post-scan values |
