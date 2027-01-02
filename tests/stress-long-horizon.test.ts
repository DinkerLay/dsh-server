import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifySandboxProfile } from '@dsh-server/cluster-core'
import { ScopedWebServer, writeFetchResponse } from '../apps/worker/src/scoped-web-server.js'

const workerRequire = createRequire(path.resolve(process.cwd(), 'apps/worker/package.json'))
const { Context: CordisContext } = workerRequire('@deepseek-ai/cordis') as {
  Context: new () => { scope?: { dispose(): Promise<void> | void } }
}

describe('INV-S6: Unified-image CPU-cost sandbox profile calibration & safety guards', () => {
  it('routes >=300ms heavy Python stacks, opaque scripts, BASH_ENV/PYTHONSTARTUP & find -exec to heavy while keeping fast probes on light', () => {
    const heavyCommands: string[][] = [
      ['bash', '-c', 'python3 -c "import openpyxl; print(openpyxl.__version__)"'],
      ['bash', '-c', 'python3 -c "from docx import Document; print(Document)"'],
      ['bash', '-c', 'python3 -c "from pptx import Presentation; print(Presentation)"'],
      ['bash', '-c', 'python3 -c "from reportlab.pdfgen import canvas; print(canvas)"'],
      ['bash', '-c', 'python3 -c "import fitz; print(fitz.__doc__[:20])"'],
      ['bash', '-c', 'python3 -c "import pymupdf; print(pymupdf)"'],
      ['bash', '-c', 'python3 -c "import pypdf; print(pypdf)"'],
      ['bash', '-c', 'python3 -c "import pdfplumber; print(pdfplumber)"'],
      ['bash', '-c', 'python3 -c "import flask; print(flask.__version__)"'],
      ['bash', '-c', 'python3 -c "import fastapi, httpx; print(fastapi.__version__, httpx.__version__)"'],
      ['bash', '-c', 'python3 -c "import starlette, pydantic, uvicorn; print(pydantic.__version__)"'],
      ['bash', '-c', 'python3 -c "import jinja2, werkzeug; print(jinja2.__version__)"'],
      ['bash', '-c', 'python3 -c "import pdfminer, pypdfium2, mpmath; print(mpmath)"'],
      ['bash', '-c', 'python3 -c "import pydantic_core; print(pydantic_core)"'],
      ['bash', '-c', 'BASH_ENV=heavy.sh bash -c "echo ok"'],
      ['bash', '-c', 'PYTHONSTARTUP=heavy.py python3 -c "print(1)"'],
      ['bash', '-c', 'find . -exec rm {} +'],
      ['bash', '-c', 'python3 -RW ignore run.py'],
      ['bash', '-c', 'python3 -Rmpytest'],
      ['/bin/env', 'bash'],
    ]
    for (const argv of heavyCommands) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
  })

  it('keeps fast stdlib Python, Node, Git, SQLite3, version probes & unified-image lightweight probes on light', () => {
    const lightCommands: string[][] = [
      ['bash', '-c', 'ls -la && jq . data.json'],
      ['bash', '-c', 'git status -s && git log --oneline -5'],
      ['bash', '-c', 'sqlite3 app.db "SELECT count(*) FROM events;"'],
      ['bash', '-c', 'python3 -c "import json, csv, hashlib; print(hashlib.sha256(b\"ok\").hexdigest())"'],
      ['bash', '-c', 'node -e "console.log(JSON.stringify({ ok: true }))"'],
      ['bash', '-lc', 'g++ --version | head -n 1'],
      ['bash', '-lc', 'node -v && esbuild --version'],
      ['bash', '-lc', 'python3 -c "import bs4, requests, pytz; print(requests.__version__)"'],
      ['bash', '-lc', 'python3 -c "from PIL import Image; print(Image.__name__)"'],
    ]
    for (const argv of lightCommands) {
      expect(classifySandboxProfile(argv), `Expected light for: ${argv.join(' ')}`).toBe('light')
    }
  })
})

describe('INV-S7: Worker ScopedWebServer HTTP backpressure & Gateway/Worker requestTimeout=0', () => {
  it('pauses streaming reads in ScopedWebServer when res.write() returns false until drain fires', async () => {
    const ctx = new CordisContext()
    const webServer = new ScopedWebServer(ctx as never, { host: '127.0.0.1', port: 3081 })

    let readsIssued = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        readsIssued++
        if (readsIssued <= 4) {
          controller.enqueue(new Uint8Array(64).fill(readsIssued))
        } else {
          controller.close()
        }
      },
    })

    webServer.register({
      kind: 'exact',
      path: '/stream-test',
      auth: 'anonymous',
      resource: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    })

    let writeCalls = 0
    let pendingDrain = false
    const resEmitter = new EventEmitter() as unknown as ServerResponse & EventEmitter & {
      writableEnded: boolean
      destroyed: boolean
      closed: boolean
      headersSent: boolean
    }
    resEmitter.writableEnded = false
    resEmitter.destroyed = false
    resEmitter.closed = false
    resEmitter.headersSent = false
    resEmitter.writeHead = (() => {
      resEmitter.headersSent = true
      return resEmitter
    }) as never
    resEmitter.write = (() => {
      writeCalls++
      if (writeCalls === 1) {
        pendingDrain = true
        return false
      }
      return true
    }) as never
    resEmitter.end = (() => {
      resEmitter.writableEnded = true
      return resEmitter
    }) as never

    const req = {
      url: '/stream-test',
      method: 'GET',
      headers: {},
      socket: {},
    } as unknown as IncomingMessage

    const dispatchPromise = webServer.dispatchHttp(req, resEmitter)
    await new Promise((r) => setTimeout(r, 40))

    // While write #1 returned false and drain has NOT fired yet, write #2 MUST NOT have been called!
    expect(pendingDrain).toBe(true)
    expect(writeCalls).toBe(1)

    pendingDrain = false
    resEmitter.emit('drain')
    await dispatchPromise
    expect(writeCalls).toBe(4)
    expect(resEmitter.writableEnded).toBe(true)
    await ctx.scope?.dispose()
  })

  it('C5 Regression (P1-2): writeFetchResponse exits cleanly without hanging on drain error, sync write throw, or HEAD body cancel', async () => {
    type FakeRes = ServerResponse &
      EventEmitter & {
        writableEnded: boolean
        destroyed: boolean
        closed: boolean
        headersSent: boolean
      }
    const makeRes = (writeImpl: () => boolean): FakeRes => {
      const r = new EventEmitter() as unknown as FakeRes
      r.writableEnded = false
      r.destroyed = false
      r.closed = false
      r.headersSent = false
      r.writeHead = (() => {
        r.headersSent = true
        return r
      }) as never
      r.write = writeImpl as never
      r.end = (() => {
        r.writableEnded = true
        return r
      }) as never
      return r
    }

    // 1. Emitting `error` during drain wait (even with destroyed=false!) MUST break immediately and cancel+unlock stream
    let canceledOnErr = false
    let pulls = 0
    const errStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++
        ctrl.enqueue(new Uint8Array(16).fill(pulls))
      },
      cancel() {
        canceledOnErr = true
      },
    })
    const errRes = makeRes(() => false)
    errRes.on('error', () => {
      // keep destroyed=false intentionally to reproduce the P1-2 hang condition
    })
    const ac1 = new AbortController()
    const pErr = writeFetchResponse(errRes, new Response(errStream), false, ac1.signal)
    await new Promise((r) => setTimeout(r, 20))
    errRes.emit('error', new Error('EPIPE'))
    await pErr
    expect(canceledOnErr).toBe(true)
    expect(errStream.locked).toBe(false)

    // 2. Synchronous `res.write()` throw MUST break cleanly, cancel upstream stream, and release reader lock
    let canceledOnThrow = false
    const throwStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(8))
      },
      cancel() {
        canceledOnThrow = true
      },
    })
    const throwRes = makeRes(() => {
      throw new Error('ERR_STREAM_WRITE_AFTER_END')
    })
    await writeFetchResponse(throwRes, new Response(throwStream), false, new AbortController().signal)
    expect(canceledOnThrow).toBe(true)
    expect(throwStream.locked).toBe(false)

    // 3. HEAD request MUST cancel `response.body` so upstream resources are not leaked
    let canceledOnHead = false
    const headStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(8))
      },
      cancel() {
        canceledOnHead = true
      },
    })
    const headRes = makeRes(() => true)
    await writeFetchResponse(headRes, new Response(headStream), true, new AbortController().signal)
    expect(canceledOnHead).toBe(true)

    // 4. P1-6: Pre-aborted/pre-destroyed response MUST NOT call writeHead and MUST cancel response.body
    let writeHeadCalled = false
    let canceledOnPreAbort = false
    const preAbortStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(8))
      },
      cancel() {
        canceledOnPreAbort = true
      },
    })
    const preAbortRes = makeRes(() => true)
    preAbortRes.destroyed = true
    preAbortRes.writeHead = (() => {
      writeHeadCalled = true
      return preAbortRes
    }) as never
    const preAc = new AbortController()
    preAc.abort()
    await writeFetchResponse(preAbortRes, new Response(preAbortStream), false, preAc.signal)
    expect(writeHeadCalled).toBe(false)
    expect(canceledOnPreAbort).toBe(true)

    // 5. P1-6 & R6-P1-2: If writeHead throws on an open connection, response.body MUST be cancelled AND error propagated (no bogus 200 OK)
    let canceledOnWriteHeadThrow = false
    const whThrowStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(8))
      },
      cancel() {
        canceledOnWriteHeadThrow = true
      },
    })
    const whThrowRes = makeRes(() => true)
    whThrowRes.writeHead = (() => {
      throw new Error('ERR_HTTP_HEADERS_SENT')
    }) as never
    await expect(
      writeFetchResponse(whThrowRes, new Response(whThrowStream), false, new AbortController().signal),
    ).rejects.toThrow('ERR_HTTP_HEADERS_SENT')
    expect(canceledOnWriteHeadThrow).toBe(true)
  })

  it('sets server.timeout=0 for unlimited SSE/WS streaming and enforces bounded keepAliveTimeout < headersTimeout <= requestTimeout <= 300_000 in Gateway and Worker', async () => {
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    const wkSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/worker/src/server.ts'), 'utf8')
    const readTimeout = (src: string, prop: string): number => {
      const m = new RegExp(`server\\.${prop}\\s*=\\s*([0-9_]+)`).exec(src)
      expect(m, `Expected server.${prop} assignment`).not.toBeNull()
      return Number(m![1]!.replaceAll('_', ''))
    }
    expect(gwSrc).toMatch(/server\.timeout\s*=\s*0/)
    expect(wkSrc).toMatch(/server\.timeout\s*=\s*0/)
    for (const [label, src] of [
      ['gateway', gwSrc],
      ['worker', wkSrc],
    ] as const) {
      const ka = readTimeout(src, 'keepAliveTimeout')
      const hdr = readTimeout(src, 'headersTimeout')
      const req = readTimeout(src, 'requestTimeout')
      expect(hdr, `${label} headersTimeout > keepAliveTimeout`).toBeGreaterThan(ka)
      expect(hdr, `${label} headersTimeout <= requestTimeout`).toBeLessThanOrEqual(req)
      expect(req, `${label} requestTimeout <= 300_000`).toBeLessThanOrEqual(300_000)
    }
  })
})

describe('INV-S8: 400K-500K long-horizon bench context window & stress-exec profile wiring', () => {
  it('configures 400K-500K default context window and MOCK_LLM_SSE_INTEGRITY_MARKER in bench compose overlays', async () => {
    const benchYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.bench.yml'), 'utf8')
    const vpcYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.bench.vpc.yml'), 'utf8')
    const sbxYml = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.sandbox-vm.yml'), 'utf8')

    const mBench = /DSH_MOCK_LLM_CONTEXT_WINDOW:\s*\$\{DSH_MOCK_LLM_CONTEXT_WINDOW:-(\d+)\}/.exec(benchYml)
    const mVpc = /DSH_MOCK_LLM_CONTEXT_WINDOW:\s*\$\{DSH_MOCK_LLM_CONTEXT_WINDOW:-(\d+)\}/.exec(vpcYml)
    expect(mBench, 'docker-compose.bench.yml must wire DSH_MOCK_LLM_CONTEXT_WINDOW').not.toBeNull()
    expect(mVpc, 'docker-compose.bench.vpc.yml must wire DSH_MOCK_LLM_CONTEXT_WINDOW').not.toBeNull()

    const winBench = Number(mBench![1])
    const winVpc = Number(mVpc![1])
    expect(winBench).toBeGreaterThanOrEqual(400_000)
    expect(winBench).toBeLessThanOrEqual(500_000)
    expect(winVpc).toBeGreaterThanOrEqual(400_000)
    expect(winVpc).toBeLessThanOrEqual(500_000)

    expect(benchYml).toContain('MOCK_LLM_SSE_INTEGRITY_MARKER:')
    expect(sbxYml).toContain('MOCK_LLM_SSE_INTEGRITY_MARKER:')
  })
})

describe('INV-S9: 100-200 turn long-horizon SSE integrity, turn-bucket degradation & tool tracking', () => {
  it('verifies [SSE_OK] integrity over >64 KiB stream payloads and computes 100-200 turn degradation buckets', async () => {
    const modPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const mod = (await import(modPath)) as typeof import('../benchmarks/long-horizon-metrics.js')

    // Sliding tail window never truncates final marker even after 80 KiB of streamed frames
    const buf = mod.createTailWindowBuffer(4096)
    const longProse = 'A'.repeat(70_000) + ' final summary line.'
    const expectedHash = crypto.createHash('sha256').update(longProse.trim(), 'utf8').digest('hex').slice(0, 8)
    const anchor = `\n[SSE_OK|t=142|s=6|h=${expectedHash}]`
    const fullText = longProse + anchor
    for (let i = 0; i < fullText.length; i += 1024) {
      buf.append(fullText.slice(i, i + 1024))
    }
    expect(buf.totalChars()).toBe(fullText.length)
    expect(buf.tail()).toContain(`[SSE_OK|t=142|s=6|h=${expectedHash}]`)

    const okRes = mod.verifySseIntegrityText(fullText, 142)
    expect(okRes.valid).toBe(true)
    expect(okRes.turn).toBe(142)
    expect(okRes.steps).toBe(6)

    const badRes = mod.verifySseIntegrityText(longProse.slice(0, -5) + anchor, 142)
    expect(badRes.valid).toBe(false)

    // Turn bucket degradation across 200 turns
    const samples = Array.from({ length: 200 }, (_, i) => ({
      turnNumber: i + 1,
      ttftMs: 120 + i,
      turnMs: 1500 + i * 5,
      maxInterFrameGapMs: 40 + Math.floor(i / 4),
      streamFrames: 80,
      toolCalls: 4,
      toolErrors: i === 50 ? 1 : 0,
      sseIntegrityOk: true,
      workerRssMb: 300 + i * 0.5,
    }))
    const buckets = mod.computeTurnBucketDegradation(samples)
    expect(buckets.map((b) => b.bucket)).toEqual(['T1-20', 'T21-50', 'T51-100', 'T101-150', 'T151-200'])
    expect(buckets[0]!.turns).toBe(20)
    expect(buckets[4]!.turns).toBe(50)
    expect(buckets[4]!.sseIntegrityPassPct).toBe(100)
  })

  it('C5 Regression (P1-3, P1-4, P2-4): reasoning delta rejection, string message.content, dual-source integrity, preflight, and long-horizon retries/concurrency', async () => {
    const modPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const mod = (await import(modPath)) as typeof import('../benchmarks/long-horizon-metrics.js')

    // P1-3a: reasoning/thinking stream frames MUST NEVER contaminate streamed text
    expect(mod.extractAssistantStreamTextDelta({ type: 'reasoning-delta', delta: { text: 'secret thought' } })).toBe('')
    expect(mod.extractAssistantStreamTextDelta({ kind: 'thinking_delta', delta: { content: 'chain of thought' } })).toBe('')
    expect(mod.extractAssistantStreamTextDelta({ type: 'delta', delta: { type: 'thinking', text: 'internal' } })).toBe('')
    expect(mod.extractAssistantStreamTextDelta({ type: 'text-delta', delta: 'hello world' })).toBe('hello world')

    // P1-3b: plain-string `data.message.content` extraction
    expect(mod.extractAssistantMessageText({ data: { message: { content: 'plain string body' } } })).toBe('plain string body')

    // P1-3c: verifyTurnSseIntegrity falls back cleanly from stale/incomplete message text to valid streamed text (and vice versa)
    const body = 'Completed step cleanly.'
    const h = crypto.createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 8)
    const signed = `${body}\n[SSE_OK|t=5|s=3|h=${h}]`
    expect(mod.verifyTurnSseIntegrity('stale intermediate prose', signed, 5).valid).toBe(true)
    expect(mod.verifyTurnSseIntegrity(signed, 'partial stream', 5).valid).toBe(true)
    expect(mod.verifyTurnSseIntegrity('no anchor', 'also no anchor', 5).valid).toBe(false)

    // P1-4: preflight fails fast on explicit --verify-sse-integrity when mock-llm has sseIntegrityMarker=false,
    // and warns + auto-disables when only implied by --mode=long-horizon
    expect(() =>
      mod.resolveSseIntegrityPreflight({
        verifySseIntegrity: true,
        explicitVerifyIntegrity: true,
        mockSseIntegrityMarker: false,
        mockProfile: 'balanced',
      }),
    ).toThrow(/sseIntegrityMarker=false/)
    const autoDisabled = mod.resolveSseIntegrityPreflight({
      verifySseIntegrity: true,
      explicitVerifyIntegrity: false,
      mockSseIntegrityMarker: false,
      mockProfile: 'balanced',
    })
    expect(autoDisabled.enabled).toBe(false)
    expect(autoDisabled.warning).toContain('sseIntegrityMarker=false')
    expect(
      mod.resolveSseIntegrityPreflight({
        verifySseIntegrity: true,
        explicitVerifyIntegrity: true,
        mockSseIntegrityMarker: true,
        mockProfile: 'stress-exec',
      }).enabled,
    ).toBe(true)

    // P2-4: long-horizon default 503 retries = 6 and steady-state concurrency sampling enabled
    expect(mod.resolveEffectiveMax503Retries('long-horizon')).toBe(6)
    expect(mod.resolveEffectiveMax503Retries('long-horizon', 2)).toBe(2)
    expect(mod.resolveEffectiveMax503Retries('fixed')).toBe(0)
    expect(
      mod.shouldRecordSteadyStateConcurrencySample({
        mode: 'long-horizon',
        elapsedMs: 100,
        userStaggerMs: 4000,
        nowMs: Date.now(),
        soakStopAt: 0,
        drainCursor: 0,
        drainQueueLen: 0,
        liveRunning: 5,
      }),
    ).toBe(true)
  })

  it('C5 Clean-Audit Regression (P1-1..P1-4, P2-1, P2-5): real DSH 0.4.0 stream/tool wire shapes, cross-stream state-1 guard, undefined preflight & opaque script routing', async () => {
    const modPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const mod = (await import(modPath)) as typeof import('../benchmarks/long-horizon-metrics.js')

    // P1-1 & P1-3: real DSH 0.4.0 SessionAssistantStreamFrame (`start`, wrapped `chunk`, reasoning vs text)
    expect(mod.isAssistantStreamContentFrame({ type: 'start', attemptId: 'a1', revision: 1, startedAfterSeq: 0 })).toBe(false)
    expect(mod.isAssistantStreamContentFrame({ type: 'end', attemptId: 'a1' })).toBe(false)
    expect(mod.extractAssistantStreamTextDelta({ type: 'start', attemptId: 'a1', revision: 1 })).toBe('')

    const realTextChunk = {
      type: 'chunk',
      attemptId: 'a1',
      revision: 1,
      index: 2,
      time: Date.now(),
      chunk: { type: 'text-delta', index: 0, text: 'Hello real DSH 0.4.0\n[SSE_OK|t=1|s=2|h=abcd1234]' },
    }
    const realReasoningChunk = {
      type: 'chunk',
      attemptId: 'a1',
      revision: 1,
      index: 1,
      time: Date.now(),
      chunk: { type: 'reasoning-delta', index: 0, text: 'Private reasoning' },
    }
    expect(mod.isAssistantStreamContentFrame(realTextChunk)).toBe(true)
    expect(mod.isAssistantStreamContentFrame(realReasoningChunk)).toBe(true)
    expect(mod.extractAssistantStreamTextDelta(realTextChunk)).toBe('Hello real DSH 0.4.0\n[SSE_OK|t=1|s=2|h=abcd1234]')
    expect(mod.extractAssistantStreamTextDelta(realReasoningChunk)).toBe('')

    // P1-2: real DSH 0.4.0 `tool/result` errors (`data.message.isError`, `data.error`, and `dsh-tool-bash` non-zero/signal/timeout markers)
    expect(
      mod.isToolResultError({
        type: 'tool/result',
        data: {
          message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'old_string not found' }] },
          error: { name: 'ToolError', code: 'EDIT_NOT_FOUND' },
        },
      }),
    ).toBe(true)
    expect(
      mod.isToolResultError({
        type: 'tool/result',
        data: {
          message: { role: 'tool', isError: false, content: [{ type: 'text', text: '[stderr]\nfailed\n[exit code: 1]' }] },
        },
      }),
    ).toBe(true)
    expect(
      mod.isToolResultError({
        type: 'tool/result',
        data: {
          message: { role: 'tool', isError: false, content: [{ type: 'text', text: 'hung\n[timed out after 30000ms]' }] },
        },
      }),
    ).toBe(true)
    expect(
      mod.isToolResultError({
        type: 'tool/result',
        data: {
          message: { role: 'tool', isError: false, content: [{ type: 'text', text: 'ALL_OK\n' }] },
        },
      }),
    ).toBe(false)

    // P1-4: Cross-stream `follow-1` beats `state-1` on Turn 1 -> Turn 1 delayed `state-1` MUST be ignored on Turn 2
    const guard = mod.createStateStreamGuard()
    guard.onTurnStart()
    guard.onFollowTurnActivity(10) // Turn 1 assistant/message + turn/end arrived before state-1
    guard.onTurnSettled(true) // settledBeforeStateIdle = true
    guard.onTurnStart() // Turn 2 starts immediately (turnThinkMs=0)
    // Delayed Turn-1 state-1 pair (without cursor OR with stale cursor <= 10) MUST return 'ignore'
    expect(guard.onStateUpdate({ running: true })).toBe('ignore')
    expect(guard.onStateUpdate({ running: false })).toBe('ignore')
    // Turn 2's real state-1 cycle transitions cleanly
    expect(guard.onStateUpdate({ running: true, cursor: 11 })).toBe('running')
    expect(guard.onStateUpdate({ running: false, cursor: 14 })).toBe('idle')

    // P2-5: undefined mockSseIntegrityMarker (older mock-llm) throws on explicit flag and warns+disables on implicit
    expect(() =>
      mod.resolveSseIntegrityPreflight({
        verifySseIntegrity: true,
        explicitVerifyIntegrity: true,
        mockSseIntegrityMarker: undefined,
        mockProfile: 'balanced',
      }),
    ).toThrow(/missing\/undefined/)
    const undefAuto = mod.resolveSseIntegrityPreflight({
      verifySseIntegrity: true,
      explicitVerifyIntegrity: false,
      mockSseIntegrityMarker: undefined,
      mockProfile: 'balanced',
    })
    expect(undefAuto.enabled).toBe(false)
    expect(undefAuto.warning).toContain('missing/undefined')

    // P2-1: Opaque script invocations & >=300ms heavy Python stacks route to heavy while inline -c stays light
    const heavyBypasses: string[][] = [
      ['bash', '-c', 'python3 -W ignore build_pack.py'],
      ['bash', '-c', 'python3 -X utf8 make_qbr.py'],
      ['bash', '-c', 'python3.11 make_qbr.py'],
      ['bash', '-c', 'python3 -- make_qbr.py'],
      ['bash', '-c', 'bash -o errexit build.sh'],
      ['bash', '-c', 'python3 -c "import flask, werkzeug, jinja2; print(1)"'],
      ['bash', '-c', 'python3 -c "import pdfminer, mpmath, pydantic; print(1)"'],
    ]
    for (const argv of heavyBypasses) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
    expect(classifySandboxProfile(['bash', '-c', 'python3 -c "print(\'build_pack.py\')"'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'cat build_pack.py'])).toBe('light')
  })

  it('C5 Clean-Audit Round-4 Regression (R4-P1-2..P1-4, R4-P2-1..P2-4): mid-stream destroy, coalesced state-1 cascade, DSH 0.4.0 sandbox markers, non-content chunks, shell wrappers & multi-Set-Cookie', async () => {
    const modPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const mod = (await import(modPath)) as typeof import('../benchmarks/long-horizon-metrics.js')
    const scopedMod = await import('../apps/worker/src/scoped-web-server.js')

    // R4-P1-3: Coalesced state-1 on Turn 1 MUST NOT cause cascading dropped `running: true` on Turn 2
    const guard = mod.createStateStreamGuard()
    guard.onFollowSeq(0) // initial snapshot cursor
    guard.onTurnStart()
    // Turn 1 runs so fast state-1 coalesces running:true->false into a single running:false at cursor=10
    expect(guard.onStateUpdate({ running: false, cursor: 10 })).toBe('ignore')
    guard.onFollowTurnActivity(10) // Turn 1 turn/end seq=10
    guard.onTurnSettled(true) // settledBeforeStateIdle = true
    // Turn 2 starts immediately (turnThinkMs=0), state-1 arrives BEFORE follow-1 with cursor=11 > turnMinCursor(10)
    guard.onTurnStart()
    expect(guard.onStateUpdate({ running: true, cursor: 11 })).toBe('running')
    expect(guard.sawRunningForActiveTurn()).toBe(true)
    expect(guard.onStateUpdate({ running: false, cursor: 15 })).toBe('idle')

    // R4-P1-4: Real DSH 0.4.0 `@deepseek-ai/dsh-sandbox` & `@deepseek-ai/dsh-tool-bash` failure markers
    const realDshFailureOutputs = [
      'error\n[sandbox: file access denied under workspace-write mode]',
      '[sandbox: the sandbox runner itself failed under workspace-write mode — the command did not run; this is a sandbox problem, not a command failure]',
      'interrupted\n[stopped: user requested cancel]',
    ]
    for (const txt of realDshFailureOutputs) {
      expect(
        mod.isToolResultError({
          type: 'tool/result',
          data: { message: { role: 'tool', isError: false, content: [{ type: 'text', text: txt }] } },
        }),
        `Expected error=true for marker: ${txt}`,
      ).toBe(true)
    }

    // R4-P2-1: Non-content wrapped chunks (`usage`, `finish`, `error`) must NOT count as content frames
    expect(
      mod.isAssistantStreamContentFrame({
        type: 'chunk',
        chunk: { type: 'finish', reason: { kind: 'error' } },
      }),
    ).toBe(false)
    expect(
      mod.isAssistantStreamContentFrame({
        type: 'chunk',
        chunk: { type: 'usage', inputTokens: 100, outputTokens: 0 },
      }),
    ).toBe(false)
    expect(
      mod.isAssistantStreamContentFrame({
        type: 'chunk',
        chunk: { type: 'tool-call-delta', index: 0, argumentsDelta: '{}' },
      }),
    ).toBe(true)

    // R4-P2-2: Subshells, wrappers, nested `bash -c` carrying heavy scripts & heavy transitive imports route to 'heavy'
    const r4HeavyCases: string[][] = [
      ['bash', '-c', '(python3 -W ignore build_pack.py)'],
      ['bash', '-c', 'timeout 30 python3 -W ignore build_pack.py'],
      ['bash', '-c', 'exec python3 -W ignore build_pack.py'],
      ['bash', '-c', 'bash -c "python3 -W ignore build_pack.py"'],
      ['bash', '-c', 'python3 -c "import pydantic_core, jinja2; print(1)"'],
    ]
    for (const argv of r4HeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
    // Inline heredoc & piped inline `-c` must remain eligible for `light`
    expect(classifySandboxProfile(['bash', '-c', "python3 - <<'EOF'\nimport json\nprint(1)\nEOF"])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'echo \'{"a":1}\' | python3 -c "import sys, json; print(json.load(sys.stdin))"'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'cd repo && ([ -d .git ] || git init -q)'])).toBe('light')

    // R4-P1-2 & R4-P2-3: Real HTTP server with `server.timeout = 0` must terminate client promptly on mid-stream
    // ReadableStream error (via `res.destroy(err)` when headersSent) and preserve multiple `Set-Cookie` headers
    const server = http.createServer((req, res) => {
      void (async () => {
        try {
          if (req.url === '/multi-cookie') {
            const h = new Headers({ 'content-type': 'text/plain' })
            h.append('set-cookie', 'a=1; Path=/')
            h.append('set-cookie', 'b=2; Path=/')
            const ac = new AbortController()
            await scopedMod.writeFetchResponse(res, new Response('ok', { status: 200, headers: h }), false, ac.signal)
            if (!res.writableEnded && !res.destroyed) res.end()
            return
          }
          let chunkCount = 0
          const failingStream = new ReadableStream<Uint8Array>({
            pull(controller) {
              chunkCount++
              if (chunkCount === 1) {
                controller.enqueue(new TextEncoder().encode('chunk-1\n'))
              } else {
                controller.error(new Error('boom-midstream'))
              }
            },
          })
          const ac = new AbortController()
          await scopedMod.writeFetchResponse(res, new Response(failingStream, { status: 200 }), false, ac.signal)
          if (!res.writableEnded && !res.destroyed) res.end()
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500)
            res.end('err')
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy(err instanceof Error ? err : undefined)
          }
        }
      })()
    })
    server.timeout = 0
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0

      // 1. Verify multi Set-Cookie preservation (R4-P2-3)
      const cookieRes = await new Promise<{ setCookie: string[] | undefined; body: string }>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/multi-cookie`, (r) => {
            const chunks: Buffer[] = []
            r.on('data', (c: Buffer) => chunks.push(c))
            r.on('end', () => resolve({ setCookie: r.headers['set-cookie'], body: Buffer.concat(chunks).toString('utf8') }))
            r.on('error', reject)
          })
          .on('error', reject)
      })
      expect(cookieRes.body).toBe('ok')
      expect(cookieRes.setCookie).toEqual(['a=1; Path=/', 'b=2; Path=/'])

      // 2. Verify mid-stream ReadableStream error aborts client promptly instead of hanging (R4-P1-2)
      const abortedPromptly = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_500)
        const req = http.get(`http://127.0.0.1:${port}/fail-midstream`, (r) => {
          r.on('data', () => undefined)
          r.on('aborted', () => {
            clearTimeout(timer)
            resolve(true)
          })
          r.on('error', () => {
            clearTimeout(timer)
            resolve(true)
          })
          r.on('close', () => {
            clearTimeout(timer)
            resolve(!r.complete)
          })
        })
        req.on('error', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
      expect(abortedPromptly).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    // Verify source guards in worker/gateway server.ts & cluster-e2e-load.ts (R4-P1-2, R4-P1-3, R4-P2-1, R4-P2-4)
    const workerSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/worker/src/server.ts'), 'utf8')
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    const loadSrc = await fs.readFile(path.resolve(process.cwd(), 'benchmarks/cluster-e2e-load.ts'), 'utf8')
    expect(workerSrc).toMatch(/else if \(!res\.writableEnded && !res\.destroyed\)\s*\{\s*res\.destroy/)
    expect(gwSrc).toMatch(/else if \(!res\.writableEnded && !res\.destroyed\)\s*\{\s*res\.destroy/)
    expect(loadSrc).toMatch(/armGraceTimer\(activeTurn,\s*false\)/)
    expect(loadSrc).toMatch(/surfaceOp\?\.op !== 'replace'/)
    expect(loadSrc).toMatch(/5_000_000_000/)
  })

  it('C5 Clean-Audit Round-5 Regression (R5-P1-1, R5-P1-2, R5-P2-1, R5-P2-2): quoted subshell/control/redirect/env/-mpytest routing, DSH 0.4.0 job_output failures, inter-turn seq/idle guard & headersTimeout<=requestTimeout', async () => {
    const modPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const mod = (await import(modPath)) as typeof import('../benchmarks/long-horizon-metrics.js')

    // R5-P1-1: Heavy invocations inside subshells, redirects, env wrappers, and -mpytest/-mpip route to 'heavy'
    const r5HeavyCases: string[][] = [
      ['bash', '-c', 'x="$(python3 -W ignore heavy.py)"'],
      ['bash', '-c', 'x="`python3 -W ignore heavy.py`"'],
      ['bash', '-c', '2>/dev/null python3 -W ignore heavy.py'],
      ['bash', '-c', 'env -u PYTHONPATH python3 -W ignore heavy.py'],
      ['bash', '-c', 'python3 -mpytest'],
      ['bash', '-c', 'python3 -mpip --version'],
    ]
    for (const argv of r5HeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
    // Safe light control/quoting commands MUST remain 'light'
    expect(classifySandboxProfile(['bash', '-c', 'if [ -f a.txt ]; then cat a.txt; fi'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'echo "hello (world)"'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'python3 -c "import json; print(json.dumps({\'ok\': True}))"'])).toBe('light')

    // R5-P1-2: Real DSH 0.4.0 background `job_output` status lines (isError=false in DSH wire output)
    const jobFailures = [
      'output\n[status: completed, exit code: 1]',
      'denied\n[status: completed, exit code: 127; [sandbox: file access denied under workspace-write mode]]',
      '[status: completed, exit code: 0; [sandbox: file access denied under workspace-write mode]]',
      '[status: killed, signal: SIGKILL]',
      '[status: killed, killed before exit]',
      '[status: failed, spawn ENOENT]',
    ]
    for (const txt of jobFailures) {
      expect(
        mod.isToolResultError({
          type: 'tool/result',
          data: { message: { role: 'tool', isError: false, content: [{ type: 'text', text: txt }] } },
        }),
        `Expected error=true for job_output status: ${txt}`,
      ).toBe(true)
    }
    const jobSuccesses = [
      'done\n[status: completed, exit code: 0]',
      'still running...\n[status: running, elapsed: 1500ms]',
    ]
    for (const txt of jobSuccesses) {
      expect(
        mod.isToolResultError({
          type: 'tool/result',
          data: { message: { role: 'tool', isError: false, content: [{ type: 'text', text: txt }] } },
        }),
        `Expected error=false for job_output status: ${txt}`,
      ).toBe(false)
    }

    // R5-P2-1: Inter-turn durable events (`permission/preset` seq=6) advance turnMinCursor, and between-turn
    // `state-1` `{ running: false }` drains pendingStaleIdleCycles in cursorless mode
    const guard = mod.createStateStreamGuard()
    guard.onFollowSeq(0) // snapshot cursor=0
    guard.onFollowSeq(6) // inter-turn `permission/preset` seq=6 before Turn 1
    guard.onTurnStart()
    expect(guard.onStateUpdate({ running: true, cursor: 6 })).toBe('ignore')
    expect(guard.onStateUpdate({ running: false, cursor: 6 })).toBe('ignore')
    expect(guard.onStateUpdate({ running: true, cursor: 7 })).toBe('running')
    expect(guard.onStateUpdate({ running: false, cursor: 10 })).toBe('idle')

    const cursorlessGuard = mod.createStateStreamGuard()
    cursorlessGuard.onTurnStart()
    cursorlessGuard.onFollowTurnActivity()
    cursorlessGuard.onTurnSettled(true) // pendingStaleIdleCycles = 1
    cursorlessGuard.onIdleStateBetweenTurns({ running: false }) // drains pendingStaleIdleCycles -> 0 between turns
    cursorlessGuard.onTurnStart()
    expect(cursorlessGuard.onStateUpdate({ running: true })).toBe('running')
    expect(cursorlessGuard.onStateUpdate({ running: false })).toBe('idle')

    // R5-P2-2: Gateway & Worker enforce Node.js `keepAliveTimeout < headersTimeout <= requestTimeout <= 300_000`
    // for bounded Slowloris protection without breaking keep-alive or `tests/elastic-dataplane.test.ts`
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    const wkSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/worker/src/server.ts'), 'utf8')
    const readTimeout = (src: string, prop: string): number => {
      const m = new RegExp(`server\\.${prop}\\s*=\\s*([0-9_]+)`).exec(src)
      expect(m, `Expected server.${prop} assignment`).not.toBeNull()
      return Number(m![1]!.replaceAll('_', ''))
    }
    for (const [label, src, minKeepAlive] of [
      ['gateway', gwSrc, 120_000],
      ['worker', wkSrc, 25_000],
    ] as const) {
      const ka = readTimeout(src, 'keepAliveTimeout')
      const hdr = readTimeout(src, 'headersTimeout')
      const req = readTimeout(src, 'requestTimeout')
      expect(ka, `${label} keepAliveTimeout`).toBeGreaterThan(minKeepAlive)
      expect(hdr, `${label} headersTimeout > keepAliveTimeout`).toBeGreaterThan(ka)
      expect(hdr, `${label} headersTimeout <= requestTimeout`).toBeLessThanOrEqual(req)
      expect(req, `${label} requestTimeout <= 300_000`).toBeLessThanOrEqual(300_000)
    }
  })

  it('C5 Clean-Audit Round-6 Regression (R6-P1-1 & R6-P1-2): # comments, heredoc bodies, command/time flags & ScopedWebServer writeHead/write error handling', async () => {
    // 1. R6-P1-1: Heavy scripts after comments, passive heredocs, or command/time wrappers route to 'heavy'
    const r6HeavyCases: string[][] = [
      ['bash', '-c', "# don't skip\npython3 -W ignore heavy.py"],
      ['bash', '-c', "cat <<EOF > a.txt\nit's ok\nEOF\npython3 -W ignore heavy.py"],
      ['bash', '-c', "cat <<-'END'\n\tcan't break\n\tEND\npython3 heavy.py"],
      ['bash', '-c', 'command -p python3 -W ignore heavy.py'],
      ['bash', '-c', 'time -p python3 -W ignore heavy.py'],
    ]
    for (const argv of r6HeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
    // Passive file-writing heredocs without heavy cmd-sub stay 'light' (avoid Heavy spillover)
    expect(classifySandboxProfile(['bash', '-c', "# don't worry\necho ok"])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', "cat <<'EOF' > a.txt\nit's ok\nEOF\necho done"])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', "cat <<EOF > a.txt\nit's ok\nEOF\necho done"])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'python3 2>/dev/null -c "print(1)"'])).toBe('light')

    // 2. R6-P1-2: ScopedWebServer MUST NOT turn writeHead throw into 200 OK or mid-stream res.write throw into complete:true
    const ctx = new CordisContext()
    const sws = new ScopedWebServer(ctx as never, { host: '127.0.0.1', port: 0 })
    sws.register({
      kind: 'exact',
      path: '/bad-header',
      auth: 'anonymous',
      resource: async () => {
        const fakeResp = new Response('never', { status: 200 })
        // Force invalid status so res.writeHead throws RangeError
        Object.defineProperty(fakeResp, 'status', { value: 9999 })
        return fakeResp
      },
    })
    sws.register({
      kind: 'exact',
      path: '/mid-write-throw',
      auth: 'anonymous',
      resource: async () => {
        let idx = 0
        const body = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            idx++
            if (idx === 1) ctrl.enqueue(new TextEncoder().encode('PARTIAL_DATA_'))
            else if (idx === 2) ctrl.enqueue(new TextEncoder().encode('SECOND_CHUNK'))
            else ctrl.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } })
      },
    })

    const caughtErrors: string[] = []
    const server = http.createServer((req, res) => {
      void (async () => {
        try {
          if (req.url === '/mid-write-throw') {
            const origWrite = res.write.bind(res)
            let calls = 0
            res.write = ((chunk: unknown, ...rest: unknown[]) => {
              calls++
              if (calls === 2) throw new Error('simulated mid-stream write failure')
              return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest)
            }) as typeof res.write
          }
          await sws.dispatchHttp(req, res)
        } catch (err) {
          caughtErrors.push(`${req.url}: ${err instanceof Error ? err.message : String(err)}`)
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'internal' }))
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy()
          }
        }
      })()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0

      // Case A: writeHead throw propagates -> HTTP 500 (NEVER bogus 200 OK)
      const resA = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/bad-header`, (r) => {
            const chunks: Buffer[] = []
            r.on('data', (c: Buffer) => chunks.push(c))
            r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
          })
          .on('error', reject)
      })
      expect(resA.status).toBe(500)
      expect(caughtErrors.some((e) => e.startsWith('/bad-header:'))).toBe(true)

      // Case B: mid-stream res.write throw destroys stream -> client sees incomplete/aborted (NEVER complete: true)
      const resB = await new Promise<{ complete: boolean; aborted: boolean }>((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/mid-write-throw`, (r) => {
          r.on('data', () => undefined)
          r.on('aborted', () => resolve({ complete: r.complete, aborted: true }))
          r.on('error', () => resolve({ complete: r.complete, aborted: true }))
          r.on('end', () => resolve({ complete: r.complete, aborted: false }))
        })
        req.on('error', () => resolve({ complete: false, aborted: true }))
      })
      expect(resB.complete).toBe(false)
      expect(resB.aborted).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await ctx.scope?.dispose()
    }
  })

  it('C5 Clean-Audit Round-7 Regression (R7-P1-1, R7-P1-2, R7-P2-1): line-continuation/unspaced->/ANSI-C/nice/direct-argv routing, writeFetchResponse res-close cancel, pre-closed dispatchHttp/dispatchUpgrade & turn/end:error classification', async () => {
    const adaptiveModPath = path.resolve(process.cwd(), 'benchmarks/adaptive-timeout.ts')
    const adaptiveMod = (await import(adaptiveModPath)) as typeof import('../benchmarks/adaptive-timeout.js')

    // 1. R7-P1-1: Wrappers and direct script invocations route heavy scripts to 'heavy'
    const r7HeavyCases: string[][] = [
      ['bash', '-c', 'nice -n10 python3 -W ignore build_pack.py'],
      ['bash', '-c', 'nice --adjustment=10 python3 -W ignore build_pack.py'],
      ['bash', '--', 'deploy.sh'],
      ['bash', '-c', 'env -u FOO python3 -W ignore build_pack.py'],
    ]
    for (const argv of r7HeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${JSON.stringify(argv)}`).toBe('heavy')
    }
    expect(classifySandboxProfile(['bash', '-c', 'echo \\\n  hello'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'echo hi>out.log'])).toBe('light')

    // 2. R7-P1-2a: writeFetchResponse MUST cancel blocked reader.read() when res emits 'close' without signal abort
    let bodyCancelled = false
    const pendingStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {
          // intentionally never resolves until cancelled
        })
      },
      cancel() {
        bodyCancelled = true
      },
    })
    const closeRes = new EventEmitter() as unknown as ServerResponse &
      EventEmitter & {
        writableEnded: boolean
        destroyed: boolean
        closed: boolean
        headersSent: boolean
      }
    closeRes.writableEnded = false
    closeRes.destroyed = false
    closeRes.closed = false
    closeRes.headersSent = false
    closeRes.writeHead = (() => {
      closeRes.headersSent = true
      return closeRes
    }) as never
    closeRes.write = (() => true) as never
    closeRes.end = (() => {
      closeRes.writableEnded = true
      return closeRes
    }) as never
    const pClose = writeFetchResponse(closeRes, new Response(pendingStream), false, new AbortController().signal)
    await new Promise((r) => setTimeout(r, 20))
    closeRes.closed = true
    closeRes.emit('close')
    const settled = await Promise.race([
      pClose.then((ok) => ({ ok, hung: false })),
      new Promise<{ ok: boolean; hung: boolean }>((r) => setTimeout(() => r({ ok: false, hung: true }), 500)),
    ])
    expect(settled.hung).toBe(false)
    expect(settled.ok).toBe(false)
    expect(bodyCancelled).toBe(true)

    // 3. R7-P1-2b: Pre-closed dispatchHttp MUST NOT invoke resource, and pre-closed dispatchUpgrade MUST NOT leak activeUpgradeSocketCount
    let opened = 0
    let closed = 0
    let resourceCalled = 0
    const ctx = new CordisContext()
    const sws = new ScopedWebServer(ctx as never, {
      host: '127.0.0.1',
      port: 0,
      onSocketOpened: () => {
        opened++
      },
      onSocketClosed: () => {
        closed++
      },
    })
    sws.register({
      kind: 'exact',
      path: '/preclosed',
      auth: 'anonymous',
      resource: async () => {
        resourceCalled++
        return new Response('ok')
      },
    })
    sws.registerUpgrade({
      path: '/ws',
      auth: 'anonymous',
      handler: async () => undefined,
    })

    const deadRes = new EventEmitter() as unknown as ServerResponse & {
      writableEnded: boolean
      destroyed: boolean
      closed: boolean
    }
    deadRes.writableEnded = false
    deadRes.destroyed = true
    deadRes.closed = true
    await sws.dispatchHttp({ url: '/preclosed', method: 'GET', headers: {}, socket: {} } as unknown as IncomingMessage, deadRes)
    expect(resourceCalled).toBe(0)

    const deadSocket = new EventEmitter() as unknown as import('node:stream').Duplex & {
      destroyed: boolean
      writableEnded: boolean
    }
    deadSocket.destroyed = true
    deadSocket.writableEnded = false
    deadSocket.destroy = (() => deadSocket) as never
    deadSocket.end = (() => deadSocket) as never
    await sws.dispatchUpgrade({ url: '/ws', method: 'GET', headers: {} } as unknown as IncomingMessage, deadSocket, Buffer.alloc(0))
    expect(opened).toBe(0)
    expect(closed).toBe(0)
    expect(sws.activeUpgradeSocketCount).toBe(0)
    await ctx.scope?.dispose()

    // 4. R7-P2-1: classifyFailureKind matches both `turn/end:error` and `turn/end error`
    expect(adaptiveMod.classifyFailureKind(false, 'turn/end:error (INTERNAL: upstream failed)')).toBe('server_error')
    expect(adaptiveMod.classifyFailureKind(false, 'turn/end error: upstream failed')).toBe('server_error')
  })

  it('C5 Clean-Audit Round-8 Regression (R8-P1-1 & R8-P1-2): combined -euo/-uW flags, setsid/stdbuf & Gateway proxyHttpOnce SSE/abort teardown', async () => {
    // 1. R8-P1-2: Combined flags and wrappers carrying heavy scripts route to 'heavy'
    const r8HeavyCases: string[][] = [
      ['bash', '-euo', 'pipefail', '-c', 'python3 -W ignore heavy.py'],
      ['bash', '-euo', 'pipefail'],
      ['bash', '-c', 'python3 -uW ignore heavy.py'],
      ['bash', '-c', 'python3 -uX utf8 heavy.py'],
      ['bash', '-c', 'setsid python3 -W ignore heavy.py'],
      ['bash', '-c', 'stdbuf -oL python3 -W ignore heavy.py'],
    ]
    for (const argv of r8HeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${JSON.stringify(argv)}`).toBe('heavy')
    }
    // Benign commands under shell flags/wrappers stay 'light' on unified image (avoid Heavy spillover)
    expect(classifySandboxProfile(['bash', '-euo', 'pipefail', '-c', 'echo ok'])).toBe('light')
    expect(classifySandboxProfile(['bash', '-c', 'stdbuf -oL echo ok'])).toBe('light')

    // 2. R8-P1-1: Gateway proxyHttpOnce MUST destroy res on upstream abort (never res.end()), tear down upstream
    //    on downstream client disconnect, and disable proxyReq 120s timeout for `text/event-stream` SSE
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    const gwCodeOnly = gwSrc.replace(/\/\/.*$/gm, '')
    expect(gwCodeOnly).not.toMatch(/proxyRes\.once\('error'[\s\S]{0,250}res\.end\(\)/)
    expect(gwCodeOnly).toMatch(/proxyRes\.once\('error'[\s\S]{0,300}res\.destroy\(\)/)
    expect(gwCodeOnly).toMatch(/proxyRes\.once\('close'[\s\S]{0,300}!proxyRes\.complete[\s\S]{0,200}res\.destroy\(\)/)
    expect(gwCodeOnly).toMatch(/onClientClose[\s\S]{0,250}activeProxyRes\?\.destroy\(\)[\s\S]{0,120}proxyReq\.destroy\(\)/)
    expect(gwCodeOnly).toMatch(/text\/event-stream[\s\S]{0,250}proxyReq\.setTimeout\(0\)/)
  })

  it('C5 Clean-Audit Round-9 Regression (R9-P1-1, R9-P1-2, R9-P2-2): POSIX sh/bash -c option continuation, Python -W/-X/-umpytest & Gateway closed-res fallback guard', async () => {
    // 1. R9-P1-1: POSIX sh/bash -c followed by --, -e, -o, -co, --norc carrying heavy scripts route to 'heavy'
    const r9ShellCases: string[][] = [
      ['/bin/bash', '-c', '--', 'python3 -W ignore sim.py'],
      ['/bin/sh', '-c', '--', 'python3 -W ignore sim.py'],
      ['/bin/bash', '-c', '-e', 'python3 -W ignore sim.py'],
      ['/bin/bash', '-c', '-o', 'pipefail', 'python3 -W ignore sim.py'],
      ['/bin/bash', '-co', 'pipefail', 'python3 -W ignore sim.py'],
      ['/bin/bash', '-lc', 'bash -c -- "python3 -W ignore sim.py"'],
      ['/bin/bash', '-lc', 'bash -co pipefail "python3 -W ignore sim.py"'],
      ['/bin/bash', '-lc', 'bash --norc -c -- "python3 -W ignore sim.py"'],
    ]
    for (const argv of r9ShellCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${JSON.stringify(argv)}`).toBe('heavy')
    }
    expect(classifySandboxProfile(['/bin/bash', '-c', '--', 'echo ok'])).toBe('light')

    // 2. R9-P1-2: Python -W/-X/-- script invocations and -umpytest route to 'heavy'; stdlib -c stays 'light'
    const r9PythonCases: string[][] = [
      ['/bin/bash', '-lc', 'python3 -W ignore -- build_pack.py'],
      ['/bin/bash', '-lc', 'python3 -X dev build_pack.py'],
      ['/bin/bash', '-lc', 'python3 -umpytest -q'],
    ]
    for (const argv of r9PythonCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${JSON.stringify(argv)}`).toBe('heavy')
    }
    expect(classifySandboxProfile(['/bin/bash', '-lc', 'python3 -u -c "print(1)"'])).toBe('light')

    // 3. R9-P2-2: Gateway proxyHttpOnce callers skip fallback sendJson when downstream res is already destroyed/closed
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    expect(gwSrc).toMatch(/!r\.ok && !r\.payloadTooLarge && !res\.headersSent && !res\.destroyed && !res\.closed/)
    expect(gwSrc).toMatch(/!attempt\.ok && !attempt\.payloadTooLarge && !res\.headersSent && !res\.destroyed && !res\.closed/)
  })

  it('C5 Clean-Audit Round-10 & Round-11 Regression: unified-image safety guards (BASH_ENV, PYTHONSTARTUP, find -exec, Python -RW/-Rmpytest, /bin/env bash, unquoted heredoc cmd-sub), nullable sseIntegrityPassPct & context-window drift', async () => {
    // 1. Unified-image CPU-cost classifier safety guards route genuine heavy/unbounded vectors to 'heavy'
    const safetyGuardHeavyCases: string[][] = [
      ['bash', '-O', 'nullglob'],
      ['bash', '+O', 'extglob'],
      ['bash', '-O', 'nullglob', 'run_heavy.sh'],
      ['bash', '-O', 'nullglob', '-c', 'python3 -W ignore heavy.py'],
      ['bash', '-c', 'bash -O nullglob run_heavy.sh'],
      ['bash', '-c', 'python3 -RW ignore run.py'],
      ['bash', '-c', 'python3 -RX utf8 run.py'],
      ['bash', '-c', 'python3 -Rmpytest'],
      ['/bin/env', 'bash'],
      ['env', 'BASH_ENV=heavy.sh', 'bash', '-c', 'echo ok'],
      ['bash', '-c', 'BASH_ENV=heavy.sh bash -c "echo ok"'],
      ['bash', '-c', 'PYTHONSTARTUP=heavy.py python3 -c "print(1)"'],
      ['bash', '-c', 'cat <<EOF > a.txt\n$(g++ main.cpp)\nEOF'],
      ['bash', '-c', 'find . -exec rm {} +'],
      ['bash', '-c', 'python3 -c "import pydantic, pydantic_core, jinja2, werkzeug, flask; print(1)"'],
      ['bash', '-c', 'python3 -c "import mpmath, pdfminer, pypdfium2; print(1)"'],
    ]
    for (const argv of safetyGuardHeavyCases) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${JSON.stringify(argv)}`).toBe('heavy')
    }

    // Genuine fast workloads MUST remain 'light' (preventing Heavy pool spillover on unified image)
    const genuineLightCases: string[][] = [
      ['/usr/bin/env', 'bash', '-c', 'ls -la && jq . summary.json'],
      ['bash', '-lc', 'python3 -c "import json, math; print(round(1000 * 1.07 ** 5, 2))"'],
      ['bash', '-lc', 'node -e "console.log(JSON.stringify({ok: true}))"'],
      ['git', 'status', '-s'],
      ['bash', '-lc', 'git -c core.pager=cat status -s'],
      ['bash', '-lc', 'g++ --version | head -n 1'],
      ['bash', '-lc', 'node -v && esbuild --version'],
      ['bash', '-lc', 'python3 -c "from PIL import Image; print(Image.__name__)"'],
      ['bash', '-lc', 'python3 -c "import bs4, requests, pytz; print(bs4.__name__)"'],
      ['bash', '-lc', "python3 - report.md <<'EOF'\nimport json\nEOF"],
      ['bash', '-lc', 'sqlite3 work/a.db < work/schema.sql && jq -e "length == 3" work/out.json'],
      [
        '/bin/sh',
        '-c',
        'for d in bench_runs/abcd1234/t[0-9][0-9][0-9][0-9]_*; do\n  [ -d "$d" ] || continue\n  base="${d##*/}"; num="${base#t}"; num="${num%%_*}"; num="${num#"${num%%[!0]*}"}"; num="${num:-0}"\n  if [ "$num" -lt 3 ]; then rm -rf "$d"; fi\ndone\necho "GC_OK"',
      ],
    ]
    for (const argv of genuineLightCases) {
      expect(classifySandboxProfile(argv), `Expected light for: ${JSON.stringify(argv)}`).toBe('light')
    }

    // 2. R10-P2-2: Unchecked turns (sseIntegrityOk omitted) produce sseIntegrityPassPct === null, never misleading 100
    const metricsModPath = path.resolve(process.cwd(), 'benchmarks/long-horizon-metrics.ts')
    const metricsMod = (await import(metricsModPath)) as typeof import('../benchmarks/long-horizon-metrics.js')
    const uncheckedBuckets = metricsMod.computeTurnBucketDegradation([
      { turnNumber: 1, ttftMs: 50, turnMs: 200, maxInterFrameGapMs: 10, streamFrames: 5, toolCalls: 2, toolErrors: 0 },
      { turnNumber: 2, ttftMs: 55, turnMs: 210, maxInterFrameGapMs: 12, streamFrames: 6, toolCalls: 2, toolErrors: 0 },
    ])
    expect(uncheckedBuckets).toHaveLength(1)
    expect(uncheckedBuckets[0]!.sseIntegrityPassPct).toBeNull()

    const mixedBuckets = metricsMod.computeTurnBucketDegradation([
      { turnNumber: 1, ttftMs: 50, turnMs: 200, maxInterFrameGapMs: 10, streamFrames: 5, toolCalls: 2, toolErrors: 0 },
      { turnNumber: 2, ttftMs: 55, turnMs: 210, maxInterFrameGapMs: 12, streamFrames: 6, toolCalls: 2, toolErrors: 0, sseIntegrityOk: true },
      { turnNumber: 3, ttftMs: 60, turnMs: 220, maxInterFrameGapMs: 14, streamFrames: 6, toolCalls: 2, toolErrors: 0, sseIntegrityOk: false },
    ])
    expect(mixedBuckets[0]!.sseIntegrityPassPct).toBe(50)

    // 3. R11-P2-2: DockerScaler.listEnvDriftedWorkers checks DSH_MOCK_LLM_CONTEXT_WINDOW drift
    const scalerSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/control-plane/src/docker-scaler.ts'), 'utf8')
    expect(scalerSrc).toMatch(/DSH_MOCK_LLM_CONTEXT_WINDOW[\s\S]{0,900}wMockCtx !== tplMockCtx/)
  })

  it('allows --chain-turns up to 500, supports --mode=long-horizon, and preserves main infra-failure & VM-2 topology wiring', async () => {
    const loadSrc = await fs.readFile(path.resolve(process.cwd(), 'benchmarks/cluster-e2e-load.ts'), 'utf8')
    const adaptiveSrc = await fs.readFile(path.resolve(process.cwd(), 'benchmarks/adaptive-timeout.ts'), 'utf8')
    const vmComposeSrc = await fs.readFile(path.resolve(process.cwd(), 'deploy/docker-compose.sandbox-vm.yml'), 'utf8')
    expect(loadSrc).not.toMatch(/Math\.min\(10,\s*Math\.max\(1/)
    expect(loadSrc).toMatch(/long-horizon/)
    expect(loadSrc).toMatch(/ws-reconnect-every/)
    expect(loadSrc).toMatch(/buildSyntheticStatefulProjectPlans/)
    // Preserve origin/main honest tool-infra-failure detection
    expect(loadSrc).toContain('[MOCK_LLM_TOOL_INFRA_FAILURE]')
    expect(loadSrc).toMatch(/sandboxInfraError/)
    expect(adaptiveSrc).toContain('sandbox_infra_error')
    // Preserve origin/main VM-2 physical CPU pinning & unified heavy image + new MOCK_LLM_* vars
    expect(vmComposeSrc).toContain('DSH_SANDBOX_LIGHT_CPUSET:-0-1')
    expect(vmComposeSrc).toContain('DSH_SANDBOX_HEAVY_CPUSET:-2-6')
    expect(vmComposeSrc).toContain('DSH_MOCK_LLM_CPUSET:-7')
    expect(vmComposeSrc).toContain('dsh-sandbox-heavy:v2')
    expect(vmComposeSrc).toContain('MOCK_LLM_TOOL_ERROR_POLICY')
    expect(vmComposeSrc).toContain('MOCK_LLM_ROLLING_GC_TURNS')
    expect(vmComposeSrc).toContain('MOCK_LLM_SSE_INTEGRITY_MARKER')
  })
})
