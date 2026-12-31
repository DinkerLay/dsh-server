import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  calculateDirectorySizeBytes,
  runWithUserContext,
  StrictUserSandboxedFileSystem,
} from '@dsh-server/server-plugin'

type TestUserContext = Parameters<typeof runWithUserContext>[0]

function createMockFsContext(workspaceRoot: string, additionalWritableRoots?: string[]): any {
  return {
    reflect: { provide: () => {} },
    sandboxPolicy: {
      resolve: () => ({
        mode: 'workspace-write',
        workspaceRoot,
        ...(additionalWritableRoots ? { additionalWritableRoots } : {}),
      }),
      assertWritable: () => {},
      checkWrite: () => ({ allowed: true }),
    },
    provide: () => {},
    set: () => {},
    get: () => undefined,
    effect: () => () => {},
    scope: { effect: () => () => {} },
    on: () => () => {},
    inject: () => {},
  }
}

function makeUserCtx(userId: string, sandboxRoot: string, workspaceQuotaMb: number): TestUserContext {
  const now = new Date().toISOString()
  return {
    user: {
      id: userId,
      username: userId,
      displayName: userId,
      email: null,
      role: 'user',
      status: 'active',
      sandboxRoot,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    },
    quota: {
      userId,
      maxActiveSessions: 10,
      maxTotalActiveAgents: 20,
      maxSubagentsPerTree: 4,
      dailyRequestLimit: 1000,
      dailyTokenLimit: 10_000_000,
      workspaceQuotaMb,
      allowSandboxAuto: true,
      allowSandboxNetwork: false,
      allowByok: true,
      allowPlatformKeys: true,
      updatedAt: now,
    },
  }
}

describe('StrictUserSandboxedFileSystem: Singleflight + Hardened Quota Accounting (L2 C1/C3/C5)', () => {
  let tmpRoot: string
  let usersRoot: string

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-strict-fs-quota-'))
    usersRoot = path.join(tmpRoot, 'users')
    await fs.mkdir(usersRoot, { recursive: true })
  })

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it('1. Coalesces 10 concurrent writes via singleflight and avoids full rescan on subsequent sequential writes (INV-FS-1)', async () => {
    const ws = path.join(usersRoot, 'u_burst', 'workspace')
    const seedDir = path.join(ws, 'repo')
    await fs.mkdir(seedDir, { recursive: true })
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => fs.writeFile(path.join(seedDir, `f_${i}.txt`), `seed-${i}\n`)),
    )

    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_burst', ws, 50)

    const readdirSpy = vi.spyOn(fs, 'readdir')
    try {
      await runWithUserContext(userCtx, async () => {
        await Promise.all(
          Array.from({ length: 10 }, async (_, i) => {
            const target = await strictFs.resolve(path.join(ws, `concurrent_${i}.txt`), { cwd: ws })
            await strictFs.writeText(target, `hello concurrent ${i}\n`)
          }),
        )
        for (let i = 0; i < 10; i++) {
          const target = await strictFs.resolve(path.join(ws, `seq_${i}.txt`), { cwd: ws })
          await strictFs.writeText(target, `hello sequential ${i}\n`)
        }
      })

      const rootScans = readdirSpy.mock.calls.filter(([dirPath]) => path.resolve(String(dirPath)) === path.resolve(ws))
      expect(rootScans.length).toBe(1)

      for (let i = 0; i < 10; i++) {
        expect(await fs.readFile(path.join(ws, `concurrent_${i}.txt`), 'utf8')).toBe(`hello concurrent ${i}\n`)
        expect(await fs.readFile(path.join(ws, `seq_${i}.txt`), 'utf8')).toBe(`hello sequential ${i}\n`)
      }
    } finally {
      readdirSpy.mockRestore()
    }
  })

  it('2. Enforces strict workspaceQuotaMb under incremental writes, overwrites, and concurrent bursts (INV-FS-2)', async () => {
    const ws = path.join(usersRoot, 'u_quota', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_quota', ws, 1) // 1 MiB strict quota

    await runWithUserContext(userCtx, async () => {
      const chunk250k = 'A'.repeat(250 * 1024)
      for (let i = 0; i < 3; i++) {
        const target = await strictFs.resolve(path.join(ws, `base_${i}.bin`), { cwd: ws })
        await strictFs.writeText(target, chunk250k)
      }

      // Overwriting an existing 250 KiB file with same size -> net delta 0 -> succeeds!
      const overwriteTarget = await strictFs.resolve(path.join(ws, 'base_0.bin'), { cwd: ws })
      await strictFs.writeText(overwriteTarget, 'B'.repeat(250 * 1024))

      // Attempting +350 KiB (projected 1100 KiB > 1024 KiB) MUST fail with FS_TOO_LARGE
      const tooBigTarget = await strictFs.resolve(path.join(ws, 'too_big.bin'), { cwd: ws })
      await expect(strictFs.writeText(tooBigTarget, 'C'.repeat(350 * 1024))).rejects.toMatchObject({
        code: 'FS_TOO_LARGE',
      })

      // Concurrent burst: 750 KiB used, 274 KiB remaining; fire 5 concurrent 100 KiB writes -> EXACTLY 2 succeed!
      const chunk100k = new Uint8Array(100 * 1024).fill(65)
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, async (_, i) => {
          const t = await strictFs.resolve(path.join(ws, `burst_${i}.bin`), { cwd: ws })
          await strictFs.writeBytes(t, chunk100k)
        }),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      expect(succeeded.length).toBe(2)
      expect(rejected.length).toBe(3)
      for (const rej of rejected) {
        expect((rej.reason as { code?: string })?.code).toBe('FS_TOO_LARGE')
      }

      // Verify actual on-disk bytes strictly respect 1 MiB quota
      const actualDiskBytes = await calculateDirectorySizeBytes(ws)
      expect(actualDiskBytes).toBeLessThanOrEqual(1024 * 1024)
    })
  })

  it('3. Reconciles external bash writes and external bash deletes cleanly without bypass or false rejection (INV-FS-2)', async () => {
    const ws = path.join(usersRoot, 'u_ext', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_ext', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      const f1 = await strictFs.resolve(path.join(ws, 'big.bin'), { cwd: ws })
      await strictFs.writeText(f1, 'X'.repeat(900 * 1024))

      // External bash deletes big.bin -> cache is stale (900 KiB), writing 400 KiB triggers fresh rescan and SUCCEEDS!
      await fs.unlink(path.join(ws, 'big.bin'))
      const f2 = await strictFs.resolve(path.join(ws, 'after_rm.bin'), { cwd: ws })
      await strictFs.writeText(f2, 'Y'.repeat(400 * 1024))

      // External bash silently writes 550 KiB (actual usage 950 KiB, cache still thinks 400 KiB)
      await fs.writeFile(path.join(ws, 'bash_out.bin'), 'Z'.repeat(550 * 1024))
      const f3 = await strictFs.resolve(path.join(ws, 'bypass_attempt.bin'), { cwd: ws })
      await expect(strictFs.writeText(f3, 'W'.repeat(200 * 1024))).rejects.toMatchObject({
        code: 'FS_TOO_LARGE',
      })
    })
  })

  it('4. Delete decrements cached bytes incrementally without triggering an extra rescan (INV-FS-3, non-tautological)', async () => {
    const ws = path.join(usersRoot, 'u_del', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_del', ws, 1) // 1 MiB

    const readdirSpy = vi.spyOn(fs, 'readdir')
    try {
      await runWithUserContext(userCtx, async () => {
        // Seed 800 KiB (cold scan #1) -> cache now at 800 KiB
        const f1 = await strictFs.resolve(path.join(ws, 'temp.bin'), { cwd: ws })
        await strictFs.writeText(f1, 'D'.repeat(800 * 1024))
        // Delete decrements cache from 800 KiB -> 0 KiB
        await strictFs.deleteFile(f1)
        // Wait > 200ms (FRESH_SCAN_COALESCE_MS) so if cache were STILL 800 KiB, 800 + 100 = 900 KiB >= 85%
        // WOULD trigger rescan #2! Because delete decremented cache to 0, 100 KiB (< 15%) triggers ZERO extra scans!
        await new Promise((r) => setTimeout(r, 220))
        const f2 = await strictFs.resolve(path.join(ws, 'small_after_del.bin'), { cwd: ws })
        await strictFs.writeText(f2, 'E'.repeat(100 * 1024))
      })
      const rootScans = readdirSpy.mock.calls.filter(([dirPath]) => path.resolve(String(dirPath)) === path.resolve(ws))
      expect(rootScans.length).toBe(1)
    } finally {
      readdirSpy.mockRestore()
    }
  })

  it('5. Recovers cleanly from transient scan error and blocks moveFile quota bypass from userTmp (INV-FS-2 / INV-FS-3)', async () => {
    const userDir = path.join(usersRoot, 'u_err_move')
    const ws = path.join(userDir, 'workspace')
    const userTmp = path.join(userDir, 'tmp')
    await fs.mkdir(ws, { recursive: true })
    await fs.mkdir(userTmp, { recursive: true })

    let attempts = 0
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws, [userTmp]), {
      cwd: ws,
      usersRoot,
      sizeScanner: async () => {
        attempts++
        if (attempts === 1) throw new Error('EIO transient nfs hiccup')
        return 700 * 1024
      },
    })
    const userCtx = makeUserCtx('u_err_move', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      const f1 = await strictFs.resolve(path.join(ws, 'ok.txt'), { cwd: ws })
      await expect(strictFs.writeText(f1, 'hello')).rejects.toThrow(/EIO transient/)
      await strictFs.writeText(f1, 'hello')
      expect(attempts).toBe(2)

      // Out-of-band bash stages 400 KiB in sibling userTmp; moving it into workspace (700 + 400 = 1100 KiB > 1 MiB) MUST fail!
      const tmpFile = path.join(userTmp, 'staged.bin')
      await fs.writeFile(tmpFile, 'M'.repeat(400 * 1024))
      const srcTarget = await strictFs.resolve(tmpFile, { cwd: userTmp })
      const dstTarget = await strictFs.resolve(path.join(ws, 'smuggled.bin'), { cwd: ws })
      await expect(strictFs.moveFile(srcTarget, dstTarget, {})).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    })
  })

  it('6. Blocks moveFile(..., { hunks }) 3x quota bypass (within workspace & from userTmp) and accounts sourceDeleted=false (P0-1 / P1-3)', async () => {
    const userDir = path.join(usersRoot, 'u_move_hunks')
    const ws = path.join(userDir, 'workspace')
    const userTmp = path.join(userDir, 'tmp')
    await fs.mkdir(ws, { recursive: true })
    await fs.mkdir(userTmp, { recursive: true })

    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws, [userTmp]), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_move_hunks', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      // PoC4A: moveFile within workspace with 2 MiB hunk MUST reject with FS_TOO_LARGE
      const srcWsPath = path.join(ws, 'tiny.txt')
      await fs.writeFile(srcWsPath, 'a\n')
      const srcWs = await strictFs.resolve(srcWsPath, { cwd: ws })
      const dstWs = await strictFs.resolve(path.join(ws, 'giant.txt'), { cwd: ws })
      await expect(
        strictFs.moveFile(srcWs, dstWs, {
          hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['X'.repeat(2 * 1024 * 1024)], isEndOfFile: true }],
        }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })

      // PoC4B: moveFile from userTmp with 2 MiB hunk MUST reject with FS_TOO_LARGE
      const srcTmpPath = path.join(userTmp, 'tiny_tmp.txt')
      await fs.writeFile(srcTmpPath, 'a\n')
      const srcTmp = await strictFs.resolve(srcTmpPath, { cwd: userTmp })
      const dstWs2 = await strictFs.resolve(path.join(ws, 'giant2.txt'), { cwd: ws })
      await expect(
        strictFs.moveFile(srcTmp, dstWs2, {
          hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['Y'.repeat(2 * 1024 * 1024)], isEndOfFile: true }],
        }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })

      // Legitimate rename of a 600 KiB file inside 1 MiB workspace MUST succeed
      const bigSrc = await strictFs.resolve(path.join(ws, 'legit_600k.bin'), { cwd: ws })
      await strictFs.writeText(bigSrc, 'L'.repeat(600 * 1024))
      const bigDst = await strictFs.resolve(path.join(ws, 'legit_600k_renamed.bin'), { cwd: ws })
      const res = await strictFs.moveFile(bigSrc, bigDst, {})
      expect(res.sourceDeleted).toBe(true)
      expect(await calculateDirectorySizeBytes(ws)).toBeLessThanOrEqual(1024 * 1024)
    })
  })

  it('7. Serializes concurrent same-file shrink & grow overwrites without cache corruption or quota bypass (P0-2)', async () => {
    const ws = path.join(usersRoot, 'u_same_file_race', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_same_file_race', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      // PoC1: Seed 700 KiB base + 140 KiB victim; 7 concurrent 1-byte shrinks MUST NOT clamp cache to 0
      const base = await strictFs.resolve(path.join(ws, 'base.bin'), { cwd: ws })
      await strictFs.writeText(base, 'B'.repeat(700 * 1024))
      const victim = await strictFs.resolve(path.join(ws, 'victim.bin'), { cwd: ws })
      await strictFs.writeText(victim, 'V'.repeat(140 * 1024))

      await Promise.all(Array.from({ length: 7 }, () => strictFs.writeText(victim, 'x')))

      // Now 700 KiB is still on disk (324 KiB remaining). Firing 6 x 140 KiB writes MUST allow at most 2!
      const extra = await Promise.allSettled(
        Array.from({ length: 6 }, async (_, i) => {
          const t = await strictFs.resolve(path.join(ws, `after_shrink_${i}.bin`), { cwd: ws })
          await strictFs.writeText(t, 'E'.repeat(140 * 1024))
        }),
      )
      expect(extra.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(2)
      expect(await calculateDirectorySizeBytes(ws)).toBeLessThanOrEqual(1024 * 1024)
    })

    // PoC15: 5 concurrent 140 KiB writes to the SAME file MUST NOT overcount cache by +560 KiB
    const ws2 = path.join(usersRoot, 'u_same_file_grow', 'workspace')
    await fs.mkdir(ws2, { recursive: true })
    const strictFs2 = new StrictUserSandboxedFileSystem(createMockFsContext(ws2), { cwd: ws2, usersRoot })
    const userCtx2 = makeUserCtx('u_same_file_grow', ws2, 1) // 1 MiB
    await runWithUserContext(userCtx2, async () => {
      const target = await strictFs2.resolve(path.join(ws2, 'hot.bin'), { cwd: ws2 })
      await Promise.all(Array.from({ length: 5 }, () => strictFs2.writeText(target, 'G'.repeat(140 * 1024))))
      // Only 140 KiB is on disk -> 800 KiB write (total 940 KiB <= 1024 KiB) MUST succeed!
      const next = await strictFs2.resolve(path.join(ws2, 'next_800k.bin'), { cwd: ws2 })
      await strictFs2.writeText(next, 'N'.repeat(800 * 1024))
      expect(await calculateDirectorySizeBytes(ws2)).toBeLessThanOrEqual(1024 * 1024)
    })
  })

  it('8. Eliminates torn dirSizeCache+inFlight reads and stale existingFileBytes across forceRefresh (P0-3)', async () => {
    // PoC3: File a.bin (500 KiB) deleted externally while forceRefresh runs -> MUST NOT subtract stale 500 KiB!
    const ws = path.join(usersRoot, 'u_stale_existing', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    await fs.writeFile(path.join(ws, 'a.bin'), 'A'.repeat(500 * 1024))
    await fs.writeFile(path.join(ws, 'b.bin'), 'B'.repeat(500 * 1024))

    let scanNum = 0
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), {
      cwd: ws,
      usersRoot,
      sizeScanner: async (dir) => {
        scanNum += 1
        if (scanNum === 2) {
          // Simulate external bash unlinking a.bin right before forceRefresh scans disk
          await fs.unlink(path.join(ws, 'a.bin')).catch(() => {})
        }
        return calculateDirectorySizeBytes(dir)
      },
    })
    const userCtx = makeUserCtx('u_stale_existing', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      // Seed warm cache (scan #1 -> 1000 KiB) via tiny 1B write
      const tiny = await strictFs.resolve(path.join(ws, 'tiny.txt'), { cwd: ws })
      await strictFs.writeText(tiny, 't')

      // Now overwrite a.bin with 1000 KiB -> triggers forceRefresh (scan #2), which unlinks a.bin and sees 500 KiB (b.bin)
      // Since a.bin is gone after scan (min(500k, 0) = 0), 500 KiB + 1000 KiB = 1500 KiB > 1024 KiB -> MUST REJECT!
      const targetA = await strictFs.resolve(path.join(ws, 'a.bin'), { cwd: ws })
      await expect(strictFs.writeText(targetA, 'Z'.repeat(1000 * 1024))).rejects.toMatchObject({
        code: 'FS_TOO_LARGE',
      })
    })
  })

  it('9. Blocks editText & patchText CRLF amplification, replaceAll amplification & TOCTOU, while allowing shrinking patches (P0-4 / P1-3)', async () => {
    const ws = path.join(usersRoot, 'u_edit_patch', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_edit_patch', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      // 9a. editText(replaceAll=true) amplification (60 KiB -> ~1.5 MiB) -> FS_TOO_LARGE
      const expandTarget = await strictFs.resolve(path.join(ws, 'expand.txt'), { cwd: ws })
      await strictFs.writeText(expandTarget, 'a\n'.repeat(30_000))
      await expect(
        strictFs.editText(expandTarget, { oldString: 'a', newString: 'x'.repeat(50), replaceAll: true }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(expandTarget)

      // 9b. PoC5A: CRLF replaceAll '\r\n' -> '\n\n' doubles 600 KiB -> 1.2 MiB -> FS_TOO_LARGE
      const crlfTarget = await strictFs.resolve(path.join(ws, 'crlf_double.txt'), { cwd: ws })
      await strictFs.writeText(crlfTarget, '\r\n'.repeat(300 * 1024))
      await expect(
        strictFs.editText(crlfTarget, { oldString: '\r\n', newString: '\n\n', replaceAll: true }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(crlfTarget)

      // 9c. PoC5B & PoC6A: Mixed CRLF+LF (~603 KiB) -> single char 'a'->'b' restores ALL LFs to CRLF (~1.2 MiB) -> FS_TOO_LARGE!
      const mixedTarget = await strictFs.resolve(path.join(ws, 'mixed_eol.txt'), { cwd: ws })
      await strictFs.writeText(mixedTarget, '\r\n'.repeat(1500) + '\n'.repeat(600 * 1024) + 'a\n')
      await expect(
        strictFs.editText(mixedTarget, { oldString: 'a', newString: 'b', replaceAll: false }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await expect(
        strictFs.patchText(mixedTarget, [{ lineNumber: 1, oldLines: ['a'], newLines: ['b'], isEndOfFile: true }]),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(mixedTarget)

      // 9d. PoC6B: Shrinking patch deleting 300 KiB from 500 KiB file at 900 KiB usage MUST SUCCEED!
      const base400 = await strictFs.resolve(path.join(ws, 'base400.bin'), { cwd: ws })
      await strictFs.writeText(base400, 'B'.repeat(400 * 1024))
      const shrinkTarget = await strictFs.resolve(path.join(ws, 'shrink_me.txt'), { cwd: ws })
      const bigBlock = Array.from({ length: 300 }, (_, i) => `LINE_${String(i).padStart(4, '0')}_${'D'.repeat(1000)}`)
      const keepBlock = Array.from({ length: 200 }, (_, i) => `KEEP_${String(i).padStart(4, '0')}_${'K'.repeat(1000)}`)
      await strictFs.writeText(shrinkTarget, [...bigBlock, ...keepBlock].join('\n') + '\n')
      await strictFs.patchText(shrinkTarget, [
        { lineNumber: 1, oldLines: bigBlock, newLines: ['// trimmed'], isEndOfFile: false },
      ])
      expect(await calculateDirectorySizeBytes(ws)).toBeLessThan(700 * 1024)
    })
  })

  it('10. Enforces fail-closed maxEntries cap, multi-scan delta preservation, symlink repoint protection, and symmetric userTmp quota (P0-5 / P1-1 / P1-2 / P1-4)', async () => {
    // 10a. PoC10: calculateDirectorySizeBytes fails closed with FS_TOO_LARGE when entry cap is exceeded
    const floodDir = path.join(tmpRoot, 'entry_flood')
    await fs.mkdir(floodDir, { recursive: true })
    await Promise.all(Array.from({ length: 60 }, (_, i) => fs.writeFile(path.join(floodDir, `e_${i}`), '')))
    await expect(calculateDirectorySizeBytes(floodDir, 50)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })

    // 10b. PoC8: Superseded active scan S1 MUST still accumulate positiveDelta from concurrent writes
    const ws8 = path.join(usersRoot, 'u_superseded_scan', 'workspace')
    await fs.mkdir(ws8, { recursive: true })
    let scanSeq = 0
    let s1Started!: () => void
    const s1StartedP = new Promise<void>((r) => {
      s1Started = r
    })
    let releaseS1!: () => void
    const s1Gate = new Promise<void>((r) => {
      releaseS1 = r
    })
    const strictFs8 = new StrictUserSandboxedFileSystem(createMockFsContext(ws8), {
      cwd: ws8,
      usersRoot,
      sizeScanner: async () => {
        scanSeq += 1
        if (scanSeq === 2) {
          s1Started()
          await s1Gate
          return 500 * 1024 // Stale snapshot from before concurrent +280 KiB writes
        }
        return 500 * 1024
      },
    })
    await runWithUserContext(makeUserCtx('u_superseded_scan', ws8, 1), async () => {
      // Seed warm cache (scan #1)
      const init = await strictFs8.resolve(path.join(ws8, 'init.txt'), { cwd: ws8 })
      await strictFs8.writeText(init, 'ok')

      // Launch w1 (400 KiB >= 15%) -> triggers slow forceRefresh S1 (#2)
      const w1Target = await strictFs8.resolve(path.join(ws8, 'w1.bin'), { cwd: ws8 })
      const w1Promise = strictFs8.writeText(w1Target, 'W'.repeat(400 * 1024))
      await s1StartedP

      // Wait > 200ms (FRESH_SCAN_COALESCE_MS) then trigger S2 (#3) which overwrites latestPendingScan
      await new Promise((r) => setTimeout(r, 220))
      const w2Target = await strictFs8.resolve(path.join(ws8, 'w2_s2.bin'), { cwd: ws8 })
      await strictFs8.writeText(w2Target, 'S'.repeat(200 * 1024))

      // Complete another 140 KiB write while S1 is STILL running (+340 KiB total while S1 was active)
      const w3Target = await strictFs8.resolve(path.join(ws8, 'w3.bin'), { cwd: ws8 })
      await strictFs8.writeText(w3Target, 'T'.repeat(140 * 1024))

      // Release S1: S1 must see 500 + 340 = 840 KiB; 840 + 400 = 1240 KiB > 1024 KiB -> REJECT!
      releaseS1()
      await expect(w1Promise).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    })

    // 10c. PoC9: Symlink repointing target.displayPath between resolve() and writeText() MUST NOT bypass quota
    const ws9 = path.join(usersRoot, 'u_symlink_repoint', 'workspace')
    await fs.mkdir(ws9, { recursive: true })
    const strictFs9 = new StrictUserSandboxedFileSystem(createMockFsContext(ws9), { cwd: ws9, usersRoot })
    await runWithUserContext(makeUserCtx('u_symlink_repoint', ws9, 1), async () => {
      const existingPath = path.join(ws9, 'existing600k.bin')
      await strictFs9.writeText(await strictFs9.resolve(existingPath, { cwd: ws9 }), 'E'.repeat(600 * 1024))
      const aliasPath = path.join(ws9, 'alias.bin')
      await fs.symlink(existingPath, aliasPath)
      const resolvedAlias = await strictFs9.resolve(aliasPath, { cwd: ws9 })

      // Repoint symlink to brand_new.bin (0 bytes) before writeText
      await fs.unlink(aliasPath)
      await fs.symlink(path.join(ws9, 'brand_new.bin'), aliasPath)

      // 600 KiB existing + 600 KiB brand_new = 1200 KiB > 1024 KiB -> MUST REJECT!
      await expect(strictFs9.writeText(resolvedAlias, 'N'.repeat(600 * 1024))).rejects.toMatchObject({
        code: 'FS_TOO_LARGE',
      })
      expect(await calculateDirectorySizeBytes(ws9)).toBeLessThanOrEqual(1024 * 1024)
    })

    // 10d. PoC11: Unified symmetric quota across workspace + userTmp
    const userDir11 = path.join(usersRoot, 'u_tmp_symmetric')
    const ws11 = path.join(userDir11, 'workspace')
    const tmp11 = path.join(userDir11, 'tmp')
    await fs.mkdir(ws11, { recursive: true })
    await fs.mkdir(tmp11, { recursive: true })
    const strictFs11 = new StrictUserSandboxedFileSystem(createMockFsContext(ws11, [tmp11]), { cwd: ws11, usersRoot })
    await runWithUserContext(makeUserCtx('u_tmp_symmetric', ws11, 1), async () => {
      // Write 600 KiB in workspace + 350 KiB in userTmp = 950 KiB -> succeeds
      await strictFs11.writeText(await strictFs11.resolve(path.join(ws11, 'w.bin'), { cwd: ws11 }), 'W'.repeat(600 * 1024))
      const tFile = await strictFs11.resolve(path.join(tmp11, 't.bin'), { cwd: tmp11 })
      await strictFs11.writeText(tFile, 'T'.repeat(350 * 1024))

      // Attempting another 200 KiB in userTmp (950 + 200 = 1150 > 1024) MUST fail (no unbounded tmp escape!)
      await expect(
        strictFs11.writeText(await strictFs11.resolve(path.join(tmp11, 't2.bin'), { cwd: tmp11 }), 'X'.repeat(200 * 1024)),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })

      // Shrinking overwrite of existing 350 KiB file in userTmp -> 100 KiB MUST succeed (no false rejection!)
      await strictFs11.writeText(tFile, 'S'.repeat(100 * 1024))
      expect((await calculateDirectorySizeBytes(ws11)) + (await calculateDirectorySizeBytes(tmp11))).toBeLessThanOrEqual(
        1024 * 1024,
      )
    })
  })

  it('11. Blocks Round-2 patchText/moveFile bypasses (trimWhitespace, normalizePunctuation, embedded-LF, overlapping EOF hunks, no-hunk CRLF moveFile) and post-scan stale-delta undercount (R2-P0-1 / R2-P0-2 / R2-P1-1)', async () => {
    const ws = path.join(usersRoot, 'u_r2_regressions', 'workspace')
    await fs.mkdir(ws, { recursive: true })
    const strictFs = new StrictUserSandboxedFileSystem(createMockFsContext(ws), { cwd: ws, usersRoot })
    const userCtx = makeUserCtx('u_r2_regressions', ws, 1) // 1 MiB

    await runWithUserContext(userCtx, async () => {
      // R2_A1 & R2_A2: trimWhitespace padding in oldLines MUST NOT cancel 2 MiB newLines in patchText or moveFile
      const tinyPath = path.join(ws, 'tiny_ws.txt')
      await strictFs.writeText(await strictFs.resolve(tinyPath, { cwd: ws }), 'a\n')
      const tinyTarget = await strictFs.resolve(tinyPath, { cwd: ws })
      const trimHunk = {
        lineNumber: 1,
        oldLines: [' '.repeat(2 * 1024 * 1024) + 'a'],
        newLines: ['X'.repeat(2 * 1024 * 1024)],
        isEndOfFile: true,
      }
      await expect(strictFs.patchText(tinyTarget, [trimHunk])).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await expect(
        strictFs.moveFile(tinyTarget, await strictFs.resolve(path.join(ws, 'moved_ws.txt'), { cwd: ws }), {
          hunks: [trimHunk],
        }),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(tinyTarget)

      // R2_A3: normalizePunctuation 3-byte em-dash in oldLines MUST NOT cancel 1.5 MiB newLines
      const dashPath = path.join(ws, 'dashes.txt')
      await strictFs.writeText(await strictFs.resolve(dashPath, { cwd: ws }), '-'.repeat(500_000) + '\n')
      const dashTarget = await strictFs.resolve(dashPath, { cwd: ws })
      await expect(
        strictFs.patchText(dashTarget, [
          {
            lineNumber: 1,
            oldLines: ['\u2014'.repeat(500_000)],
            newLines: ['P'.repeat(1_500_000)],
            isEndOfFile: true,
          },
        ]),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(dashTarget)

      // R2_A4: Embedded '\n' inside hunk.newLines under CRLF file MUST account for 2x expansion
      const crlfPath = path.join(ws, 'crlf_embed.txt')
      await strictFs.writeText(await strictFs.resolve(crlfPath, { cwd: ws }), 'a\r\n')
      const crlfTarget = await strictFs.resolve(crlfPath, { cwd: ws })
      await expect(
        strictFs.patchText(crlfTarget, [
          { lineNumber: 1, oldLines: ['a'], newLines: ['\n'.repeat(600 * 1024)], isEndOfFile: true },
        ]),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(crlfTarget)

      // R2_A5: Repeated overlapping isEndOfFile=true hunks MUST NOT subtract oldLines multiple times
      const eofPath = path.join(ws, 'eof_overlap.txt')
      const line400k = 'L'.repeat(400 * 1024)
      await strictFs.writeText(await strictFs.resolve(eofPath, { cwd: ws }), line400k + '\n')
      const eofTarget = await strictFs.resolve(eofPath, { cwd: ws })
      await expect(
        strictFs.patchText(eofTarget, [
          { lineNumber: 1, oldLines: [line400k], newLines: ['pad', 'Y'.repeat(400 * 1024)], isEndOfFile: true },
          { lineNumber: 1, oldLines: [line400k], newLines: ['pad', 'Z'.repeat(400 * 1024)], isEndOfFile: true },
          { lineNumber: 1, oldLines: [line400k], newLines: ['pad', 'W'.repeat(400 * 1024)], isEndOfFile: true },
        ]),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(eofTarget)

      // R2_A6: moveFile WITHOUT hunks on mixed-CRLF file MUST account for CRLF restore amplification
      const mixedSrcPath = path.join(ws, 'mixed_move_src.txt')
      await strictFs.writeText(
        await strictFs.resolve(mixedSrcPath, { cwd: ws }),
        '\r\n'.repeat(1500) + '\n'.repeat(600 * 1024) + 'a\n',
      )
      await expect(
        strictFs.moveFile(
          await strictFs.resolve(mixedSrcPath, { cwd: ws }),
          await strictFs.resolve(path.join(ws, 'mixed_move_dst.txt'), { cwd: ws }),
          {},
        ),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      await strictFs.deleteFile(await strictFs.resolve(mixedSrcPath, { cwd: ws }))
    })

    // R2_A7: External unlink during scan MUST NOT let actualNetDelta subtract stale pre-scan existingBytes!
    const ws7 = path.join(usersRoot, 'u_r2_a7', 'workspace')
    await fs.mkdir(ws7, { recursive: true })
    await fs.writeFile(path.join(ws7, 'a.bin'), 'A'.repeat(500 * 1024))
    await fs.writeFile(path.join(ws7, 'b.bin'), 'B'.repeat(400 * 1024))
    let r2ScanCount = 0
    const strictFs7 = new StrictUserSandboxedFileSystem(createMockFsContext(ws7), {
      cwd: ws7,
      usersRoot,
      sizeScanner: async (dir) => {
        r2ScanCount += 1
        if (r2ScanCount === 1) {
          // Unlink a.bin during scan #1 -> scan returns 400 KiB (b.bin), effectiveReplacedBytes = 0
          await fs.unlink(path.join(ws7, 'a.bin')).catch(() => {})
        }
        return calculateDirectorySizeBytes(dir)
      },
    })
    await runWithUserContext(makeUserCtx('u_r2_a7', ws7, 1), async () => {
      // Overwriting a.bin with 500 KiB succeeds (400 + 500 = 900 KiB <= 1 MiB) and MUST set cache to 900 KiB (NOT 400 KiB!)
      await strictFs7.writeText(await strictFs7.resolve(path.join(ws7, 'a.bin'), { cwd: ws7 }), 'N'.repeat(500 * 1024))

      // Only 124 KiB remains -> 140 KiB write (< 15% of 1 MiB) MUST reject FS_TOO_LARGE (proving cache is 900 KiB, not 400 KiB)
      await expect(
        strictFs7.writeText(await strictFs7.resolve(path.join(ws7, 'overflow.bin'), { cwd: ws7 }), 'O'.repeat(140 * 1024)),
      ).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
      expect(await calculateDirectorySizeBytes(ws7)).toBeLessThanOrEqual(1024 * 1024)
    })
  })
})
