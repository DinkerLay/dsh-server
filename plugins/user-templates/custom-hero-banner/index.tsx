import React from 'react'

export const inject = ['slots']

interface HeroBannerConfig {
  badge?: string
  greeting?: string
  accent?: string
}

export function apply(ctx: any, config: HeroBannerConfig = {}) {
  const badge = config.badge || '个人定制工作台'
  const greeting = config.greeting || '欢迎回到你的专属 DSH 空间'
  const accent = config.accent || '#4f8cff'

  function CustomHeroWrapper(props: { children?: React.ReactNode }) {
    return (
      <div style={{ width: '100%' }}>
        <div
          data-dsh-user-hero-banner="true"
          style={{
            maxWidth: 680,
            margin: '0 auto 14px',
            padding: '10px 14px',
            borderRadius: 12,
            border: `1px solid ${accent}44`,
            background: `linear-gradient(90deg, ${accent}22, transparent)`,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            fontSize: 13,
          }}
        >
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              background: `${accent}33`,
              fontSize: 11,
              fontWeight: 600,
            }}
          >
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
