import React, { useState } from 'react'
import { Renderer } from '@openuidev/react-lang'
import { OPENUI_COMPONENT_NAMES } from '../schema.js'
import { openUiClientLibrary } from './registry.js'

export const inject = ['slots']

class OpenUiErrorBoundary extends React.Component<
  { fallbackCode: string; children: React.ReactNode },
  { error: string | null }
> {
  constructor(props: { fallbackCode: string; children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error) {
    return { error: error?.message || 'OpenUI 渲染异常' }
  }

  componentDidUpdate(prevProps: { fallbackCode: string }) {
    if (prevProps.fallbackCode !== this.props.fallbackCode && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            padding: 10,
            borderRadius: 8,
            border: '1px solid rgba(239,68,68,0.4)',
            background: 'rgba(239,68,68,0.08)',
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 6 }}>OpenUI 渲染降级：{this.state.error}</div>
          <pre style={{ margin: 0, overflowX: 'auto', fontSize: 11.5, opacity: 0.85 }}>{this.props.fallbackCode}</pre>
        </div>
      )
    }
    return this.props.children
  }
}

export function OpenUiSurface(props: {
  code: string
  title?: string
  streaming?: boolean
  sourceKind: 'fence' | 'tool'
}) {
  const [showSource, setShowSource] = useState(false)
  const [parseErrors, setParseErrors] = useState<string[]>([])

  return (
    <div
      data-dsh-openui-surface={props.sourceKind}
      style={{
        margin: '8px 0',
        borderRadius: 12,
        border: '1px solid rgba(79, 140, 255, 0.28)',
        background: 'rgba(15, 23, 42, 0.04)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '7px 12px',
          borderBottom: '1px solid rgba(148, 163, 184, 0.18)',
          background: 'rgba(79, 140, 255, 0.08)',
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            style={{
              padding: '1px 7px',
              borderRadius: 999,
              background: 'rgba(79, 140, 255, 0.22)',
              color: '#60a5fa',
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: '0.02em',
            }}
          >
            OpenUI
          </span>
          {props.title ? (
            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {props.title}
            </strong>
          ) : null}
          {props.streaming ? (
            <span style={{ fontSize: 11, opacity: 0.72 }}>生成中…</span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setShowSource((v) => !v)}
          style={{
            padding: '2px 8px',
            borderRadius: 6,
            border: '1px solid rgba(148, 163, 184, 0.3)',
            background: 'transparent',
            color: 'inherit',
            fontSize: 11,
            cursor: 'pointer',
          }}
        >
          {showSource ? '切换预览' : '查看源码'}
        </button>
      </div>

      <div style={{ padding: 12 }}>
        {showSource ? (
          <pre
            style={{
              margin: 0,
              overflowX: 'auto',
              fontSize: 12,
              lineHeight: 1.5,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            }}
          >
            {props.code}
          </pre>
        ) : (
          <OpenUiErrorBoundary fallbackCode={props.code}>
            <Renderer
              response={props.code}
              library={openUiClientLibrary}
              isStreaming={Boolean(props.streaming)}
              onError={(errs) => {
                setParseErrors(errs.map((e) => e.message ?? String(e)).slice(0, 3))
              }}
            />
            {!props.streaming && parseErrors.length > 0 ? (
              <div style={{ marginTop: 8, fontSize: 11, opacity: 0.7 }}>
                OpenUI 提示：{parseErrors.join('；')}
              </div>
            ) : null}
          </OpenUiErrorBoundary>
        )}
      </div>
    </div>
  )
}

function tryParseJson(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractToolOpenUiPayload(block: unknown): { title?: string; code: string } {
  if (!block || typeof block !== 'object') return { code: '' }
  const b = block as Record<string, unknown>

  const candidates: Array<Record<string, unknown> | undefined> = [
    tryParseJson((b.args as Record<string, unknown> | undefined)?.parsed),
    tryParseJson((b.args as Record<string, unknown> | undefined)?.value),
    tryParseJson((b.args as Record<string, unknown> | undefined)?.raw),
    tryParseJson(b.argsRaw),
    tryParseJson((b.call as Record<string, unknown> | undefined)?.argsRaw),
    tryParseJson(b.result),
  ]

  for (const cand of candidates) {
    if (cand && typeof cand.code === 'string' && cand.code.trim()) {
      return {
        title: typeof cand.title === 'string' ? cand.title : undefined,
        code: cand.code,
      }
    }
  }
  return { code: '' }
}

export function apply(ctx: any) {
  ;(window as unknown as Record<string, unknown>).__DSH_OPENUI_READY__ = {
    version: '0.1.0',
    components: [...OPENUI_COMPONENT_NAMES],
  }

  function OpenUiFenceLayer(props: {
    lang?: string
    code?: string
    streaming?: boolean
    children?: React.ReactNode
  }) {
    const lang = (props.lang ?? '').toLowerCase()
    if (lang !== 'openui' && lang !== 'openui-lang') {
      return <>{props.children}</>
    }
    return (
      <OpenUiSurface
        code={props.code ?? ''}
        streaming={Boolean(props.streaming)}
        sourceKind="fence"
      />
    )
  }

  function RenderOpenUiToolView(props: {
    phase: 'preparing' | 'start' | 'result'
    block: unknown
  }) {
    const payload = extractToolOpenUiPayload(props.block)
    if (!payload.code) {
      return (
        <div
          data-dsh-openui-surface="tool-pending"
          style={{
            padding: '8px 12px',
            borderRadius: 10,
            border: '1px solid rgba(79,140,255,0.28)',
            background: 'rgba(79,140,255,0.06)',
            fontSize: 12,
          }}
        >
          正在生成 OpenUI 交互组件…
        </div>
      )
    }
    return (
      <OpenUiSurface
        title={payload.title}
        code={payload.code}
        streaming={props.phase !== 'result'}
        sourceKind="tool"
      />
    )
  }

  ctx.effect(() =>
    ctx.slots.inject('conversation.chat.markdown.fence', () =>
      ctx.slots.register(
        { name: 'conversation.chat.markdown.fence', id: 'dsh-server-openui-fence' },
        OpenUiFenceLayer,
      ),
    ),
  )

  ctx.effect(() =>
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register({ name: 'tool.call.toolview', key: 'render_openui' }, RenderOpenUiToolView),
    ),
  )
}
