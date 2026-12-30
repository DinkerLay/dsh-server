import { z } from 'zod/v4'
import { createLibrary, createParser, defineComponent } from '@openuidev/react-lang'

export const OPENUI_MAX_CODE_BYTES = 128 * 1024

export const OPENUI_COMPONENT_NAMES = [
  'Stack',
  'Grid',
  'Card',
  'Text',
  'Metric',
  'Table',
  'BarChart',
  'Badge',
  'Alert',
  'Progress',
  'KeyValue',
  'LinkButton',
  'Divider',
] as const

export const TextPropsSchema = z.object({
  content: z.string(),
  variant: z.enum(['h1', 'h2', 'h3', 'body', 'muted', 'code']).optional(),
})

export const BadgePropsSchema = z.object({
  text: z.string(),
  tone: z.enum(['neutral', 'info', 'success', 'warning', 'danger']).optional(),
})

export const DividerPropsSchema = z.object({
  label: z.string().optional(),
})

export const MetricPropsSchema = z.object({
  label: z.string(),
  value: z.string(),
  change: z.string().optional(),
  trend: z.enum(['up', 'down', 'neutral']).optional(),
})

export const AlertPropsSchema = z.object({
  title: z.string(),
  message: z.string(),
  tone: z.enum(['info', 'success', 'warning', 'danger']).optional(),
})

export const ProgressPropsSchema = z.object({
  label: z.string(),
  value: z.number(),
  max: z.number().optional(),
  tone: z.enum(['info', 'success', 'warning', 'danger']).optional(),
})

export const KeyValuePropsSchema = z.object({
  items: z.array(
    z.object({
      key: z.string(),
      value: z.string(),
    }),
  ),
})

export const TablePropsSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
  caption: z.string().optional(),
})

export const BarChartPropsSchema = z.object({
  title: z.string().optional(),
  items: z.array(
    z.object({
      label: z.string(),
      value: z.number(),
      color: z.string().optional(),
    }),
  ),
  unit: z.string().optional(),
})

export const LinkButtonPropsSchema = z.object({
  label: z.string(),
  href: z.string(),
  tone: z.enum(['primary', 'secondary']).optional(),
})

/**
 * Strict URL sanitizer for generative UI links: only http/https/mailto are permitted.
 * Blocks `javascript:`, `data:`, `vbscript:`, and protocol-relative injection.
 */
export function sanitizeOpenUiUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('//')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return parsed.toString()
    }
  } catch {
    return null
  }
  return null
}

/**
 * Pure schema-only OpenUI library (no DOM required) used on the Host to generate
 * the LLM system prompt and validate OpenUI Lang programs deterministically.
 */
function buildSchemaOnlyLibrary() {
  const noop = () => null

  const Text = defineComponent({
    name: 'Text',
    props: TextPropsSchema,
    description: 'Display heading, body, muted note, or inline code text.',
    component: noop,
  })
  const Badge = defineComponent({
    name: 'Badge',
    props: BadgePropsSchema,
    description: 'Compact status pill badge with semantic tone.',
    component: noop,
  })
  const Divider = defineComponent({
    name: 'Divider',
    props: DividerPropsSchema,
    description: 'Horizontal section separator with optional centered label.',
    component: noop,
  })
  const Metric = defineComponent({
    name: 'Metric',
    props: MetricPropsSchema,
    description: 'KPI card showing label, primary value, optional delta text, and trend direction.',
    component: noop,
  })
  const Alert = defineComponent({
    name: 'Alert',
    props: AlertPropsSchema,
    description: 'Highlighted callout banner for info, success, warning, or danger notices.',
    component: noop,
  })
  const Progress = defineComponent({
    name: 'Progress',
    props: ProgressPropsSchema,
    description: 'Labeled horizontal progress bar (value out of max, default 100).',
    component: noop,
  })
  const KeyValue = defineComponent({
    name: 'KeyValue',
    props: KeyValuePropsSchema,
    description: 'Structured key-value metadata table.',
    component: noop,
  })
  const Table = defineComponent({
    name: 'Table',
    props: TablePropsSchema,
    description: 'Structured data table with header columns, rows, and optional caption.',
    component: noop,
  })
  const BarChart = defineComponent({
    name: 'BarChart',
    props: BarChartPropsSchema,
    description: 'Horizontal comparison bar chart for numeric series.',
    component: noop,
  })
  const LinkButton = defineComponent({
    name: 'LinkButton',
    props: LinkButtonPropsSchema,
    description: 'External link button (http/https only, opens in a new tab).',
    component: noop,
  })

  const leafRef = z.union([
    Text.ref,
    Badge.ref,
    Divider.ref,
    Metric.ref,
    Alert.ref,
    Progress.ref,
    KeyValue.ref,
    Table.ref,
    BarChart.ref,
    LinkButton.ref,
  ])

  const Card = defineComponent({
    name: 'Card',
    props: z.object({
      title: z.string().optional(),
      subtitle: z.string().optional(),
      children: z.array(leafRef),
    }),
    description: 'Titled container card grouping related metrics, charts, tables, or notes.',
    component: noop,
  })

  const Grid = defineComponent({
    name: 'Grid',
    props: z.object({
      children: z.array(z.union([Card.ref, leafRef])),
      columns: z.number().optional(),
      gap: z.number().optional(),
    }),
    description: 'Responsive multi-column grid (columns 1..4).',
    component: noop,
  })

  const Stack = defineComponent({
    name: 'Stack',
    props: z.object({
      children: z.array(z.union([Grid.ref, Card.ref, leafRef])),
      direction: z.enum(['vertical', 'horizontal']).optional(),
      gap: z.number().optional(),
    }),
    description: 'Root flex stack container laying out children vertically or horizontally.',
    component: noop,
  })

  return createLibrary({
    root: 'Stack',
    components: [
      Stack,
      Grid,
      Card,
      Text,
      Metric,
      Table,
      BarChart,
      Badge,
      Alert,
      Progress,
      KeyValue,
      LinkButton,
      Divider,
    ],
  })
}

let cachedSchemaLibrary: ReturnType<typeof buildSchemaOnlyLibrary> | undefined
let cachedPromptText: string | undefined

export function getOpenUiSchemaLibrary() {
  if (!cachedSchemaLibrary) {
    cachedSchemaLibrary = buildSchemaOnlyLibrary()
  }
  return cachedSchemaLibrary
}

export function buildOpenUiSystemPrompt(): string {
  if (cachedPromptText) return cachedPromptText
  const lib = getOpenUiSchemaLibrary()
  cachedPromptText = lib.prompt({
    inlineMode: true,
    preamble:
      'You can optionally render rich interactive dashboards, KPI cards, comparison tables, bar charts, progress bars, and structured summaries inside DSH Server using OpenUI Lang. For normal text or code replies, answer in standard Markdown. When visual layout genuinely helps the user (e.g., reports, comparisons, status dashboards, metrics, or when the user asks for charts/UI), either emit a fenced ```openui code block or call the `render_openui` tool.',
    additionalRules: [
      'Always wrap inline OpenUI programs inside a fenced ```openui code block (never emit raw openui-lang without a fence unless calling `render_openui`).',
      'Root statement must be `root = Stack([...])`.',
      'Only use components listed in the library above; never emit HTML or JavaScript.',
    ],
    examples: [
      'root = Stack([header, kpis, chart])\nheader = Text("Cluster Overview", "h2")\nkpis = Grid([m1, m2], 2)\nm1 = Metric("Active Sessions", "18", "+4 today", "up")\nm2 = Metric("P95 Latency", "142ms", "-12ms", "down")\nchart = BarChart("Requests by Provider", [{label: "DeepSeek", value: 72}, {label: "Claude", value: 21}, {label: "Gemini", value: 7}], "%")',
    ],
  })
  return cachedPromptText
}

export function validateOpenUiProgram(code: string): {
  valid: boolean
  rootType: string | null
  errors: string[]
} {
  if (!code || typeof code !== 'string' || !code.trim()) {
    return { valid: false, rootType: null, errors: ['OpenUI program must be non-empty'] }
  }
  if (Buffer.byteLength(code, 'utf8') > OPENUI_MAX_CODE_BYTES) {
    return { valid: false, rootType: null, errors: ['OpenUI program exceeds 128 KB limit'] }
  }
  const lib = getOpenUiSchemaLibrary()
  const parser = createParser(lib.toJSONSchema())
  const parsed = parser.parse(code)
  const errors = (parsed.meta?.errors ?? []).map((e) => e.message ?? String(e))
  const rootType = parsed.root?.typeName ?? null
  return {
    valid: Boolean(rootType) && errors.length === 0,
    rootType,
    errors,
  }
}
