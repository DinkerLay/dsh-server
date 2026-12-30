#!/usr/bin/env node
/**
 * Deterministic OpenAI-Compatible SSE Mock LLM Server for Terminal-Bench 2.0
 * Multi-User Load Testing (`dsh-server` v2).
 *
 * Implements standard OpenAI Chat Completions (`POST /v1/chat/completions`,
 * streaming SSE + non-streaming JSON) and `GET /v1/models` with zero external
 * dependencies, realistic configurable TTFT & token throughput, and golden
 * verification of real `bwrap` sandbox tool outputs.
 *
 * Env:
 *   MOCK_LLM_HOST=0.0.0.0
 *   MOCK_LLM_PORT=4900
 *   MOCK_LLM_MODEL=tbench-replay-v1
 *   MOCK_LLM_TTFT_MS=180
 *   MOCK_LLM_TOK_PER_SEC=140
 */

import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { getTrajectoryById, TBENCH_TRAJECTORIES } from './tbench-trajectories.ts'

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
  stream_options?: { include_usage?: boolean }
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
    const match = /\[TBENCH:([a-z0-9-]+):([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]+)\]/.exec(txt)
    if (match) {
      return { taskId: match[1]!, runId: match[2]!, userTag: match[3]! }
    }
  }
  return null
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

export async function startMockLlmServer(opts: MockLlmServerOptions) {
  let requestsTotal = 0
  let activeStreams = 0
  let toolCallsEmitted = 0
  let verifiedPassCount = 0
  let verifiedFailCount = 0

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname
        const method = req.method ?? 'GET'

        if (pathname === '/health' && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: true,
              service: 'dsh-mock-llm',
              model: opts.modelId,
              ttftMs: opts.ttftMs,
              tokPerSec: opts.tokPerSec,
              requestsTotal,
              activeStreams,
              toolCallsEmitted,
              verifiedPassCount,
              verifiedFailCount,
              trajectories: TBENCH_TRAJECTORIES.map((t) => ({ id: t.id, source: t.sourceTask })),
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
                  owned_by: 'dsh-server-benchmark',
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
          const promptTokens = Math.max(64, Math.round(promptChars / 4))

          const tag = parseTbenchTag(messages)

          // Handle DSH background auxiliary calls (e.g., auto session titling) fast with no tool calls
          if (!tag) {
            const titleText = 'TerminalBench Task Run'
            await sendTextCompletion({
              res,
              stream,
              completionId,
              created,
              model,
              text: titleText,
              promptTokens,
              ttftMs: 15,
              tokPerSec: 1000,
            })
            return
          }

          const traj = getTrajectoryById(tag.taskId) ?? TBENCH_TRAJECTORIES[0]!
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

          activeStreams++
          try {
            // Simulate realistic TTFT with +-20% jitter
            const jitter = Math.round(opts.ttftMs * (0.8 + Math.random() * 0.4))
            await sleep(jitter)

            if (stepIdx < steps.length) {
              const step = steps[stepIdx]!
              const callId = `call_${tag.runId}_${stepIdx}`
              const argsJson = JSON.stringify(step.args)
              toolCallsEmitted++
              await sendToolCallCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                thought: step.thought,
                callId,
                toolName: step.toolName,
                argsJson,
                promptTokens,
                tokPerSec: opts.tokPerSec,
              })
            } else {
              // Verify golden marker across real tool outputs returned by the bwrap sandbox!
              const allToolText = toolMessages.map((m) => extractText(m.content)).join('\n')
              const expected = traj.expectedMarker(tag.runId)
              const hasMarker = allToolText.includes(expected)
              const extraGrepOk =
                traj.id !== 'tb2-constraints-scheduling' || allToolText.includes('DTSTART:20240116T110000')
              const verified = hasMarker && extraGrepOk
              if (verified) verifiedPassCount++
              else verifiedFailCount++

              const tailSnippet = allToolText.replace(/\s+/g, ' ').slice(-220)
              const finalText =
                (verified ? `VERIFIED_PASS (${expected})\n` : `VERIFIED_FAIL (missing ${expected})\n`) +
                traj.buildFinalSummary(tag.runId, verified, tailSnippet)

              await sendTextCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                text: finalText,
                promptTokens,
                ttftMs: 0,
                tokPerSec: opts.tokPerSec,
              })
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
      toolCallsEmitted,
      verifiedPassCount,
      verifiedFailCount,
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
  thought: string
  callId: string
  toolName: string
  argsJson: string
  promptTokens: number
  tokPerSec: number
}): Promise<void> {
  const completionTokens = Math.max(24, Math.ceil((p.thought.length + p.argsJson.length) / 4))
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
              content: p.thought,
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
    return
  }

  p.res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  const emit = (payload: unknown) => {
    if (!p.res.writableEnded) {
      p.res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
  }

  // First chunk: role + thought preview
  emit({
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: { role: 'assistant', content: p.thought + '\n' }, finish_reason: null }],
  })

  // Stream tool_calls header + arguments in realistic chunks
  emit({
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: p.callId,
              type: 'function',
              function: { name: p.toolName, arguments: '' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  })

  const chunkChars = 48
  const delayPerChunkMs = Math.max(4, Math.round(((chunkChars / 4) / Math.max(20, p.tokPerSec)) * 1000))
  for (let i = 0; i < p.argsJson.length; i += chunkChars) {
    if (p.res.destroyed || p.res.writableEnded) return
    const piece = p.argsJson.slice(i, i + chunkChars)
    emit({
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: piece } }],
          },
          finish_reason: null,
        },
      ],
    })
    if (i + chunkChars < p.argsJson.length) {
      await sleep(delayPerChunkMs)
    }
  }

  emit({
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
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
}

async function sendTextCompletion(p: {
  res: ServerResponse
  stream: boolean
  completionId: string
  created: number
  model: string
  text: string
  promptTokens: number
  ttftMs: number
  tokPerSec: number
}): Promise<void> {
  const completionTokens = Math.max(12, Math.ceil(p.text.length / 4))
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
            message: { role: 'assistant', content: p.text },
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
    return
  }

  p.res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  const emit = (payload: unknown) => {
    if (!p.res.writableEnded) {
      p.res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
  }

  emit({
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  })

  const chunkChars = 32
  const delayPerChunkMs = Math.max(4, Math.round(((chunkChars / 4) / Math.max(20, p.tokPerSec)) * 1000))
  for (let i = 0; i < p.text.length; i += chunkChars) {
    if (p.res.destroyed || p.res.writableEnded) return
    emit({
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [{ index: 0, delta: { content: p.text.slice(i, i + chunkChars) }, finish_reason: null }],
    })
    if (i + chunkChars < p.text.length) {
      await sleep(delayPerChunkMs)
    }
  }

  emit({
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
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.MOCK_LLM_HOST ?? '0.0.0.0'
  const port = Number(process.env.MOCK_LLM_PORT ?? 4900)
  const modelId = process.env.MOCK_LLM_MODEL ?? 'tbench-replay-v1'
  const ttftMs = Number(process.env.MOCK_LLM_TTFT_MS ?? 180)
  const tokPerSec = Number(process.env.MOCK_LLM_TOK_PER_SEC ?? 140)

  const inst = await startMockLlmServer({ host, port, modelId, ttftMs, tokPerSec })
  console.log(
    `[dsh-mock-llm] listening on http://${host}:${port}/v1 (model=${modelId}, ttft=${ttftMs}ms, speed=${tokPerSec} tok/s, trajectories=${TBENCH_TRAJECTORIES.length})`,
  )

  const shutdown = async () => {
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}
