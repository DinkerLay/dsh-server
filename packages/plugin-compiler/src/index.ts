import crypto from 'node:crypto'
import * as esbuild from 'esbuild'

/**
 * Browser-side module specifiers pre-provided by DSH 0.4.0's `window.__ModuleLoader__`.
 * Keeping these external ensures compiled plugins share DSH's exact React 19 instance
 * and native UI slot contracts while blocking Node/host imports at compile time.
 */
export const ALLOWED_CLIENT_EXTERNALS = new Set<string>([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-sidebar/client',
  '@deepseek-ai/dsh-client-ui-sidebar-right/client',
  '@deepseek-ai/dsh-client-ui-conversation/client',
  '@deepseek-ai/dsh-client-ui-chat/client',
  '@deepseek-ai/dsh-client-ui-tool/client',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-locale/client',
])

const MAX_USER_SOURCE_BYTES = 256 * 1024
const MAX_USER_BUNDLE_BYTES = 512 * 1024

export class PluginCompileError extends Error {
  readonly code = 'PLUGIN_COMPILE_ERROR'
  constructor(message: string) {
    super(message)
    this.name = 'PluginCompileError'
  }
}

export interface CompileClientPluginInput {
  pluginId: string
  sourceCode: string
  loader?: 'tsx' | 'ts' | 'jsx' | 'js'
  /** Allow bundling npm packages (used only for first-party build-time feature plugins). */
  allowBundledDeps?: boolean
  resolveDir?: string
  minify?: boolean
}

export interface CompiledClientPlugin {
  pluginId: string
  compiledJs: string
  rev: string
  externalDeps: string[]
  injectServices: string[]
  bytes: number
}

function extractDeclaredInjectServices(source: string): string[] {
  const m = /export\s+const\s+inject\s*(?::[^=]+)?=\s*\[([^\]]*)\]/.exec(source)
  if (!m?.[1]) return ['slots']
  const items: string[] = []
  const strRe = /['"]([a-zA-Z0-9_:.-]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = strRe.exec(m[1])) !== null) {
    if (match[1]) items.push(match[1])
  }
  return items.length > 0 ? items : ['slots']
}

/**
 * Compile TypeScript/JSX client plugin source into a native DSH 0.4.0-rc.2
 * `window.__ModuleLoader__.load({ id, factory })` bundle.
 */
export async function compileClientPluginSource(
  input: CompileClientPluginInput,
): Promise<CompiledClientPlugin> {
  const { pluginId, sourceCode } = input
  if (!pluginId || pluginId.length > 120) {
    throw new PluginCompileError('Invalid pluginId')
  }
  if (!sourceCode || typeof sourceCode !== 'string') {
    throw new PluginCompileError('插件源码不能为空')
  }
  if (!input.allowBundledDeps && Buffer.byteLength(sourceCode, 'utf8') > MAX_USER_SOURCE_BYTES) {
    throw new PluginCompileError(`插件源码超过上限 (${Math.round(MAX_USER_SOURCE_BYTES / 1024)} KB)`)
  }

  const detectedExternals = new Set<string>()

  const guardPlugin: esbuild.Plugin = {
    name: 'dsh-server-client-externals-guard',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined
        const spec = args.path
        if (ALLOWED_CLIENT_EXTERNALS.has(spec)) {
          detectedExternals.add(spec)
          return { path: spec, external: true }
        }
        // In first-party feature builds, allow relative imports & bundled npm libraries
        if (input.allowBundledDeps) {
          return undefined
        }
        // For untrusted user-authored client plugins, block all non-whitelisted imports
        return {
          errors: [
            {
              text: `安全限制：不允许导入 "${spec}"。用户前端插件仅支持以下浏览器端白名单模块：${[...ALLOWED_CLIENT_EXTERNALS].join(', ')}`,
            },
          ],
        }
      })
    },
  }

  let result: esbuild.BuildResult
  try {
    result = await esbuild.build({
      stdin: {
        contents: sourceCode,
        loader: input.loader ?? 'tsx',
        resolveDir: input.resolveDir ?? process.cwd(),
        sourcefile: `${pluginId}.tsx`,
      },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: ['es2022'],
      jsx: 'automatic',
      minify: input.minify ?? false,
      plugins: [guardPlugin],
      logLevel: 'silent',
    })
  } catch (err) {
    const e = err as { errors?: Array<{ text: string; location?: { line?: number; column?: number } }> }
    if (Array.isArray(e?.errors) && e.errors.length > 0) {
      const msg = e.errors
        .slice(0, 5)
        .map((x) => (x.location?.line ? `第 ${x.location.line} 行: ${x.text}` : x.text))
        .join('\n')
      throw new PluginCompileError(msg)
    }
    throw new PluginCompileError(err instanceof Error ? err.message : String(err))
  }

  const cjsCode = result.outputFiles?.[0]?.text ?? ''
  if (!cjsCode) {
    throw new PluginCompileError('编译结果为空')
  }

  // Wrap in DSH 0.4.0's exact `window.__ModuleLoader__.load({ id, factory })` envelope.
  // Note: esbuild defines ESM-to-CJS exports via non-writable getters on `exports`, so we
  // clone own properties into a fresh `__out` object before wrapping `apply(ctx, cfg)` to
  // unwrap DSH's `SyncedConfigReference` proxies and catch runtime errors safely.
  const wrapped = `window.__ModuleLoader__.load({id:${JSON.stringify(pluginId)},factory:function(require){var module={exports:{}};var exports=module.exports;\n${cjsCode}\nfunction __unwrapCfg(raw){if(!raw||typeof raw!=="object")return {};var out={};var ks=Object.keys(raw);for(var i=0;i<ks.length;i++){var k=ks[i],v=raw[k];out[k]=(v&&typeof v==="object"&&typeof v.get==="function")?v.get():v;}return out;}\nvar __out={};Object.defineProperty(__out,Symbol.toStringTag,{value:"Module"});var __src=module.exports||{};var __eks=Object.keys(__src);for(var __i=0;__i<__eks.length;__i++){var __ek=__eks[__i];__out[__ek]=__src[__ek];}\nif(typeof __out.apply==="function"){var __origApply=__out.apply;__out.apply=function(ctx,cfg){try{return __origApply.call(this,ctx,__unwrapCfg(cfg));}catch(err){console.error("[dsh-server-plugin]",${JSON.stringify(pluginId)},err);}};}return __out;}});\n`

  const bytes = Buffer.byteLength(wrapped, 'utf8')
  if (!input.allowBundledDeps && bytes > MAX_USER_BUNDLE_BYTES) {
    throw new PluginCompileError(`编译产物体积超限 (${Math.round(bytes / 1024)} KB / ${Math.round(MAX_USER_BUNDLE_BYTES / 1024)} KB)`)
  }

  const rev = crypto.createHash('sha256').update(wrapped).digest('hex').slice(0, 12)
  const injectServices = extractDeclaredInjectServices(sourceCode)

  return {
    pluginId,
    compiledJs: wrapped,
    rev,
    externalDeps: [...detectedExternals],
    injectServices,
    bytes,
  }
}

export interface UserPluginTemplate {
  slug: string
  name: string
  description: string
  targetSlots: string[]
  defaultConfig: Record<string, unknown>
  sourceCode: string
}

export const USER_PLUGIN_TEMPLATES: readonly UserPluginTemplate[] = [
  {
    slug: 'left-sidebar-card',
    name: '左侧边栏自定义卡片',
    description: '在左侧边栏底部挂载专属互动卡片（sidebar.footer.action），仅对当前用户生效',
    targetSlots: ['sidebar.footer.action'],
    defaultConfig: {
      title: '我的专属快捷卡片',
      note: '可自由修改文字、颜色与逻辑，刷新自动持久化',
      accent: '#4f8cff',
    },
    sourceCode: `import React, { useState } from 'react'

export const inject = ['slots']

export function apply(ctx: any, config: { title?: string; note?: string; accent?: string } = {}) {
  const title = config.title || '我的专属快捷卡片'
  const note = config.note || '仅当前用户可见的左侧边栏前端 Cordis 插件'
  const accent = config.accent || '#4f8cff'

  function LeftSidebarCard(props: { expanded?: boolean }) {
    const [count, setCount] = useState(0)
    if (props.expanded === false) {
      return (
        <button
          type="button"
          title={title}
          onClick={() => setCount((c) => c + 1)}
          style={{
            width: 32, height: 32, borderRadius: 8,
            border: \`1px solid \${accent}66\`, background: \`\${accent}22\`,
            color: 'inherit', cursor: 'pointer', fontSize: 12, fontWeight: 700,
          }}
        >
          {count > 0 ? count : '★'}
        </button>
      )
    }
    return (
      <div
        data-dsh-user-card="left-sidebar-card"
        style={{
          width: '100%', padding: '10px 12px', borderRadius: 10,
          border: \`1px solid \${accent}55\`,
          background: \`linear-gradient(135deg, \${accent}24, rgba(15,23,42,0.72))\`,
          color: 'inherit', fontSize: 12, lineHeight: 1.45, marginBottom: 6,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <strong style={{ fontSize: 12.5 }}>{title}</strong>
          <button
            type="button"
            onClick={() => setCount((c) => c + 1)}
            style={{
              padding: '2px 8px', borderRadius: 999,
              border: \`1px solid \${accent}66\`, background: \`\${accent}33\`,
              color: 'inherit', fontSize: 11, cursor: 'pointer',
            }}
          >
            打卡 {count}
          </button>
        </div>
        <div style={{ opacity: 0.78, marginTop: 4 }}>{note}</div>
      </div>
    )
  }

  ctx.effect(() =>
    ctx.slots.inject('sidebar.footer.action', () =>
      ctx.slots.register({ name: 'sidebar.footer.action', id: 'user-left-card' }, LeftSidebarCard),
    ),
  )
}
`,
  },
  {
    slug: 'right-iframe-panel',
    name: '右侧边栏自定义 iframe 面板',
    description: '在右侧边栏新增独立沙箱 iframe 工具页签（sidebar.right.pane.tab），内嵌文档/画板/看板',
    targetSlots: ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'],
    defaultConfig: {
      tabId: 'user-iframe-tool',
      title: '我的右侧工作面板',
      defaultUrl: 'https://example.com',
    },
    sourceCode: `import React, { useState } from 'react'

export const inject = ['slots', 'sidebarRightTabs']

function sanitizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'https://example.com'
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : 'https://' + trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString()
  } catch {}
  return 'https://example.com'
}

export function apply(ctx: any, config: { tabId?: string; title?: string; defaultUrl?: string } = {}) {
  const tabId = config.tabId || 'user-iframe-tool'
  const title = config.title || '我的右侧工作面板'
  const initialUrl = sanitizeUrl(config.defaultUrl || 'https://example.com')

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabId,
      title,
      guide: { title, description: '用户自定义的右侧边栏沙箱 iframe 工具页签' },
    }),
  )

  function CustomIframeBody() {
    const [inputUrl, setInputUrl] = useState(initialUrl)
    const [activeUrl, setActiveUrl] = useState(initialUrl)
    return (
      <div data-dsh-user-iframe-panel={tabId} style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%' }}>
        <form
          onSubmit={(e) => { e.preventDefault(); setActiveUrl(sanitizeUrl(inputUrl)) }}
          style={{ display: 'flex', gap: 6, padding: 8, borderBottom: '1px solid rgba(148,163,184,0.2)' }}
        >
          <input
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            placeholder="输入 https:// 网址"
            style={{ flex: 1, padding: '5px 8px', borderRadius: 6, border: '1px solid rgba(148,163,184,0.3)', background: 'rgba(15,23,42,0.5)', color: 'inherit', fontSize: 12 }}
          />
          <button type="submit" style={{ padding: '5px 10px', borderRadius: 6, border: 'none', background: '#4f8cff', color: '#fff', fontSize: 12, cursor: 'pointer' }}>
            打开
          </button>
        </form>
        <iframe
          src={activeUrl}
          title={title}
          sandbox="allow-scripts allow-forms allow-popups allow-downloads"
          referrerPolicy="no-referrer"
          style={{ flex: 1, width: '100%', border: 'none', background: '#fff' }}
        />
      </div>
    )
  }

  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab', key: tabId }, CustomIframeBody),
    ),
  )
  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab.title', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: tabId }, () => <span>{title}</span>),
    ),
  )
}
`,
  },
  {
    slug: 'custom-hero-banner',
    name: '对话首页个性化欢迎横幅',
    description: '包裹新会话首页 Hero 区域（conversation.hero.frame），展示个人公告或快捷提示',
    targetSlots: ['conversation.hero.frame'],
    defaultConfig: {
      badge: '个人工作台',
      greeting: '欢迎回到你的专属 DSH 空间',
      accent: '#22c55e',
    },
    sourceCode: `import React from 'react'

export const inject = ['slots']

export function apply(ctx: any, config: { badge?: string; greeting?: string; accent?: string } = {}) {
  const badge = config.badge || '个人工作台'
  const greeting = config.greeting || '欢迎回到你的专属 DSH 空间'
  const accent = config.accent || '#22c55e'

  function CustomHeroWrapper(props: { children?: React.ReactNode }) {
    return (
      <div style={{ width: '100%' }}>
        <div
          data-dsh-user-hero-banner="true"
          style={{
            maxWidth: 680, margin: '0 auto 14px', padding: '10px 14px', borderRadius: 12,
            border: \`1px solid \${accent}44\`,
            background: \`linear-gradient(90deg, \${accent}22, transparent)\`,
            display: 'flex', alignItems: 'center', gap: 10, fontSize: 13,
          }}
        >
          <span style={{ padding: '2px 8px', borderRadius: 999, background: \`\${accent}33\`, fontSize: 11, fontWeight: 600 }}>
            {badge}
          </span>
          <span>{greeting}</span>
        </div>
        {props.children}
      </div>
    )
  }

  ctx.effect(() =>
    ctx.slots.inject('conversation.hero.frame', () =>
      ctx.slots.register({ name: 'conversation.hero.frame', id: 'user-custom-hero-banner' }, CustomHeroWrapper),
    ),
  )
}
`,
  },
]
