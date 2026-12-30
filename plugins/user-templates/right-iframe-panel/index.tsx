import React, { useState } from 'react'

export const inject = ['slots', 'sidebarRightTabs']

interface IframePanelConfig {
  tabId?: string
  title?: string
  defaultUrl?: string
}

function sanitizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'https://example.com'
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString()
  } catch {
    // fallback
  }
  return 'https://example.com'
}

export function apply(ctx: any, config: IframePanelConfig = {}) {
  const tabId = config.tabId || 'user-iframe-tool'
  const title = config.title || '我的右侧工作面板'
  const initialUrl = sanitizeUrl(config.defaultUrl || 'https://example.com')

  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: tabId,
      title,
      guide: {
        title,
        description: '用户自定义的右侧边栏沙箱 iframe 工具页签',
      },
    }),
  )

  function CustomIframeBody() {
    const [inputUrl, setInputUrl] = useState(initialUrl)
    const [activeUrl, setActiveUrl] = useState(initialUrl)

    return (
      <div
        data-dsh-user-iframe-panel={tabId}
        style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%' }}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setActiveUrl(sanitizeUrl(inputUrl))
          }}
          style={{
            display: 'flex',
            gap: 6,
            padding: 8,
            borderBottom: '1px solid rgba(148,163,184,0.2)',
          }}
        >
          <input
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            placeholder="输入 https:// 网址"
            style={{
              flex: 1,
              padding: '5px 8px',
              borderRadius: 6,
              border: '1px solid rgba(148,163,184,0.3)',
              background: 'rgba(15,23,42,0.5)',
              color: 'inherit',
              fontSize: 12,
            }}
          />
          <button
            type="submit"
            style={{
              padding: '5px 10px',
              borderRadius: 6,
              border: 'none',
              background: '#4f8cff',
              color: '#fff',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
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

  function CustomIframeTitle() {
    return <span>{title}</span>
  }

  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab', key: tabId }, CustomIframeBody),
    ),
  )
  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab.title', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: tabId }, CustomIframeTitle),
    ),
  )
}
