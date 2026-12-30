import React, { useState } from 'react'

export const inject = ['slots']

interface CardConfig {
  title?: string
  note?: string
  accent?: string
}

export function apply(ctx: any, config: CardConfig = {}) {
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
            width: 32,
            height: 32,
            borderRadius: 8,
            border: `1px solid ${accent}55`,
            background: `${accent}22`,
            color: '#e6edf7',
            cursor: 'pointer',
            fontSize: 12,
            fontWeight: 700,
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
          width: '100%',
          padding: '10px 12px',
          borderRadius: 10,
          border: `1px solid ${accent}55`,
          background: `linear-gradient(135deg, ${accent}24, rgba(15,23,42,0.72))`,
          color: 'inherit',
          fontSize: 12,
          lineHeight: 1.45,
          marginBottom: 6,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <strong style={{ fontSize: 12.5 }}>{title}</strong>
          <button
            type="button"
            onClick={() => setCount((c) => c + 1)}
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              border: `1px solid ${accent}66`,
              background: `${accent}33`,
              color: 'inherit',
              fontSize: 11,
              cursor: 'pointer',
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
