import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifySandboxProfile } from '@dsh-server/cluster-core'
import { ScopedWebServer, writeFetchResponse } from '../apps/worker/src/scoped-web-server.js'

const workerRequire = createRequire(path.resolve(process.cwd(), 'apps/worker/package.json'))
const { Context: CordisContext } = workerRequire('@deepseek-ai/cordis') as {
  Context: new () => { scope?: { dispose(): Promise<void> | void } }
}

describe('INV-S6: Light/Heavy sandbox profile parity with Dockerfile.sandbox-light vs Dockerfile.sandbox-heavy', () => {
  it('routes all heavy-only Python packages, transitive heavy libs, all 13 poppler binaries, and DejaVu fonts strictly to heavy', () => {
    const heavyCommands: string[][] = [
      ['bash', '-c', 'python3 -c "import openpyxl; print(openpyxl.__version__)"'],
      ['bash', '-c', 'python3 -c "from docx import Document; print(Document)"'],
      ['bash', '-c', 'python3 -c "from pptx import Presentation; print(Presentation)"'],
      ['bash', '-c', 'python3 -c "from reportlab.pdfgen import canvas; print(canvas)"'],
      ['bash', '-c', 'python3 -c "import fitz; print(fitz.__doc__[:20])"'],
      ['bash', '-c', 'python3 -c "import pymupdf; print(pymupdf)"'],
      ['bash', '-c', 'python3 -c "import pypdf; print(pypdf)"'],
      ['bash', '-c', 'python3 -c "import pdfplumber; print(pdfplumber)"'],
      ['bash', '-c', 'pdftoppm -png -r 100 doc.pdf preview'],
      ['bash', '-c', 'pdfinfo doc.pdf'],
      ['bash', '-c', 'pdftotext doc.pdf -'],
      ['bash', '-c', 'python3 -c "import flask; print(flask.__version__)"'],
      ['bash', '-c', 'python3 -c "import fastapi, httpx; print(fastapi.__version__, httpx.__version__)"'],
      ['bash', '-c', 'python3 -c "import httpx; print(httpx.__version__)"'],
      ['bash', '-c', 'python3 -c "import lxml.etree; print(lxml.etree)"'],
      ['bash', '-c', 'python3 -c "from bs4 import BeautifulSoup; BeautifulSoup(\"<p>ok</p>\", \"lxml\")"'],
      // P1-5 regressions: remaining 10 poppler-utils binaries, heavy transitive Python libs & DejaVu fonts
      ['bash', '-c', 'pdftohtml doc.pdf out.html'],
      ['bash', '-c', 'pdfimages -list doc.pdf'],
      ['bash', '-c', 'pdfseparate doc.pdf page-%d.pdf'],
      ['bash', '-c', 'pdfunite a.pdf b.pdf merged.pdf'],
      ['bash', '-c', 'pdftocairo -png doc.pdf out'],
      ['bash', '-c', 'pdftops doc.pdf out.ps'],
      ['bash', '-c', 'pdffonts doc.pdf'],
      ['bash', '-c', 'pdfdetach -list doc.pdf'],
      ['bash', '-c', 'pdfattach doc.pdf data.txt out.pdf'],
      ['bash', '-c', 'pdfsig doc.pdf'],
      ['bash', '-c', 'python3 -c "import starlette, pydantic, anyio, uvicorn; print(pydantic.__version__)"'],
      ['bash', '-c', 'python3 -c "import jinja2, werkzeug; print(jinja2.__version__)"'],
      ['bash', '-c', 'python3 -c "import pdfminer, pypdfium2, mpmath, httpcore"'],
      ['bash', '-c', 'ls /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'],
    ]
    for (const argv of heavyCommands) {
      expect(classifySandboxProfile(argv), `Expected heavy for: ${argv.join(' ')}`).toBe('heavy')
    }
  })

  it('keeps pure stdlib Python, Node, Git, SQLite3, and Shell utilities on light', () => {
    const lightCommands: string[][] = [
      ['bash', '-c', 'ls -la && jq . data.json'],
      ['bash', '-c', 'git status -s && git log --oneline -5'],
      ['bash', '-c', 'sqlite3 app.db "SELECT count(*) FROM events;"'],
      ['bash', '-c', 'python3 -c "import json, csv, hashlib; print(hashlib.sha256(b\"ok\").hexdigest())"'],
      ['bash', '-c', 'node -e "console.log(JSON.stringify({ ok: true }))"'],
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
  })

  it('explicitly disables Node 300s default requestTimeout in Gateway and Worker servers', async () => {
    const gwSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/gateway/src/server.ts'), 'utf8')
    const wkSrc = await fs.readFile(path.resolve(process.cwd(), 'apps/worker/src/server.ts'), 'utf8')
    expect(gwSrc).toMatch(/server\.requestTimeout\s*=\s*0/)
    expect(wkSrc).toMatch(/server\.requestTimeout\s*=\s*0/)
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

  it('allows --chain-turns up to 500 and supports --mode=long-horizon in cluster-e2e-load.ts', async () => {
    const loadSrc = await fs.readFile(path.resolve(process.cwd(), 'benchmarks/cluster-e2e-load.ts'), 'utf8')
    expect(loadSrc).not.toMatch(/Math\.min\(10,\s*Math\.max\(1/)
    expect(loadSrc).toMatch(/long-horizon/)
    expect(loadSrc).toMatch(/ws-reconnect-every/)
    expect(loadSrc).toMatch(/buildSyntheticStatefulProjectPlans/)
  })
})
