import React from 'react'
import { z } from 'zod/v4'
import { createLibrary, defineComponent } from '@openuidev/react-lang'
import {
  AlertPropsSchema,
  BadgePropsSchema,
  BarChartPropsSchema,
  DividerPropsSchema,
  KeyValuePropsSchema,
  LinkButtonPropsSchema,
  MetricPropsSchema,
  ProgressPropsSchema,
  sanitizeOpenUiUrl,
  TablePropsSchema,
  TextPropsSchema,
} from '../schema.js'

const TONE_COLORS: Record<string, { bg: string; border: string; text: string; bar: string }> = {
  neutral: {
    bg: 'rgba(148, 163, 184, 0.14)',
    border: 'rgba(148, 163, 184, 0.3)',
    text: 'inherit',
    bar: '#64748b',
  },
  info: {
    bg: 'rgba(79, 140, 255, 0.14)',
    border: 'rgba(79, 140, 255, 0.38)',
    text: '#60a5fa',
    bar: '#4f8cff',
  },
  success: {
    bg: 'rgba(34, 197, 94, 0.14)',
    border: 'rgba(34, 197, 94, 0.38)',
    text: '#4ade80',
    bar: '#22c55e',
  },
  warning: {
    bg: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.38)',
    text: '#fbbf24',
    bar: '#f59e0b',
  },
  danger: {
    bg: 'rgba(239, 68, 68, 0.14)',
    border: 'rgba(239, 68, 68, 0.38)',
    text: '#f87171',
    bar: '#ef4444',
  },
}

const CHART_PALETTE = ['#4f8cff', '#22c55e', '#a855f7', '#f59e0b', '#06b6d4', '#ec4899']

function safeColor(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed
  if (/^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(trimmed)) return trimmed
  return undefined
}

const TextComponent = defineComponent({
  name: 'Text',
  props: TextPropsSchema,
  description: 'Display heading, body, muted note, or inline code text.',
  component: ({ props }) => {
    const variant = props.variant ?? 'body'
    if (variant === 'h1') {
      return <h2 style={{ margin: '2px 0', fontSize: 18, fontWeight: 700, lineHeight: 1.3 }}>{props.content}</h2>
    }
    if (variant === 'h2') {
      return <h3 style={{ margin: '2px 0', fontSize: 15, fontWeight: 700, lineHeight: 1.35 }}>{props.content}</h3>
    }
    if (variant === 'h3') {
      return <h4 style={{ margin: '2px 0', fontSize: 13.5, fontWeight: 600, lineHeight: 1.35 }}>{props.content}</h4>
    }
    if (variant === 'code') {
      return (
        <code
          style={{
            display: 'inline-block',
            padding: '2px 6px',
            borderRadius: 6,
            fontSize: 12,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            background: 'rgba(148,163,184,0.16)',
          }}
        >
          {props.content}
        </code>
      )
    }
    return (
      <p
        style={{
          margin: 0,
          fontSize: variant === 'muted' ? 12 : 13,
          opacity: variant === 'muted' ? 0.72 : 0.95,
          lineHeight: 1.5,
          whiteSpace: 'pre-wrap',
        }}
      >
        {props.content}
      </p>
    )
  },
})

const BadgeComponent = defineComponent({
  name: 'Badge',
  props: BadgePropsSchema,
  description: 'Compact status pill badge with semantic tone.',
  component: ({ props }) => {
    const palette = TONE_COLORS[props.tone ?? 'neutral'] ?? TONE_COLORS.neutral!
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '2px 9px',
          borderRadius: 999,
          fontSize: 11.5,
          fontWeight: 600,
          background: palette.bg,
          border: `1px solid ${palette.border}`,
          color: palette.text,
          width: 'fit-content',
        }}
      >
        {props.text}
      </span>
    )
  },
})

const DividerComponent = defineComponent({
  name: 'Divider',
  props: DividerPropsSchema,
  description: 'Horizontal section separator with optional centered label.',
  component: ({ props }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '4px 0' }}>
      <div style={{ flex: 1, height: 1, background: 'rgba(148,163,184,0.22)' }} />
      {props.label ? <span style={{ fontSize: 11, opacity: 0.65 }}>{props.label}</span> : null}
      <div style={{ flex: 1, height: 1, background: 'rgba(148,163,184,0.22)' }} />
    </div>
  ),
})

const MetricComponent = defineComponent({
  name: 'Metric',
  props: MetricPropsSchema,
  description: 'KPI card showing label, primary value, optional delta text, and trend direction.',
  component: ({ props }) => {
    const trendColor =
      props.trend === 'up' ? '#4ade80' : props.trend === 'down' ? '#f87171' : 'rgba(148,163,184,0.85)'
    const arrow = props.trend === 'up' ? '▲ ' : props.trend === 'down' ? '▼ ' : ''
    return (
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 10,
          border: '1px solid rgba(148,163,184,0.22)',
          background: 'rgba(148,163,184,0.06)',
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
        }}
      >
        <div style={{ fontSize: 11.5, opacity: 0.72 }}>{props.label}</div>
        <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.2 }}>{props.value}</div>
        {props.change ? (
          <div style={{ fontSize: 11.5, fontWeight: 600, color: trendColor }}>
            {arrow}
            {props.change}
          </div>
        ) : null}
      </div>
    )
  },
})

const AlertComponent = defineComponent({
  name: 'Alert',
  props: AlertPropsSchema,
  description: 'Highlighted callout banner for info, success, warning, or danger notices.',
  component: ({ props }) => {
    const palette = TONE_COLORS[props.tone ?? 'info'] ?? TONE_COLORS.info!
    return (
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 10,
          background: palette.bg,
          border: `1px solid ${palette.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        }}
      >
        <strong style={{ fontSize: 13, color: palette.text }}>{props.title}</strong>
        <div style={{ fontSize: 12.5, opacity: 0.9, lineHeight: 1.45 }}>{props.message}</div>
      </div>
    )
  },
})

const ProgressComponent = defineComponent({
  name: 'Progress',
  props: ProgressPropsSchema,
  description: 'Labeled horizontal progress bar (value out of max, default 100).',
  component: ({ props }) => {
    const max = typeof props.max === 'number' && props.max > 0 ? props.max : 100
    const val = typeof props.value === 'number' && Number.isFinite(props.value) ? props.value : 0
    const pct = Math.max(0, Math.min(100, (val / max) * 100))
    const palette = TONE_COLORS[props.tone ?? 'info'] ?? TONE_COLORS.info!
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
          <span>{props.label}</span>
          <span style={{ opacity: 0.78, fontVariantNumeric: 'tabular-nums' }}>
            {Math.round(pct)}% ({val}/{max})
          </span>
        </div>
        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: 'rgba(148,163,184,0.2)',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: '100%',
              borderRadius: 999,
              background: palette.bar,
              transition: 'width 180ms ease',
            }}
          />
        </div>
      </div>
    )
  },
})

const KeyValueComponent = defineComponent({
  name: 'KeyValue',
  props: KeyValuePropsSchema,
  description: 'Structured key-value metadata table.',
  component: ({ props }) => {
    const items = Array.isArray(props.items) ? props.items : []
    return (
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(100px, auto) 1fr', gap: '6px 14px', fontSize: 12.5 }}>
        {items.map((item, idx) => (
          <React.Fragment key={idx}>
            <div style={{ opacity: 0.68, fontWeight: 500 }}>{item.key}</div>
            <div style={{ wordBreak: 'break-word' }}>{item.value}</div>
          </React.Fragment>
        ))}
      </div>
    )
  },
})

const TableComponent = defineComponent({
  name: 'Table',
  props: TablePropsSchema,
  description: 'Structured data table with header columns, rows, and optional caption.',
  component: ({ props }) => {
    const columns = Array.isArray(props.columns) ? props.columns : []
    const rows = Array.isArray(props.rows) ? props.rows : []
    return (
      <div style={{ overflowX: 'auto', borderRadius: 8, border: '1px solid rgba(148,163,184,0.22)' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
          {props.caption ? (
            <caption style={{ textAlign: 'left', padding: '8px 10px', fontSize: 12, opacity: 0.72 }}>
              {props.caption}
            </caption>
          ) : null}
          <thead>
            <tr style={{ background: 'rgba(148,163,184,0.1)' }}>
              {columns.map((col, idx) => (
                <th
                  key={idx}
                  style={{
                    textAlign: 'left',
                    padding: '7px 10px',
                    fontWeight: 600,
                    borderBottom: '1px solid rgba(148,163,184,0.2)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rIdx) => (
              <tr key={rIdx} style={{ borderTop: rIdx > 0 ? '1px solid rgba(148,163,184,0.12)' : undefined }}>
                {(Array.isArray(row) ? row : []).map((cell, cIdx) => (
                  <td key={cIdx} style={{ padding: '7px 10px', verticalAlign: 'top' }}>
                    {cell === null || cell === undefined ? '—' : String(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  },
})

const BarChartComponent = defineComponent({
  name: 'BarChart',
  props: BarChartPropsSchema,
  description: 'Horizontal comparison bar chart for numeric series.',
  component: ({ props }) => {
    const items = Array.isArray(props.items) ? props.items : []
    const maxVal = items.reduce((acc, it) => Math.max(acc, Number.isFinite(it.value) ? Math.abs(it.value) : 0), 0) || 1
    const unit = props.unit ?? ''
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {props.title ? <div style={{ fontSize: 13, fontWeight: 600 }}>{props.title}</div> : null}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {items.map((it, idx) => {
            const v = Number.isFinite(it.value) ? it.value : 0
            const pct = Math.max(2, Math.min(100, (Math.abs(v) / maxVal) * 100))
            const color = safeColor(it.color) ?? CHART_PALETTE[idx % CHART_PALETTE.length]!
            return (
              <div key={idx} style={{ display: 'grid', gridTemplateColumns: 'minmax(88px, 140px) 1fr auto', gap: 8, alignItems: 'center', fontSize: 12 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.label}>
                  {it.label}
                </span>
                <div style={{ height: 10, borderRadius: 999, background: 'rgba(148,163,184,0.16)', overflow: 'hidden' }}>
                  <div style={{ width: `${pct}%`, height: '100%', borderRadius: 999, background: color }} />
                </div>
                <span style={{ fontVariantNumeric: 'tabular-nums', opacity: 0.85, minWidth: 42, textAlign: 'right' }}>
                  {v}
                  {unit}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    )
  },
})

const LinkButtonComponent = defineComponent({
  name: 'LinkButton',
  props: LinkButtonPropsSchema,
  description: 'External link button (http/https only, opens in a new tab).',
  component: ({ props }) => {
    const safeHref = sanitizeOpenUiUrl(props.href)
    if (!safeHref) {
      return (
        <span style={{ fontSize: 12, opacity: 0.6 }}>
          {props.label} (invalid URL blocked)
        </span>
      )
    }
    const isPrimary = props.tone !== 'secondary'
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer nofollow"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '6px 12px',
          borderRadius: 8,
          fontSize: 12.5,
          fontWeight: 600,
          textDecoration: 'none',
          width: 'fit-content',
          background: isPrimary ? '#4f8cff' : 'rgba(148,163,184,0.16)',
          color: isPrimary ? '#ffffff' : 'inherit',
          border: isPrimary ? 'none' : '1px solid rgba(148,163,184,0.3)',
        }}
      >
        {props.label} ↗
      </a>
    )
  },
})

const leafRef = z.union([
  TextComponent.ref,
  BadgeComponent.ref,
  DividerComponent.ref,
  MetricComponent.ref,
  AlertComponent.ref,
  ProgressComponent.ref,
  KeyValueComponent.ref,
  TableComponent.ref,
  BarChartComponent.ref,
  LinkButtonComponent.ref,
])

const CardComponent = defineComponent({
  name: 'Card',
  props: z.object({
    title: z.string().optional(),
    subtitle: z.string().optional(),
    children: z.array(leafRef),
  }),
  description: 'Titled container card grouping related metrics, charts, tables, or notes.',
  component: ({ props, renderNode }) => (
    <div
      style={{
        padding: '12px 14px',
        borderRadius: 12,
        border: '1px solid rgba(148,163,184,0.24)',
        background: 'rgba(148,163,184,0.05)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      {props.title || props.subtitle ? (
        <div>
          {props.title ? <div style={{ fontSize: 14, fontWeight: 700 }}>{props.title}</div> : null}
          {props.subtitle ? <div style={{ fontSize: 12, opacity: 0.72, marginTop: 2 }}>{props.subtitle}</div> : null}
        </div>
      ) : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>{renderNode(props.children)}</div>
    </div>
  ),
})

const GridComponent = defineComponent({
  name: 'Grid',
  props: z.object({
    children: z.array(z.union([CardComponent.ref, leafRef])),
    columns: z.number().optional(),
    gap: z.number().optional(),
  }),
  description: 'Responsive multi-column grid (columns 1..4).',
  component: ({ props, renderNode }) => {
    const cols = Math.max(1, Math.min(4, Math.round(props.columns ?? 2)))
    const gap = Math.max(4, Math.min(28, Math.round(props.gap ?? 10)))
    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gap,
        }}
      >
        {renderNode(props.children)}
      </div>
    )
  },
})

const StackComponent = defineComponent({
  name: 'Stack',
  props: z.object({
    children: z.array(z.union([GridComponent.ref, CardComponent.ref, leafRef])),
    direction: z.enum(['vertical', 'horizontal']).optional(),
    gap: z.number().optional(),
  }),
  description: 'Root flex stack container laying out children vertically or horizontally.',
  component: ({ props, renderNode }) => {
    const isRow = props.direction === 'horizontal'
    const gap = Math.max(4, Math.min(28, Math.round(props.gap ?? 10)))
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: isRow ? 'row' : 'column',
          flexWrap: isRow ? 'wrap' : 'nowrap',
          gap,
          width: '100%',
        }}
      >
        {renderNode(props.children)}
      </div>
    )
  },
})

export const openUiClientLibrary = createLibrary({
  root: 'Stack',
  components: [
    StackComponent,
    GridComponent,
    CardComponent,
    TextComponent,
    MetricComponent,
    TableComponent,
    BarChartComponent,
    BadgeComponent,
    AlertComponent,
    ProgressComponent,
    KeyValueComponent,
    LinkButtonComponent,
    DividerComponent,
  ],
})
