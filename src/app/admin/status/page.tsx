'use client'

import { StatusSprite } from "@/components/ui/admin-ui-sprites";
import { useState, useEffect, useCallback, useRef } from 'react'
import { useLocale } from '@/hooks/useLocale'
import { cn } from '@/lib/utils'
import { useAdminApi } from '@/lib/admin-api-client'
import pageStyles from '../admin-pages.module.css'

interface StorageProviderSummary {
  id: string
  name: string
  description: string
  isAvailable: boolean
}

interface SystemStatus {
  status: 'healthy' | 'degraded' | 'down'
  timestamp: string
  uptime: number
  version: string
  environment: string
  services: {
    database: {
      healthy: boolean
      responseTime?: number
      error?: string
      details?: any
    }
    cloudinary: {
      healthy: boolean
      responseTime?: number
      error?: string
      details?: any
    }
    api: {
      enabled: boolean
      configured: boolean
      parametersCount?: number
      error?: string
      details?: any
    }
  }
  stats: {
    totalImages: number
    totalGroups: number
    memoryUsage: NodeJS.MemoryUsage
    cpuUsage?: {
      user: number
      system: number
    }
    logStats?: {
      totalLogs: number
      recentErrors: number
    }
  }
  performance: {
    responseTime: string
    memoryUsage: {
      used: number
      total: number
      heap: number
      external: number
    }
    cpuUsage?: {
      user: number
      system: number
    }
  }
  health: {
    score: number
    issues: string[]
  }
}

export default function SystemStatusPage() {
  const { t, locale } = useLocale();
  const tRef = useRef(t);
  tRef.current = t;
  const { adminFetch } = useAdminApi();
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [providers, setProviders] = useState<StorageProviderSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [autoRefresh] = useState(true)
  const inFlightRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)

  const loadStatus = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setRefreshing(true)

    try {
      setError(null)
      const [statusResponse, providersResponse] = await Promise.all([
        adminFetch('/api/status?mode=full', { signal: controller.signal }),
        adminFetch('/api/admin/storage/providers', { signal: controller.signal }).catch(() => null),
      ])
      if (controller.signal.aborted) return

      if (providersResponse && providersResponse.ok) {
        const providersData = await providersResponse.json().catch(() => null)
        if (Array.isArray(providersData?.data?.providers)) {
          setProviders(providersData.data.providers)
        }
      }

      if (statusResponse.ok) {
        const data = await statusResponse.json()
        if (data.success) {
          setStatus(data.data)
        } else {
          setError(tRef.current.adminStatus.loadFailedFormat)
        }
      } else {
        setError(`${tRef.current.adminStatus.loadFailedHttp} ${statusResponse.status}`)
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return
      console.error('加载系统状态失败:', err)
      setError(tRef.current.adminStatus.loadFailedNetwork)
    } finally {
      inFlightRef.current = false
      if (!controller.signal.aborted) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [adminFetch])

  useEffect(() => {
    void loadStatus()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadStatus])

  useEffect(() => {
    if (!autoRefresh) return
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return
      }
      void loadStatus()
    }, 30000) // 30秒刷新一次，隐藏标签页时暂停
    return () => clearInterval(interval)
  }, [autoRefresh, loadStatus])

  const formatUptime = (seconds: number) => {
    const days = Math.floor(seconds / 86400)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    
    if (days > 0) return `${days} ${t.adminStatus.days} ${hours} ${t.adminStatus.hours}`
    if (hours > 0) return `${hours} ${t.adminStatus.hours} ${minutes} ${t.adminStatus.minutes}`
    return `${minutes} ${t.adminStatus.minutes}`
  }

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'healthy': return 'text-green-500'
      case 'degraded': return 'text-yellow-500'
      case 'down': return 'text-red-500'
      default: return 'text-muted-foreground'
    }
  }

  const getStatusText = (status: string) => {
    switch (status) {
      case 'healthy': return t.adminStatus.healthy
      case 'degraded': return t.adminStatus.degraded
      case 'down': return t.adminStatus.down
      default: return t.adminStatus.unknown
    }
  }

  const getHealthScoreColor = (score: number) => {
    if (score >= 90) return 'text-green-500'
    if (score >= 70) return 'text-yellow-500'
    return 'text-red-500'
  }

  if (loading) {
    return (
      <div className={`${pageStyles.page} admin-status-page`}>
        <div className={cn(pageStyles.panel, "animate-pulse")}>
          <div className="relative z-[1] h-10 w-1/3 rounded-2xl bg-primary/20 mb-4" />
          <div className="relative z-[1] h-4 w-3/4 rounded-xl bg-primary/10 mb-2" />
          <div className="relative z-[1] h-4 w-1/2 rounded-xl bg-primary/10" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`${pageStyles.page} admin-status-page`}>
        <header className={pageStyles.hero}>
          <div>
            <h1 className={pageStyles.heroTitle}>
              <span>{t.adminNav.status}</span>
              <StatusSprite kind="calendar" className="admin-status-artwork" />
            </h1>
          </div>
        </header>
        <div className={cn(pageStyles.panel, "border-rose-300")}>
          <div className="relative z-[1] flex items-center gap-2 mb-3 text-rose-600">
            <span className="admin-status-alert" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadStatus}
            className={cn(pageStyles.btn, pageStyles.btnPink)}
          >
            {t.adminStatus.retry}
          </button>
        </div>
      </div>
    );
  }

  if (!status) return null

  const rawUsed = status.performance.memoryUsage?.used || 0
  const rawTotal = status.performance.memoryUsage?.total || 0
  const memoryUsed = rawUsed > 1024 * 1024 ? Math.round(rawUsed / 1024 / 1024) : Math.round(rawUsed)
  const memoryTotal = Math.max(1, rawTotal > 1024 * 1024 ? Math.round(rawTotal / 1024 / 1024) : Math.round(rawTotal))
  const memoryPercent = Math.min(100, Math.round((memoryUsed / memoryTotal) * 100))
  const checkedAt = new Date(status.timestamp).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const tgstateProvider = providers.find((p) => p.id === 'tgstate')
  const telegramProvider = providers.find((p) => p.id === 'telegram')

  return (
    <div className={`${pageStyles.page} admin-status-page`}>
      <header className={pageStyles.hero}>
        <h1 className={pageStyles.heroTitle}>
          <span>{t.adminStatus.systemStatus}</span>
          <StatusSprite kind="shield" className="admin-status-artwork" />
        </h1>
        <button type="button" onClick={loadStatus} disabled={refreshing} className={cn(pageStyles.btn, pageStyles.btnLavender)}>
          <span className={cn("admin-status-refresh", refreshing && "is-spinning")} aria-hidden="true" />
          {t.common.refresh}
        </button>
      </header>

        <section className={pageStyles.statusServiceGrid} aria-label={t.adminStatus.serviceStatus}>
        {[
          { label: t.adminStatus.apiService, healthy: status.services.api.enabled, artwork: "shield" as const },
          { label: t.adminUi.storageService, healthy: status.services.cloudinary.healthy, artwork: "clock" as const },
          { label: t.adminStatus.database, healthy: status.services.database.healthy, artwork: "server" as const },
        ].map(({ label, healthy, artwork }) => (
          <article key={label} className={cn(pageStyles.statusServiceCard, healthy ? pageStyles.statusHealthy : pageStyles.statusWarning)}>
            <StatusSprite kind={artwork} className={pageStyles.statusServiceArtwork} />
            <div>
              <h2>{label}</h2>
              <p>{t.adminUi.checkedAt.replace('{time}', checkedAt)}</p>
            </div>
            <StatusSprite kind={healthy ? "shield" : "clock"} className="admin-status-artwork" />
          </article>
        ))}
      </section>

      <section className={pageStyles.statusDetailsGrid}>
        <article className={pageStyles.statusDetailPanel}>
          <h2>{t.adminUi.systemInfo}</h2>
          <div className={pageStyles.statusMetricGrid}>
            <div className={pageStyles.statusMetric}><StatusSprite kind="calendar" className="admin-status-artwork" /><span>{t.adminStatus.version}</span><strong>v{status.version}</strong></div>
            <div className={pageStyles.statusMetric}><StatusSprite kind="clock" className="admin-status-artwork" /><span>{t.adminStatus.uptime}</span><strong>{formatUptime(status.uptime)}</strong></div>
            <div className={pageStyles.statusMetric}><StatusSprite kind="server" className="admin-status-artwork" /><span>{t.adminStatus.memoryUsage}</span><strong>{memoryUsed} MB</strong><progress max="100" value={memoryPercent} /></div>
            <div className={pageStyles.statusMetric}><StatusSprite kind="shield" className="admin-status-artwork" /><span>Node.js</span><strong>{status.environment || t.adminUi.running}</strong></div>
          </div>
        </article>

        <article className={pageStyles.statusDetailPanel}>
          <h2>{t.adminUi.storageProviders}</h2>
          <div className={pageStyles.statusProviderList}>
            <div><StatusSprite kind="shield" className="admin-status-artwork" /><span><strong>Cloudinary</strong><small>{status.services.cloudinary.responseTime ?? 0}ms {t.adminStatus.responseTime}</small></span><b className={status.services.cloudinary.healthy ? pageStyles.providerHealthy : pageStyles.providerDisabled}>{status.services.cloudinary.healthy ? t.adminStatus.healthy : t.adminStatus.disabled}</b></div>
            <div>
              <StatusSprite kind="server" className="admin-status-artwork" />
              <span>
                <strong>TgState</strong>
                <small>
                  {tgstateProvider
                    ? (tgstateProvider.isAvailable ? t.adminStatus.enabled : t.adminStatus.notConfigured)
                    : t.adminStatus.unknown}
                </small>
              </span>
              <b className={tgstateProvider?.isAvailable ? pageStyles.providerHealthy : pageStyles.providerDisabled}>
                {tgstateProvider?.isAvailable ? t.adminStatus.healthy : t.adminStatus.disabled}
              </b>
            </div>
            {telegramProvider ? (
              <div>
                <StatusSprite kind="shield" className="admin-status-artwork" />
                <span>
                  <strong>Telegram</strong>
                  <small>{telegramProvider.isAvailable ? t.adminStatus.enabled : t.adminStatus.notConfigured}</small>
                </span>
                <b className={telegramProvider.isAvailable ? pageStyles.providerHealthy : pageStyles.providerDisabled}>
                  {telegramProvider.isAvailable ? t.adminStatus.healthy : t.adminStatus.disabled}
                </b>
              </div>
            ) : null}
            <div><StatusSprite kind="calendar" className="admin-status-artwork" /><span><strong>{t.adminStatus.apiService}</strong><small>{status.services.api.parametersCount ?? 0} {t.adminUi.configuredParameters}</small></span><b className={status.services.api.enabled ? pageStyles.providerHealthy : pageStyles.providerDisabled}>{status.services.api.enabled ? t.adminStatus.healthy : t.adminStatus.disabled}</b></div>
          </div>
        </article>
      </section>

      {status.health.issues.length > 0 ? (
        <section className={pageStyles.statusIssues} aria-label={t.adminStatus.healthIssues}>
          <h2>{t.adminStatus.healthIssues}</h2>
          {status.health.issues.map((issue) => <p key={issue}>{issue}</p>)}
        </section>
      ) : null}
    </div>
  );
}
