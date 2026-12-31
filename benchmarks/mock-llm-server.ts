#!/usr/bin/env node
/**
 * Realistic 200 tokens/sec OpenAI-Compatible SSE Mock LLM Server
 * backed by the Unified 8-Benchmark Official Coding & Terminal Catalog
 * (2,770 official tasks total; 960 verified-native executable tasks across 7 suites:
 *  Alibaba Terminal-Bench Pro, Harbor Terminal-Bench 3.0 & 2.0,
 *  EvalPlus HumanEval+ & MBPP+, Aider Polyglot Python+JS, BigCodeBench;
 *  + 1,819 heavy-sandbox tasks indexed incl. SWE-bench Verified).
 *
 * Designed to emulate a real Coding Reasoning LLM (like DeepSeek-R1 / Claude / GPT):
 *   - Monotonic-clock token pacer capped strictly at `MOCK_LLM_TOK_PER_SEC` (default: 200 tok/s)
 *   - Realistic TTFT jitter (`MOCK_LLM_TTFT_MS`, default: 320ms ± 25%)
 *   - Streams `delta.reasoning_content` (chain-of-thought), `delta.content`, AND
 *     chunked `delta.tool_calls` arguments strictly at 200 tokens/sec
 *     (fixture-unpacking setup args optionally stream unpaced so 50KB+ official test arrays
 *      don't distort LLM streaming metrics while reasoning/lead still pace strictly at 200 tok/s)
 *   - Emits accurate `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`)
 *   - Inspects real `role: "tool"` outputs returned from the tenant's `bwrap` sandbox
 *     before emitting `VERIFIED_PASS` vs `VERIFIED_FAIL`
 *   - Also responds naturally at 200 tok/s to freeform human prompts in the Web UI
 *
 * Env:
 *   MOCK_LLM_HOST=0.0.0.0
 *   MOCK_LLM_PORT=4900
 *   MOCK_LLM_MODEL=tbench-replay-v1
 *   MOCK_LLM_TTFT_MS=320
 *   MOCK_LLM_TOK_PER_SEC=200
 */

import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  getTrajectoryById,
  TBENCH_TRAJECTORIES,
  TERMINAL_BENCH_CATALOG,
  UNIFIED_MANIFEST,
  VERIFIED_SUITE_COUNTS,
} from './tbench-trajectories.ts'
import {
  getRealisticWorkloadById,
  REALISTIC_BY_CATEGORY,
  REALISTIC_WORKLOADS,
} from './realistic-workloads.ts'

export interface MockLlmServerOptions {
  host: string
  port: number
  modelId: string
  ttftMs: number
  tokPerSec: number
}

interface ChatMessage {
  role: string
  content?: unknown
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
  tool_call_id?: string
}

interface ChatCompletionRequest {
  model?: string
  messages?: ChatMessage[]
  stream?: boolean
  max_tokens?: number
  max_completion_tokens?: number
  stream_options?: { include_usage?: boolean }
}

const CHARS_PER_TOKEN = 4
const TOKENS_PER_CHUNK = 4 // ~16 chars per SSE frame -> 20ms interval @ 200 tok/s
const UNPACED_CHUNK_CHARS = 8_192

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN))
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .join('\n')
  }
  return ''
}

const WORK_TAG_RE = /\[WORK\|([^|\]]+)\|([a-zA-Z0-9_-]+)\|([a-zA-Z0-9_-]+)\|(\d+)\]/
const UNIFIED_TAG_RE = /\[BENCH\|([^|\]]+)\|([a-zA-Z0-9_-]+)\|([a-zA-Z0-9_-]+)\]/
const LEGACY_TBENCH_TAG_RE = /\[TBENCH:([a-zA-Z0-9._-]+):([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]+)\]/

type ParsedTag =
  | { kind: 'work'; scenarioId: string; runId: string; userTag: string; turnIdx: number }
  | { kind: 'bench'; taskId: string; runId: string; userTag: string }

function matchBenchTag(txt: string): ParsedTag | null {
  const mWork = WORK_TAG_RE.exec(txt)
  if (mWork) {
    return {
      kind: 'work',
      scenarioId: mWork[1]!,
      runId: mWork[2]!,
      userTag: mWork[3]!,
      turnIdx: Math.max(0, Number(mWork[4]) || 0),
    }
  }
  const mUnified = UNIFIED_TAG_RE.exec(txt)
  if (mUnified) {
    return { kind: 'bench', taskId: mUnified[1]!, runId: mUnified[2]!, userTag: mUnified[3]! }
  }
  const mLegacy = LEGACY_TBENCH_TAG_RE.exec(txt)
  if (mLegacy) {
    return { kind: 'bench', taskId: mLegacy[1]!, runId: mLegacy[2]!, userTag: mLegacy[3]! }
  }
  return null
}

function parseTbenchTag(messages: ChatMessage[]): ParsedTag | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const parsed = matchBenchTag(extractText(m.content))
    if (parsed) return parsed
  }
  return null
}

function isAuxiliaryTitlePrompt(body: ChatCompletionRequest, messages: ChatMessage[]): boolean {
  const maxTok = body.max_tokens ?? body.max_completion_tokens
  if (typeof maxTok === 'number' && maxTok <= 80) return true
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => extractText(m.content))
    .join('\n')
  if (/create a concise title for an ai coding-assistant session|generate a (concise |short )?title|summarize.*title/i.test(systemText)) {
    return true
  }
  const userText = messages
    .filter((m) => m.role === 'user')
    .map((m) => extractText(m.content))
    .join('\n')
  return /^generate the session title from this json array/im.test(userText)
}

function readJsonBody<T>(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Body too large'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
}

function writeSse(res: ServerResponse, payload: unknown): boolean {
  if (res.writableEnded || res.destroyed) return false
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
  return true
}

/**
 * Monotonic token-rate pacer guaranteeing strict adherence to `tokPerSec`
 * (e.g. 200 tokens/sec) without drift or burst overshoot.
 */
class MonotonicTokenPacer {
  private readonly startMs = performance.now()
  private emittedTokens = 0

  constructor(private readonly tokPerSec: number) {}

  get tokensEmitted(): number {
    return this.emittedTokens
  }

  get elapsedSec(): number {
    return Math.max(0.001, (performance.now() - this.startMs) / 1000)
  }

  async pace(chunkText: string): Promise<void> {
    const tok = Math.max(0.25, chunkText.length / CHARS_PER_TOKEN)
    this.emittedTokens += tok
    if (this.tokPerSec <= 0) return
    const targetElapsedMs = (this.emittedTokens / this.tokPerSec) * 1000
    const remainingMs = targetElapsedMs - (performance.now() - this.startMs)
    if (remainingMs >= 2) {
      await sleep(remainingMs)
    }
  }
}

function splitIntoTokenChunks(text: string, chunkChars = CHARS_PER_TOKEN * TOKENS_PER_CHUNK): string[] {
  if (!text) return []
  const out: string[] = []
  for (let i = 0; i < text.length; i += chunkChars) {
    out.push(text.slice(i, i + chunkChars))
  }
  return out
}

export async function startMockLlmServer(opts: MockLlmServerOptions) {
  let requestsTotal = 0
  let activeStreams = 0
  let peakActiveStreams = 0
  let toolCallsEmitted = 0
  let verifiedPassCount = 0
  let verifiedFailCount = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalPacedTokens = 0
  let totalStreamSec = 0
  let pacedStreamsCompleted = 0
  const uniqueTasksSeen = new Set<string>()
  const uniqueSuitesSeen = new Set<string>()

  const recordStreamCompletion = (
    promptTokens: number,
    completionTokens: number,
    pacedTokens: number,
    streamSec: number,
    paced: boolean,
  ) => {
    totalPromptTokens += promptTokens
    totalCompletionTokens += completionTokens
    if (paced && pacedTokens >= 10) {
      totalPacedTokens += pacedTokens
      totalStreamSec += streamSec
      pacedStreamsCompleted++
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname
        const method = req.method ?? 'GET'

        if (pathname === '/health' && method === 'GET') {
          const avgTokPerSec =
            totalStreamSec > 0 ? Math.round((totalPacedTokens / totalStreamSec) * 10) / 10 : opts.tokPerSec
          const curatedTb2LiveExec = Math.max(0, TBENCH_TRAJECTORIES.length - UNIFIED_MANIFEST.totalVerifiedNative)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: true,
              service: 'dsh-mock-llm',
              model: opts.modelId,
              dataset: 'unified-8-benchmark-suite-v2',
              repoUrl: TERMINAL_BENCH_CATALOG.repoUrl,
              commitSha: TERMINAL_BENCH_CATALOG.commitSha,
              totalOfficialTasks: UNIFIED_MANIFEST.totalOfficialTasks,
              verifiedNativeTasks: TBENCH_TRAJECTORIES.length,
              manifestVerifiedNative: UNIFIED_MANIFEST.totalVerifiedNative,
              curatedTb2LiveExec,
              heavySandboxTasks: UNIFIED_MANIFEST.totalRequiresHeavySandbox,
              verifiedBySuite: VERIFIED_SUITE_COUNTS,
              catalogTotalTasks: TBENCH_TRAJECTORIES.length,
              realisticWorkloadsCount: REALISTIC_WORKLOADS.length,
              realisticByCategory: Object.fromEntries(
                Object.entries(REALISTIC_BY_CATEGORY).map(([k, v]) => [k, v.length]),
              ),
              liveExecTasks: TBENCH_TRAJECTORIES.length,
              configuredTtftMs: opts.ttftMs,
              configuredTokPerSec: opts.tokPerSec,
              actualAvgTokPerSec: avgTokPerSec,
              pacedStreamsCompleted,
              requestsTotal,
              activeStreams,
              peakActiveStreams,
              totalPromptTokens,
              totalCompletionTokens,
              totalPacedTokens,
              toolCallsEmitted,
              verifiedPassCount,
              verifiedFailCount,
              uniqueTasksExecuted: uniqueTasksSeen.size,
              uniqueSuitesExecuted: [...uniqueSuitesSeen].sort(),
            }),
          )
          return
        }

        if ((pathname === '/v1/models' || pathname === '/models') && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: opts.modelId,
                  object: 'model',
                  created: 1767000000,
                  owned_by: 'dsh-server-unified-bench',
                },
              ],
            }),
          )
          return
        }

        if ((pathname === '/v1/chat/completions' || pathname === '/chat/completions') && method === 'POST') {
          requestsTotal++
          const body = await readJsonBody<ChatCompletionRequest>(req)
          const messages = Array.isArray(body.messages) ? body.messages : []
          const model = body.model || opts.modelId
          const stream = body.stream !== false
          const completionId = `chatcmpl-mock-${crypto.randomBytes(8).toString('hex')}`
          const created = Math.floor(Date.now() / 1000)

          const promptChars = messages.reduce((sum, m) => sum + extractText(m.content).length, 0)
          const promptTokens = Math.max(64, Math.round(promptChars / CHARS_PER_TOKEN))

          // 1. Background session auto-titling calls ALWAYS stay fast and text-only (P0-2),
          //    even when the title prompt quotes a user's `[WORK|...]` or `[BENCH|...]` message!
          if (isAuxiliaryTitlePrompt(body, messages)) {
            const titleText = 'Standard Benchmark Session'
            const stats = await sendTextCompletion({
              res,
              stream,
              completionId,
              created,
              model,
              reasoning: '',
              text: titleText,
              promptTokens,
              ttftMs: 20,
              tokPerSec: 1000,
            })
            recordStreamCompletion(promptTokens, stats.completionTokens, stats.completionTokens, stats.streamSec, false)
            return
          }

          const tag = parseTbenchTag(messages)

          // 2. Interactive non-benchmark prompt from Web UI -> behave like a realistic 200 tok/s coding LLM
          if (!tag) {
            const lastUser = [...messages].reverse().find((m) => m.role === 'user')
            const userPrompt = extractText(lastUser?.content).trim().slice(0, 240)
            activeStreams++
            peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
            try {
              const ttft = Math.round(opts.ttftMs * (0.75 + Math.random() * 0.5))
              const stats = await sendTextCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning:
                  `Analyzing the user's request ("${userPrompt || 'general question'}"). ` +
                  `I will organize a clear, concise engineering response streamed at the configured ${opts.tokPerSec} tokens/sec rate.`,
                text:
                  `I received your request under the **${opts.modelId}** benchmark model (streaming capped at **${opts.tokPerSec} tokens/sec**).\n\n` +
                  `- **Prompt summary**: ${userPrompt || '(empty)'}\n` +
                  `- **Loaded dataset**: **${TBENCH_TRAJECTORIES.length}** verified-native official coding & terminal tasks across 7 suites (**${UNIFIED_MANIFEST.totalOfficialTasks}** total official tasks indexed)\n` +
                  `- **Tip**: Send any \`[BENCH|<suite:task-id>|<run-id>|<user>]\` prompt to trigger a full multi-step coding & real sandbox verification trajectory.`,
                promptTokens,
                ttftMs: ttft,
                tokPerSec: opts.tokPerSec,
              })
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.completionTokens, stats.streamSec, true)
            } finally {
              activeStreams = Math.max(0, activeStreams - 1)
            }
            return
          }

          // 3. Official Multi-Benchmark or Realistic Multi-Turn coding agent turn
          let activeTaskId: string
          let activeSuite: string
          let activeOfficialId = ''
          let steps: readonly {
            readonly reasoning: string
            readonly assistantLead: string
            readonly toolName: string
            readonly args: Record<string, unknown>
            readonly paceArgs?: boolean
          }[]
          let expectedMarkerFn: (runId: string) => string
          let buildFinalResponseFn: (
            runId: string,
            verified: boolean,
            toolSummary: string,
          ) => { reasoning: string; content: string }

          if (tag.kind === 'work') {
            const workload = getRealisticWorkloadById(tag.scenarioId) ?? REALISTIC_WORKLOADS[0]!
            const turn = workload.turns[Math.min(tag.turnIdx, workload.turns.length - 1)]!
            activeTaskId = `${workload.id}#T${turn.turnIndex}`
            activeSuite = workload.category
            steps = turn.buildSteps(tag.runId, tag.userTag)
            expectedMarkerFn = turn.expectedMarker
            buildFinalResponseFn = turn.buildFinalResponse
          } else {
            const traj = getTrajectoryById(tag.taskId) ?? TBENCH_TRAJECTORIES[0]!
            activeTaskId = traj.id
            activeSuite = traj.suite
            activeOfficialId = traj.officialId
            steps = traj.buildSteps(tag.runId, tag.userTag)
            expectedMarkerFn = traj.expectedMarker
            buildFinalResponseFn = traj.buildFinalResponse
          }

          uniqueTasksSeen.add(activeTaskId)
          uniqueSuitesSeen.add(activeSuite)

          // Count tool responses AFTER the latest user message containing [WORK|...], [BENCH|...], or [TBENCH:...]
          let lastUserIdx = -1
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === 'user' && matchBenchTag(extractText(messages[i]?.content)) !== null) {
              lastUserIdx = i
              break
            }
          }
          const toolMessages = messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool')
          const stepIdx = toolMessages.length
          const prevToolSnippet =
            toolMessages.length > 0
              ? extractText(toolMessages[toolMessages.length - 1]?.content)
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 160)
              : ''

          activeStreams++
          peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
          try {
            // Realistic TTFT with +-25% jitter
            const ttft = Math.round(opts.ttftMs * (0.75 + Math.random() * 0.5))
            await sleep(ttft)

            if (stepIdx < steps.length) {
              const step = steps[stepIdx]!
              const turnSuffix = tag.kind === 'work' ? `t${tag.turnIdx}_` : ''
              const callId = `call_${tag.runId}_${turnSuffix}${stepIdx}`
              const argsJson = JSON.stringify(step.args)
              const groundedReasoning = prevToolSnippet
                ? `Previous tool output observed: "${prevToolSnippet}". ${step.reasoning}`
                : step.reasoning
              toolCallsEmitted++
              const stats = await sendToolCallCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: groundedReasoning,
                assistantLead: step.assistantLead,
                callId,
                toolName: step.toolName,
                argsJson,
                paceArgs: step.paceArgs !== false,
                promptTokens,
                tokPerSec: opts.tokPerSec,
              })
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, true)
            } else {
              // Strictly verify golden marker from REAL tool outputs returned by the user's bwrap sandbox!
              const allToolText = toolMessages.map((m) => extractText(m.content)).join('\n')
              const expected = expectedMarkerFn(tag.runId)
              const hasMarker = allToolText.includes(expected)
              const extraGrepOk =
                activeOfficialId !== 'constraints-scheduling' || allToolText.includes('DTSTART:20240116T110000')
              const verified = hasMarker && extraGrepOk
              if (verified) verifiedPassCount++
              else verifiedFailCount++

              const tailSnippet = allToolText.replace(/\s+/g, ' ').trim().slice(-240)
              const finalResp = buildFinalResponseFn(tag.runId, verified, tailSnippet)

              const stats = await sendTextCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: finalResp.reasoning,
                text: finalResp.content,
                promptTokens,
                ttftMs: 0,
                tokPerSec: opts.tokPerSec,
              })
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.completionTokens, stats.streamSec, true)
            }
          } finally {
            activeStreams = Math.max(0, activeStreams - 1)
          }
          return
        }

        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `Not found: ${method} ${pathname}` }))
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        } else if (!res.writableEnded) {
          res.end()
        }
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve())
  })

  return {
    server,
    getStats: () => ({
      requestsTotal,
      activeStreams,
      peakActiveStreams,
      totalPromptTokens,
      totalCompletionTokens,
      totalPacedTokens,
      actualAvgTokPerSec:
        totalStreamSec > 0 ? Math.round((totalPacedTokens / totalStreamSec) * 10) / 10 : opts.tokPerSec,
      toolCallsEmitted,
      verifiedPassCount,
      verifiedFailCount,
      uniqueTasksExecuted: uniqueTasksSeen.size,
      uniqueSuitesExecuted: [...uniqueSuitesSeen].sort(),
      catalogTotalTasks: TBENCH_TRAJECTORIES.length,
      totalOfficialTasks: UNIFIED_MANIFEST.totalOfficialTasks,
    }),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

async function sendToolCallCompletion(p: {
  res: ServerResponse
  stream: boolean
  completionId: string
  created: number
  model: string
  reasoning: string
  assistantLead: string
  callId: string
  toolName: string
  argsJson: string
  paceArgs: boolean
  promptTokens: number
  tokPerSec: number
}): Promise<{ completionTokens: number; pacedTokens: number; streamSec: number }> {
  const completionTokens =
    estimateTokens(p.reasoning) + estimateTokens(p.assistantLead) + estimateTokens(p.argsJson) + 8
  const nonStreamPaced = p.paceArgs
    ? completionTokens
    : estimateTokens(p.reasoning) + estimateTokens(p.assistantLead) + 8

  if (!p.stream) {
    p.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    p.res.end(
      JSON.stringify({
        id: p.completionId,
        object: 'chat.completion',
        created: p.created,
        model: p.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              reasoning_content: p.reasoning,
              content: p.assistantLead,
              tool_calls: [
                {
                  id: p.callId,
                  type: 'function',
                  function: { name: p.toolName, arguments: p.argsJson },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: p.promptTokens,
          completion_tokens: completionTokens,
          total_tokens: p.promptTokens + completionTokens,
        },
      }),
    )
    return { completionTokens, pacedTokens: nonStreamPaced, streamSec: 0.01 }
  }

  p.res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  const pacer = new MonotonicTokenPacer(p.tokPerSec)
  let sentRole = false

  // 1. Stream reasoning_content at strictly <= tokPerSec
  for (const chunk of splitIntoTokenChunks(p.reasoning)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { reasoning_content: chunk } : { role: 'assistant', reasoning_content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    if (!ok) {
      const em = Math.round(pacer.tokensEmitted)
      return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec }
    }
    await pacer.pace(chunk)
  }

  // 2. Stream brief assistant explanation content at strictly <= tokPerSec
  for (const chunk of splitIntoTokenChunks(p.assistantLead)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { content: chunk } : { role: 'assistant', content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    if (!ok) {
      const em = Math.round(pacer.tokensEmitted)
      return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec }
    }
    await pacer.pace(chunk)
  }

  // 3. Stream tool_call header + chunked arguments
  //    When paceArgs === false (fixture unpacking only), stream args in 8KB chunks unpaced so
  //    50KB+ official test arrays do not distort 200 tok/s LLM streaming measurements.
  const argChunks = p.paceArgs
    ? splitIntoTokenChunks(p.argsJson)
    : splitIntoTokenChunks(p.argsJson, UNPACED_CHUNK_CHARS)
  const firstArg = argChunks[0] ?? ''
  if (
    !writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: {
            ...(sentRole ? {} : { role: 'assistant' }),
            tool_calls: [
              {
                index: 0,
                id: p.callId,
                type: 'function',
                function: { name: p.toolName, arguments: firstArg },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })
  ) {
    const em = Math.round(pacer.tokensEmitted)
    return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec }
  }
  if (p.paceArgs) {
    await pacer.pace(p.toolName + firstArg)
  }

  for (let i = 1; i < argChunks.length; i++) {
    const chunk = argChunks[i]!
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: chunk } }],
          },
          finish_reason: null,
        },
      ],
    })
    if (!ok) {
      const em = Math.round(pacer.tokensEmitted)
      return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec }
    }
    if (p.paceArgs) {
      await pacer.pace(chunk)
    }
  }

  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = p.paceArgs
    ? pacedTokens
    : Math.max(pacedTokens, pacedTokens + estimateTokens(p.argsJson))
  writeSse(p.res, {
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: {
      prompt_tokens: p.promptTokens,
      completion_tokens: finalCompletionTokens,
      total_tokens: p.promptTokens + finalCompletionTokens,
    },
  })
  if (!p.res.writableEnded) {
    p.res.write('data: [DONE]\n\n')
    p.res.end()
  }
  return { completionTokens: finalCompletionTokens, pacedTokens, streamSec: pacer.elapsedSec }
}

async function sendTextCompletion(p: {
  res: ServerResponse
  stream: boolean
  completionId: string
  created: number
  model: string
  reasoning: string
  text: string
  promptTokens: number
  ttftMs: number
  tokPerSec: number
}): Promise<{ completionTokens: number; streamSec: number }> {
  const completionTokens = (p.reasoning ? estimateTokens(p.reasoning) : 0) + estimateTokens(p.text)
  if (p.ttftMs > 0) await sleep(p.ttftMs)

  if (!p.stream) {
    p.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    p.res.end(
      JSON.stringify({
        id: p.completionId,
        object: 'chat.completion',
        created: p.created,
        model: p.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              ...(p.reasoning ? { reasoning_content: p.reasoning } : {}),
              content: p.text,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: p.promptTokens,
          completion_tokens: completionTokens,
          total_tokens: p.promptTokens + completionTokens,
        },
      }),
    )
    return { completionTokens, streamSec: 0.01 }
  }

  p.res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  const pacer = new MonotonicTokenPacer(p.tokPerSec)
  let sentRole = false

  for (const chunk of splitIntoTokenChunks(p.reasoning)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { reasoning_content: chunk } : { role: 'assistant', reasoning_content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    if (!ok) return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
    await pacer.pace(chunk)
  }

  for (const chunk of splitIntoTokenChunks(p.text)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { content: chunk } : { role: 'assistant', content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    if (!ok) return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
    await pacer.pace(chunk)
  }

  writeSse(p.res, {
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: p.promptTokens,
      completion_tokens: completionTokens,
      total_tokens: p.promptTokens + completionTokens,
    },
  })
  if (!p.res.writableEnded) {
    p.res.write('data: [DONE]\n\n')
    p.res.end()
  }
  return { completionTokens, streamSec: pacer.elapsedSec }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void (async () => {
    const host = process.env.MOCK_LLM_HOST ?? '0.0.0.0'
    const port = Number(process.env.MOCK_LLM_PORT ?? 4900)
    const modelId = process.env.MOCK_LLM_MODEL ?? 'tbench-replay-v1'
    const ttftMs = Number(process.env.MOCK_LLM_TTFT_MS ?? 320)
    const tokPerSec = Number(process.env.MOCK_LLM_TOK_PER_SEC ?? 200)

    const inst = await startMockLlmServer({ host, port, modelId, ttftMs, tokPerSec })
    console.log(
      `[dsh-mock-llm] listening on ${host}:${port} (model=${modelId}, ttft=${ttftMs}ms, speed=${tokPerSec} tok/s, catalog=${TBENCH_TRAJECTORIES.length} verified-native / ${UNIFIED_MANIFEST.totalOfficialTasks} official tasks across 7 runnable suites)`,
    )
    const shutdown = async () => {
      await inst.close()
      process.exit(0)
    }
    process.on('SIGTERM', () => void shutdown())
    process.on('SIGINT', () => void shutdown())
  })()
}
