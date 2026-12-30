import type { Context } from '@deepseek-ai/cordis'
import {
  buildOpenUiSystemPrompt,
  OPENUI_MAX_CODE_BYTES,
  validateOpenUiProgram,
} from './schema.js'

export const name = 'dsh-server-feature-openui'

interface RenderOpenUiArgs {
  title?: string
  code: string
}

/**
 * Host-side Cordis feature plugin for OpenUI Generative UI.
 *
 * Mounts onto DSH 0.4.0 cleanly via official Host seams:
 * - `ctx.tools.register(...)` -> registers `render_openui` (`host: 'independent'`)
 * - `ctx.systemPrompt.section(...)` -> injects OpenUI Lang inline & tool guidance
 *
 * The companion client plugin (`@dsh-server/feature-openui`, built to `dist/client.js`)
 * is selectively injected per user by `dsh-server`'s Per-User Boot Composer whenever
 * `profile.features.openui !== false`.
 */
export function apply(ctx: Context): void {
  ctx.inject(['tools'], (toolCtx) => {
    const toolsSvc = (toolCtx as unknown as { tools?: { register?: (def: unknown) => () => void } }).tools
    if (!toolsSvc?.register) return
    const dispose = toolsSvc.register({
      name: 'render_openui',
      description:
        'Render a rich interactive OpenUI Lang widget (cards, KPI metrics, tables, bar charts, progress bars, alerts) directly in the user chat interface.',
      host: 'independent',
      isConcurrencySafe: () => true,
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Optional concise widget title shown in the OpenUI card header.',
          },
          code: {
            type: 'string',
            description:
              'Valid OpenUI Lang program starting with `root = Stack([...])` using only the allowed component library.',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            code: { type: 'string' },
            rendered: { type: 'boolean' },
            warnings: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          required: ['code', 'rendered'],
          additionalProperties: false,
        },
        render(_args: unknown, value: { title?: string; rendered?: boolean; warnings?: string[] }) {
          const title = value?.title ? ` "${value.title}"` : ''
          const warnNote =
            Array.isArray(value?.warnings) && value.warnings.length > 0
              ? ` (warnings: ${value.warnings.slice(0, 3).join('; ')})`
              : ''
          return [
            {
              type: 'text',
              text: `Rendered OpenUI widget${title} in the user interface.${warnNote}`,
            },
          ]
        },
      },
      async execute(rawArgs: unknown) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Partial<RenderOpenUiArgs>
        const code = typeof args.code === 'string' ? args.code.trim() : ''
        if (!code) {
          throw new Error('render_openui requires a non-empty `code` string')
        }
        if (Buffer.byteLength(code, 'utf8') > OPENUI_MAX_CODE_BYTES) {
          throw new Error(`OpenUI code exceeds ${Math.round(OPENUI_MAX_CODE_BYTES / 1024)} KB limit`)
        }
        const title = typeof args.title === 'string' ? args.title.trim().slice(0, 120) : ''
        const check = validateOpenUiProgram(code)
        return {
          title,
          code,
          rendered: true,
          warnings: check.errors.slice(0, 5),
        }
      },
    })
    toolCtx.effect(() => dispose)
  })

  ctx.inject(['systemPrompt'], (promptCtx) => {
    const sp = (
      promptCtx as unknown as {
        systemPrompt?: {
          section?: (sec: {
            name: string
            order: number
            text: string
            interpolate?: boolean
          }) => () => void
        }
      }
    ).systemPrompt
    if (!sp?.section) return
    const dispose = sp.section({
      name: 'dsh-server:openui',
      order: 5200,
      interpolate: false,
      text: buildOpenUiSystemPrompt(),
    })
    promptCtx.effect(() => dispose)
  })
}

export default { name, apply }
export {
  buildOpenUiSystemPrompt,
  getOpenUiSchemaLibrary,
  OPENUI_COMPONENT_NAMES,
  OPENUI_MAX_CODE_BYTES,
  sanitizeOpenUiUrl,
  validateOpenUiProgram,
} from './schema.js'
