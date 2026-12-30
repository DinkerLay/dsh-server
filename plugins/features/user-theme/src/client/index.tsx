import React from 'react'

export const inject = ['slots']

export interface UserThemePluginConfig {
  accentColor?: string
  backgroundImage?: string
  backgroundOpacity?: number
  blurPx?: number
  brandName?: string
  customCssVars?: Record<string, string>
}

function applyThemeToDocument(cfg: UserThemePluginConfig): () => void {
  const styleId = 'dsh-server-user-theme-style'
  const bgId = 'dsh-server-user-theme-bg'

  let styleEl = document.getElementById(styleId) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = styleId
    document.head.appendChild(styleEl)
  }

  const lines: string[] = []
  const rootVars: string[] = []

  if (cfg.accentColor && /^#[0-9a-fA-F]{3,8}$|^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(cfg.accentColor)) {
    rootVars.push(`--dsh-user-accent: ${cfg.accentColor};`)
    rootVars.push(`--dsw-alias-state-business-primary: ${cfg.accentColor};`)
  }
  if (cfg.customCssVars && typeof cfg.customCssVars === 'object') {
    for (const [k, v] of Object.entries(cfg.customCssVars)) {
      if (/^--[a-zA-Z0-9_-]{1,64}$/.test(k) && typeof v === 'string' && !/[;{}<>]|url\s*\(/i.test(v)) {
        rootVars.push(`${k}: ${v};`)
      }
    }
  }
  if (rootVars.length > 0) {
    lines.push(`:root { ${rootVars.join(' ')} }`)
  }

  let bgEl = document.getElementById(bgId)
  if (cfg.backgroundImage) {
    if (!bgEl) {
      bgEl = document.createElement('div')
      bgEl.id = bgId
      document.body.prepend(bgEl)
    }
    const isGradient = /^(linear-gradient|radial-gradient|conic-gradient)\(/i.test(cfg.backgroundImage)
    const bgValue = isGradient ? cfg.backgroundImage : `url("${cfg.backgroundImage.replace(/"/g, '%22')}")`
    const opacity = typeof cfg.backgroundOpacity === 'number' ? Math.min(0.95, Math.max(0.05, cfg.backgroundOpacity)) : 0.22
    const blur = typeof cfg.blurPx === 'number' ? Math.min(32, Math.max(0, Math.round(cfg.blurPx))) : 0
    lines.push(
      `#${bgId} { position: fixed; inset: 0; z-index: 0; pointer-events: none; background-image: ${bgValue}; background-size: cover; background-position: center; opacity: ${opacity}; ${blur > 0 ? `filter: blur(${blur}px); transform: scale(1.04);` : ''} }`,
      `#root, [data-dsh-shell] { position: relative; z-index: 1; }`,
    )
  } else if (bgEl) {
    bgEl.remove()
  }

  styleEl.textContent = lines.join('\n')
  document.documentElement.dataset.dshUserTheme = 'active'

  return () => {
    document.getElementById(styleId)?.remove()
    document.getElementById(bgId)?.remove()
    delete document.documentElement.dataset.dshUserTheme
  }
}

export function apply(ctx: any, config: UserThemePluginConfig = {}) {
  let activeCleanup = applyThemeToDocument(config)

  const onUpdate = (ev: Event) => {
    const detail = (ev as CustomEvent<UserThemePluginConfig>).detail
    if (detail && typeof detail === 'object') {
      activeCleanup()
      activeCleanup = applyThemeToDocument(detail)
    }
  }
  window.addEventListener('dsh-server:theme-updated', onUpdate)
  ctx.effect(() => () => {
    window.removeEventListener('dsh-server:theme-updated', onUpdate)
    activeCleanup()
  })

  if (config.brandName && config.brandName.trim()) {
    const label = config.brandName.trim()
    function CustomBrandName() {
      return (
        <span
          data-dsh-user-brand={label}
          style={{ fontWeight: 700, letterSpacing: '-0.01em', whiteSpace: 'nowrap' }}
        >
          {label}
        </span>
      )
    }
    ctx.effect(() =>
      ctx.slots.inject('sidebar.brand.name', () =>
        ctx.slots.register({ name: 'sidebar.brand.name', priority: -10 }, CustomBrandName),
      ),
    )
  }
}
