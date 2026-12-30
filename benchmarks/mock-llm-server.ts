#!/usr/bin/env node
/**
 * Realistic 200 tokens/sec OpenAI-Compatible SSE Mock LLM Server
 * backed by ALL 89 official Terminal-Bench 2.0 tasks
 * (https://github.com/harbor-framework/terminal-bench-2).
 *
 * Designed to emulate a real Coding Reasoning LLM (like DeepSeek-R1 / Claude / GPT):
 *   - Monotonic-clock token pacer capped strictly at `MOCK_LLM_TOK_PER_SEC` (default: 200 tok/s)
 *   - Realistic TTFT jitter (`MOCK_LLM_TTFT_MS`, default: 320ms ± 25%)
 *   - Streams `delta.reasoning_content` (chain-of-thought), `delta.content`, AND
 *     chunked `delta.tool_calls` arguments strictly at 200 tokens/sec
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
} from './tbench-trajectories.ts'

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

function parseTbenchTag(messages: ChatMessage[]): { taskId: string; runId: string; userTag: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const txt = extractText(m.content)
    const match = /\[TBENCH:([a-zA-Z0-9._-]+):([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]+)\]/.exec(txt)
    if (match) {
      return { taskId: match[1]!, runId: match[2]!, userTag: match[3]! }
    }
  }
  return null
}

function isAuxiliaryTitlePrompt(body: ChatCompletionRequest, messages: ChatMessage[]): boolean {
  const maxTok = body.max_tokens ?? body.max_completion_tokens
  if (typeof maxTok === 'number' && maxTok <= 80) return true
  const combined = messages.map((m) => extractText(m.content)).join('\n')
  return /generate a (concise |short )?title|session title|summarize.*title/i.test(combined)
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

function splitIntoTokenChunks(text: string): string[] {
  if (!text) return []
  const chunkChars = CHARS_PER_TOKEN * TOKENS_PER_CHUNK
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
  let totalStreamSec = 0
  let pacedStreamsCompleted = 0
  const uniqueTasksSeen = new Set<string>()

  const recordStreamCompletion = (promptTokens: number, completionTokens: number, streamSec: number, paced: boolean) => {
    totalPromptTokens += promptTokens
    totalCompletionTokens += completionTokens
    if (paced && completionTokens >= 10) {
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
            totalStreamSec > 0 ? Math.round((totalCompletionTokens / totalStreamSec) * 10) / 10 : opts.tokPerSec
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: true,
              service: 'dsh-mock-llm',
              model: opts.modelId,
              dataset: TERMINAL_BENCH_CATALOG.dataset,
              repoUrl: TERMINAL_BENCH_CATALOG.repoUrl,
              commitSha: TERMINAL_BENCH_CATALOG.commitSha,
              catalogTotalTasks: TBENCH_TRAJECTORIES.length,
              liveExecTasks: TBENCH_TRAJECTORIES.filter((t) => t.execMode === 'live-exec').length,
              configuredTtftMs: opts.ttftMs,
              configuredTokPerSec: opts.tokPerSec,
              actualAvgTokPerSec: avgTokPerSec,
              pacedStreamsCompleted,
              requestsTotal,
              activeStreams,
              peakActiveStreams,
              totalPromptTokens,
              totalCompletionTokens,
              toolCallsEmitted,
              verifiedPassCount,
              verifiedFailCount,
              uniqueTasksExecuted: uniqueTasksSeen.size,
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
                  owned_by: 'dsh-server-tbench-2',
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

          const tag = parseTbenchTag(messages)

          // 1. Background session auto-titling calls stay fast and lightweight
          if (!tag && isAuxiliaryTitlePrompt(body, messages)) {
            const titleText = 'Terminal-Bench 2.0 Session'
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
            recordStreamCompletion(promptTokens, stats.completionTokens, stats.streamSec, false)
            return
          }

          // 2. Interactive non-TBENCH prompt from Web UI -> behave like a realistic 200 tok/s coding LLM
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
                  `- **Loaded dataset**: ${TBENCH_TRAJECTORIES.length} official Terminal-Bench 2.0 tasks from ${TERMINAL_BENCH_CATALOG.repoUrl}\n` +
                  `- **Tip**: Send any \`[TBENCH:<task-id>:<run-id>:<user>]\` prompt to trigger a full multi-step coding & sandbox verification trajectory.`,
                promptTokens,
                ttftMs: ttft,
                tokPerSec: opts.tokPerSec,
              })
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.streamSec, true)
            } finally {
              activeStreams = Math.max(0, activeStreams - 1)
            }
            return
          }

          // 3. Official Terminal-Bench 2.0 multi-step coding agent turn
          const traj = getTrajectoryById(tag.taskId) ?? TBENCH_TRAJECTORIES[0]!
          uniqueTasksSeen.add(traj.id)
          const steps = traj.buildSteps(tag.runId, tag.userTag)

          // Count tool responses AFTER the latest user message containing [TBENCH:...]
          let lastUserIdx = -1
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === 'user' && extractText(messages[i]?.content).includes('[TBENCH:')) {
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
              const callId = `call_${tag.runId}_${stepIdx}`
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
                promptTokens,
                tokPerSec: opts.tokPerSec,
              })
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.streamSec, true)
            } else {
              // Strictly verify golden marker from REAL tool outputs returned by the user's bwrap sandbox!
              const allToolText = toolMessages.map((m) => extractText(m.content)).join('\n')
              const expected = traj.expectedMarker(tag.runId)
              const hasMarker = allToolText.includes(expected)
              const extraGrepOk =
                traj.id !== 'constraints-scheduling' || allToolText.includes('DTSTART:20240116T110000')
              const verified = hasMarker && extraGrepOk
              if (verified) verifiedPassCount++
              else verifiedFailCount++

              const tailSnippet = allToolText.replace(/\s+/g, ' ').trim().slice(-240)
              const finalResp = traj.buildFinalResponse(tag.runId, verified, tailSnippet)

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
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.streamSec, true)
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
      actualAvgTokPerSec:
        totalStreamSec > 0 ? Math.round((totalCompletionTokens / totalStreamSec) * 10) / 10 : opts.tokPerSec,
      toolCallsEmitted,
      verifiedPassCount,
      verifiedFailCount,
      uniqueTasksExecuted: uniqueTasksSeen.size,
      catalogTotalTasks: TBENCH_TRAJECTORIES.length,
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
  promptTokens: number
  tokPerSec: number
}): Promise<{ completionTokens: number; streamSec: number }> {
  const completionTokens =
    estimateTokens(p.reasoning) + estimateTokens(p.assistantLead) + estimateTokens(p.argsJson) + 8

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
    if (!ok) return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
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
    if (!ok) return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
    await pacer.pace(chunk)
  }

  // 3. Stream tool_call header + chunked arguments at strictly <= tokPerSec
  const argChunks = splitIntoTokenChunks(p.argsJson)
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
    return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
  }
  await pacer.pace(p.toolName + firstArg)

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
    if (!ok) return { completionTokens: Math.round(pacer.tokensEmitted), streamSec: pacer.elapsedSec }
    await pacer.pace(chunk)
  }

  const finalCompletionTokens = Math.max(1, Math.round(pacer.tokensEmitted))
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
  return { completionTokens: finalCompletionTokens, streamSec: pacer.elapsedSec }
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
  const host = process.env.MOCK_LLM_HOST ?? '0.0.0.0'
  const port = Number(process.env.MOCK_LLM_PORT ?? 4900)
  const modelId = process.env.MOCK_LLM_MODEL ?? 'tbench-replay-v1'
  const ttftMs = Number(process.env.MOCK_LLM_TTFT_MS ?? 320)
  const tokPerSec = Number(process.env.MOCK_LLM_TOK_PER_SEC ?? 200)

  const inst = await startMockLlmServer({ host, port, modelId, ttftMs, tokPerSec })
  console.log(
    `[dsh-mock-llm] listening on ${host}:${port} (model=${modelId}, ttft=${ttftMs}ms, speed=${tokPerSec} tok/s, dataset=${TERMINAL_BENCH_CATALOG.dataset} [${TBENCH_TRAJECTORIES.length} tasks])`,
  )
  const shutdown = async () => {
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
