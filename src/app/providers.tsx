'use client'

import { useEffect } from 'react'

export function PHProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY
    const isProduction = process.env.NODE_ENV === 'production'

    // 仅在生产环境且配置了 Key 时按需加载 PostHog，避免在未配置或开发环境引入整包
    if (!posthogKey || !isProduction || typeof window === 'undefined') {
      return
    }

    let cancelled = false
    import('posthog-js')
      .then(({ default: posthog }) => {
        if (cancelled) return
        posthog.init(posthogKey, {
          api_host: '/ingest',
          ui_host: 'https://us.i.posthog.com',
          defaults: '2025-11-30',
          capture_pageview: true,
          capture_pageleave: true,
        })
      })
      .catch((error) => {
        console.warn('Failed to initialize PostHog:', error)
      })

    return () => {
      cancelled = true
    }
  }, [])

  return <>{children}</>
}
