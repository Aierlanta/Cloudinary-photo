'use client'

import { ConfigSprite } from "@/components/ui/admin-ui-sprites";
import { useState, useEffect, useCallback, useRef } from 'react'
import ParameterModal from '@/components/admin/ParameterModal'
import { useLocale } from '@/hooks/useLocale'
import { cn } from '@/lib/utils'
import { useTheme } from '@/hooks/useTheme'
import { useToast } from '@/hooks/useToast'
import { ToastContainer } from '@/components/ui/Toast'
import {
  createDefaultResponseParamsConfig,
  normalizeResponseParamsConfig
} from '@/lib/response-params'
import {
  createDefaultSelectionParamsConfig,
  normalizeSelectionParamsConfig
} from '@/lib/selection-params'
import { getNodeDisplayName, useAdminApi, type BackendNode } from '@/lib/admin-api-client'
import { UNKNOWN_OWNER_NODE_ID } from '@/lib/node-provider-availability'
import pageStyles from '../admin-pages.module.css'

interface APIParameter {
  name: string
  type: 'group' | 'custom' | 'provider'
  allowedValues: string[]
  mappedGroups: string[]
  mappedProviders?: string[]
  isEnabled: boolean
}

interface APIConfig {
  id: string
  isEnabled: boolean
  defaultScope: 'all' | 'groups'
  defaultGroups: string[]
  allowedParameters: APIParameter[]
  responseParams: {
    format: {
      enabled: boolean
      allowedValues: Array<'jpeg' | 'webp'>
    }
    quality: {
      enabled: boolean
    }
    defaultWebpDelivery: {
      random: boolean
      response: boolean
    }
  }
  selectionParams: {
    timeWeighting: {
      enabled: boolean
    }
  }
  nodeProviderAvailability: Record<string, {
    cloudinary: boolean
    tgstate: boolean
    telegram: boolean
    custom: boolean
  }>
  cloudinaryUsageThreshold: {
    enabled: boolean
    nodes: Record<string, number>
  }
  enableDirectResponse: boolean
  apiKeyEnabled: boolean
  apiKey?: string
  updatedAt: string
}

type SwarmProviderKey = 'cloudinary' | 'tgstate' | 'telegram' | 'custom'

const SWARM_PROVIDER_KEYS: SwarmProviderKey[] = ['cloudinary', 'tgstate', 'telegram', 'custom']

function createDefaultProviderFlags(): Record<SwarmProviderKey, boolean> {
  return {
    cloudinary: true,
    tgstate: true,
    telegram: true,
    custom: true
  }
}

interface Group {
  id: string
  name: string
  description: string
  createdAt: string
  imageCount: number
}

interface NodeCloudinaryUsageInfo {
  status: 'loading' | 'ready' | 'error'
  usedPercent?: number
}

interface CloudinaryUsageApiResponse {
  success?: boolean
  data?: {
    cloudinary?: {
      configured?: boolean
      status?: 'enabled' | 'disabled'
      credits?: { usage: number; limit: number; used_percent: number }
      error?: string
    }
  }
}

function generateSecureApiKey(byteLength = 24): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteLength)
    crypto.getRandomValues(bytes)
    let result = ''
    for (let i = 0; i < bytes.length; i += 1) {
      result += alphabet[bytes[i] % alphabet.length]
    }
    return result
  }
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
}

export default function ConfigPage() {
  const { t } = useLocale();
  const tRef = useRef(t);
  tRef.current = t;
  const isLight = useTheme();
  const { adminFetch, fetchAllNodes, selectedNode, nodes } = useAdminApi();
  const [config, setConfig] = useState<APIConfig | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [cloudinaryUsageByNode, setCloudinaryUsageByNode] = useState<Record<string, NodeCloudinaryUsageInfo>>({})
  const [groups, setGroups] = useState<Group[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [editingParameter, setEditingParameter] = useState<APIParameter | null>(null)
  const [showAddParameter, setShowAddParameter] = useState(false)
  const testAbortRef = useRef<AbortController | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [newParameter, setNewParameter] = useState<Partial<APIParameter>>({
    name: '',
    type: 'group',
    allowedValues: [],
    mappedGroups: [],
    mappedProviders: [],
    isEnabled: true
  })
  const [testUrl, setTestUrl] = useState('')
  const [testResult, setTestResult] = useState<any>(null)
  const [testing, setTesting] = useState(false)
const {
  toasts,
  success: showSuccess,
  error: showError,
  warning: showWarning,
  removeToast
} = useToast()

  const getDefaultConfig = (): APIConfig => ({
    id: 'default',
    isEnabled: true,
    defaultScope: 'all',
    defaultGroups: [],
    allowedParameters: [],
    responseParams: createDefaultResponseParamsConfig(),
    selectionParams: createDefaultSelectionParamsConfig(),
    nodeProviderAvailability: {},
    cloudinaryUsageThreshold: { enabled: false, nodes: {} },
    enableDirectResponse: false,
    apiKeyEnabled: false,
    apiKey: '',
    updatedAt: new Date().toISOString()
  })

  const loadConfig = useCallback(async () => {
    setLoadError(null)
    try {
      const response = await adminFetch('/api/admin/config')
      if (response.ok) {
        const data = await response.json()
        const loadedConfig = data.data?.config || getDefaultConfig()
        // 确保字段存在
        if (loadedConfig.enableDirectResponse === undefined) {
          loadedConfig.enableDirectResponse = false
        }
        if (loadedConfig.apiKeyEnabled === undefined) {
          loadedConfig.apiKeyEnabled = false
        }
        if (loadedConfig.apiKey === undefined) {
          loadedConfig.apiKey = ''
        }
        loadedConfig.responseParams = normalizeResponseParamsConfig(loadedConfig.responseParams)
        loadedConfig.selectionParams = normalizeSelectionParamsConfig(loadedConfig.selectionParams)
        if (!loadedConfig.nodeProviderAvailability || typeof loadedConfig.nodeProviderAvailability !== 'object') {
          loadedConfig.nodeProviderAvailability = {}
        }
        if (!loadedConfig.cloudinaryUsageThreshold || typeof loadedConfig.cloudinaryUsageThreshold !== 'object') {
          loadedConfig.cloudinaryUsageThreshold = { enabled: false, nodes: {} }
        }
        if (!loadedConfig.cloudinaryUsageThreshold.nodes || typeof loadedConfig.cloudinaryUsageThreshold.nodes !== 'object') {
          loadedConfig.cloudinaryUsageThreshold.nodes = {}
        }
        setConfig(loadedConfig)
      } else {
        const errData = await response.json().catch(() => null)
        setConfig(null)
        setLoadError(errData?.error?.message || `${tRef.current.adminConfig.loadFailed} (HTTP ${response.status})`)
      }
    } catch (error) {
      console.error('加载配置失败:', error)
      setConfig(null)
      setLoadError(error instanceof Error ? error.message : tRef.current.adminConfig.loadFailed)
    } finally {
      setLoading(false)
    }
  }, [adminFetch])

  const loadGroups = useCallback(async () => {
    try {
      const response = await adminFetch('/api/admin/groups')
      if (response.ok) {
        const data = await response.json()
        setGroups(data.data?.groups || [])
      }
    } catch (error) {
      console.error('加载分组失败:', error)
    }
  }, [adminFetch])

  const loadCloudinaryUsage = useCallback(async () => {
    if (nodes.length === 0) {
      setCloudinaryUsageByNode({})
      return
    }

    setCloudinaryUsageByNode((previous) => {
      const next: Record<string, NodeCloudinaryUsageInfo> = {}
      for (const node of nodes) {
        next[node.id] = previous[node.id]?.status === 'ready'
          ? previous[node.id]
          : { status: 'loading' }
      }
      return next
    })

    const results = await fetchAllNodes<CloudinaryUsageApiResponse>('/api/status?mode=cloudinary')
    const nextUsage: Record<string, NodeCloudinaryUsageInfo> = {}
    for (const result of results) {
      const credits = result.data?.data?.cloudinary?.credits
      if (!result.ok || !result.data?.success || typeof credits?.used_percent !== 'number') {
        nextUsage[result.node.id] = { status: 'error' }
        continue
      }
      nextUsage[result.node.id] = { status: 'ready', usedPercent: credits.used_percent }
    }
    setCloudinaryUsageByNode(nextUsage)
  }, [fetchAllNodes, nodes])

  // 加载配置和分组
  useEffect(() => {
    loadConfig()
    loadGroups()
  }, [loadConfig, loadGroups])

  // 加载各节点 Cloudinary 用量
  useEffect(() => {
    loadCloudinaryUsage().catch(() => {})
  }, [loadCloudinaryUsage])

  const saveConfig = async () => {
    if (!config) {
      showError(t.adminConfig.saveFailed)
      return
    }

    // 验证配置数据
    if (!config.defaultScope || !['all', 'groups'].includes(config.defaultScope)) {
      showWarning(t.adminConfig.invalidDefaultScope)
      return
    }

    // 验证参数配置
    for (const param of config.allowedParameters) {
      if (!param.name || param.name.trim() === '') {
        showWarning(t.adminConfig.invalidParameterName)
        return
      }
      if (!param.type || !['group', 'custom', 'provider'].includes(param.type)) {
        showWarning(t.adminConfig.invalidParameterType)
        return
      }
      if (!param.allowedValues || param.allowedValues.length === 0) {
        showWarning(t.adminConfig.invalidAllowedValues)
        return
      }
      if (!param.mappedGroups || !Array.isArray(param.mappedGroups)) {
        showWarning(t.adminConfig.invalidMappedGroups)
        return
      }
      if (param.type === 'provider') {
        if (!param.mappedProviders || !Array.isArray(param.mappedProviders) || param.mappedProviders.length === 0) {
          showWarning(t.adminConfig.validationFailedSelectProvider)
          return
        }
      }
    }

    if (config.responseParams.format.enabled && config.responseParams.format.allowedValues.length === 0) {
      showWarning(t.adminConfig.invalidResponseFormats)
      return
    }

    // 验证阈值范围（1-100）
    for (const thresholdValue of Object.values(config.cloudinaryUsageThreshold.nodes)) {
      if (!Number.isFinite(thresholdValue) || thresholdValue < 1 || thresholdValue > 100) {
        showWarning(t.adminConfig.cloudinaryThresholdInvalid)
        return
      }
    }

    const requestData = {
      isEnabled: config.isEnabled,
      defaultScope: config.defaultScope,
      defaultGroups: config.defaultGroups,
      allowedParameters: config.allowedParameters,
      responseParams: config.responseParams,
      selectionParams: config.selectionParams,
      nodeProviderAvailability: config.nodeProviderAvailability,
      cloudinaryUsageThreshold: config.cloudinaryUsageThreshold,
      enableDirectResponse: config.enableDirectResponse,
      apiKeyEnabled: config.apiKeyEnabled,
      apiKey: config.apiKey
    }

    setSaving(true)
    try {
      const response = await adminFetch('/api/admin/config', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestData)
      })

      if (response.ok) {
        const data = await response.json().catch(() => ({}))
        showSuccess(data.message || t.adminConfig.saveSuccess)
        await loadConfig()
      } else {
        const errorData = await response.json().catch(() => null)
        showError(errorData?.error?.message || `${t.adminConfig.saveFailed} (${response.status}: ${response.statusText})`)
      }
    } catch (error) {
      console.error('保存配置失败:', error)
      showError(`${t.adminConfig.saveFailed}: ${error instanceof Error ? error.message : t.adminLogin.networkError}`)
    } finally {
      setSaving(false)
    }
  }

  const addParameter = (parameter: APIParameter) => {
    if (!config) return

    setConfig({
      ...config,
      allowedParameters: [...config.allowedParameters, parameter]
    })

    setNewParameter({
      name: '',
      type: 'group',
      allowedValues: [],
      mappedGroups: [],
      mappedProviders: [],
      isEnabled: true
    })
    setShowAddParameter(false)
  }

  const updateParameter = (index: number, updatedParameter: APIParameter) => {
    if (!config) return

    const newParameters = [...config.allowedParameters]
    newParameters[index] = updatedParameter
    setConfig({
      ...config,
      allowedParameters: newParameters
    })
  }

  const deleteParameter = (index: number) => {
    if (!config) return

    const newParameters = config.allowedParameters.filter((_, i) => i !== index)
    setConfig({
      ...config,
      allowedParameters: newParameters
    })
  }

  const getNodeProviderEnabled = (nodeId: string, provider: SwarmProviderKey): boolean => {
    if (!config) return true
    const nodeFlags = config.nodeProviderAvailability?.[nodeId]
    if (!nodeFlags || typeof nodeFlags[provider] === 'undefined') return true
    return nodeFlags[provider] !== false
  }

  const toggleNodeProvider = (nodeId: string, provider: SwarmProviderKey, enabled: boolean) => {
    if (!config) return
    const previous = config.nodeProviderAvailability?.[nodeId] || createDefaultProviderFlags()
    setConfig({
      ...config,
      nodeProviderAvailability: {
        ...config.nodeProviderAvailability,
        [nodeId]: {
          ...createDefaultProviderFlags(),
          ...previous,
          [provider]: enabled
        }
      }
    })
  }

  const toggleCloudinaryThresholdEnabled = (enabled: boolean) => {
    if (!config) return
    setConfig({
      ...config,
      cloudinaryUsageThreshold: {
        ...config.cloudinaryUsageThreshold,
        enabled
      }
    })
  }

  const setNodeCloudinaryThreshold = (nodeId: string, rawValue: string) => {
    if (!config) return
    const nextNodes = { ...config.cloudinaryUsageThreshold.nodes }
    if (rawValue.trim() === '') {
      delete nextNodes[nodeId]
    } else {
      const parsed = Number(rawValue)
      if (!Number.isFinite(parsed)) return
      nextNodes[nodeId] = parsed
    }
    setConfig({
      ...config,
      cloudinaryUsageThreshold: {
        ...config.cloudinaryUsageThreshold,
        nodes: nextNodes
      }
    })
  }

  const getProviderLabel = (provider: SwarmProviderKey): string => {
    switch (provider) {
      case 'cloudinary':
        return t.adminConfig.providerCloudinary
      case 'tgstate':
        return t.adminConfig.providerTgstate
      case 'telegram':
        return t.adminConfig.providerTelegram
      case 'custom':
        return t.adminConfig.providerCustom
      default:
        return provider
    }
  }

  const nodeProviderRows: BackendNode[] = (() => {
    const rows = [...nodes]
    if (!rows.some((node) => node.id === UNKNOWN_OWNER_NODE_ID)) {
      rows.push({
        id: UNKNOWN_OWNER_NODE_ID,
        name: t.adminUi.unknownOwner,
        baseUrl: ''
      })
    }
    return rows
  })()

  const generateApiUrl = (endpoint: 'random' | 'response' = 'random') => {
    if (typeof window === 'undefined') return ''
    const baseUrl = selectedNode.baseUrl
    return `${baseUrl}/api/${endpoint}`
  }

  const generateExampleUrls = () => {
    if (!config) return []

    const randomBaseUrl = generateApiUrl('random')
    const responseBaseUrl = generateApiUrl('response')
    const examples = [
      { label: t.adminConfig.exampleRandom, url: randomBaseUrl },
      ...(config.enableDirectResponse ? [{ label: t.adminConfig.exampleResponse, url: responseBaseUrl }] : [])
    ]

    config.allowedParameters.forEach(param => {
      if (param.isEnabled && param.allowedValues.length > 0) {
        examples.push({
          label: `${t.adminConfig.exampleWithParameter} (${param.name}=${param.allowedValues[0]})`,
          url: `${randomBaseUrl}?${param.name}=${param.allowedValues[0]}`
        })
        if (config.enableDirectResponse) {
          examples.push({
            label: `${t.adminConfig.exampleResponseWithParameter} (${param.name}=${param.allowedValues[0]})`,
            url: `${responseBaseUrl}?${param.name}=${param.allowedValues[0]}`
          })
        }
      }
    })

    if (config.responseParams.format.enabled) {
      const exampleFormat = config.responseParams.format.allowedValues[0]
      if (exampleFormat) {
        examples.push({
          label: `${t.adminConfig.exampleManagedFormat} (${exampleFormat})`,
          url: `${randomBaseUrl}?format=${exampleFormat === 'jpeg' ? 'jpg' : exampleFormat}`
        })
      }
    }

    if (config.responseParams.quality.enabled) {
      examples.push({
        label: `${t.adminConfig.exampleManagedQuality} (quality=0.8)`,
        url: `${randomBaseUrl}?quality=0.8`
      })
    }

    if (config.selectionParams.timeWeighting.enabled) {
      examples.push({
        label: `${t.adminConfig.exampleTimeWeighting} (timeWindow=7d, timeWeight=3)`,
        url: `${randomBaseUrl}?timeWindow=7d&timeWeight=3`
      })
      if (config.enableDirectResponse) {
        examples.push({
          label: `${t.adminConfig.exampleResponseTimeWeighting} (timeWindow=7d, timeWeight=3)`,
          url: `${responseBaseUrl}?timeWindow=7d&timeWeight=3`
        })
      }
    }

    return examples
  }

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      showSuccess(t.adminImages.copySuccess, t.adminImages.copySuccessMessage)
    } catch {
      showError(t.adminImages.copyFailed, t.adminImages.copyFailedMessage)
    }
  }

  const testApi = async () => {
    if (!testUrl) return

    testAbortRef.current?.abort()
    const controller = new AbortController()
    testAbortRef.current = controller
    const timeoutId = setTimeout(() => controller.abort(), 15_000)

    setTesting(true)
    try {
      const response = await fetch(testUrl, { signal: controller.signal })
      // 仅检查状态与响应头，主动取消主体流避免把整张大图读入内存
      void response.body?.cancel?.().catch(() => {})
      setTestResult({
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        success: response.ok
      })
    } catch (error) {
      setTestResult({
        error: error instanceof Error ? error.message : t.adminConfig.testFailed,
        success: false
      })
    } finally {
      clearTimeout(timeoutId)
      if (testAbortRef.current === controller) {
        testAbortRef.current = null
      }
      setTesting(false)
    }
  }

  useEffect(() => () => {
    testAbortRef.current?.abort()
  }, [])

  if (loading) {
    return (
      <div className={cn(
        "border p-6 rounded-lg",
        pageStyles.surface
      )}>
        <div className="animate-pulse rounded-lg">
          <div className={cn(
            "h-8 mb-4 rounded-lg",
            isLight ? "bg-gray-200" : "bg-gray-700"
          )} style={{ width: '25%' }}></div>
          <div className={cn(
            "h-4 rounded-lg",
            isLight ? "bg-gray-200" : "bg-gray-700"
          )} style={{ width: '75%' }}></div>
        </div>
      </div>
    );
  }

  if (loadError || !config) {
    return (
      <div className={cn(
        "border p-6 rounded-lg space-y-4",
        pageStyles.surface
      )}>
        <h1 className={cn(
          "text-2xl font-bold rounded-lg",
          isLight ? "text-gray-900" : "text-gray-100"
        )}>
          {t.adminConfig.title}
        </h1>
        <p className={cn(
          "text-red-600 rounded-lg",
          isLight ? "text-red-600" : "text-red-400"
        )}>
          {loadError || t.adminConfig.loadFailed}
        </p>
        <button
          type="button"
          onClick={() => {
            setLoading(true)
            void loadConfig()
          }}
          className={cn(pageStyles.btn, pageStyles.btnPink)}
        >
          {t.adminStatus.retry}
        </button>
      </div>
    );
  }

  return (
      <div className={cn(pageStyles.page, "admin-config-page pb-20")}>
        <header className={pageStyles.hero}>
          <div>
            <h1 className={pageStyles.heroTitle}>
              <span>{t.adminNav.apiConfig}</span>
              <ConfigSprite kind="icon-shield" className="admin-config-illustration admin-config-illustration-hero" />
            </h1>
            <p className={pageStyles.heroSubtitle}>{t.adminConfig.description}</p>
          </div>
          <div className={pageStyles.heroActions}>
            <button
              type="button"
              onClick={() => { loadConfig(); loadGroups(); loadCloudinaryUsage().catch(() => {}); }}
              className={cn(pageStyles.btn, pageStyles.btnLavender)}
            >
              <ConfigSprite kind="action-refresh" className="admin-config-action" />
              {t.common.refresh}
            </button>
            <button
              type="button"
              onClick={saveConfig}
              disabled={saving}
              className={cn(pageStyles.btn, pageStyles.btnPink)}
            >
              <ConfigSprite kind="action-save" className="admin-config-action" />
              {saving ? t.adminConfig.saving : t.common.save}
            </button>
          </div>
        </header>

        <section className="admin-config-reference" aria-label={t.adminUi.currentConfig}>
          <article className="admin-config-current">
            <h2>{t.adminUi.currentConfig}</h2>
            <label>
              <span>{t.adminConfig.apiStatus}</span>
              <span className="admin-config-switch">
                <input type="checkbox" checked={config.isEnabled} onChange={(event) => setConfig({ ...config, isEnabled: event.target.checked })} />
                <i />
                <b>{config.isEnabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
              </span>
            </label>
            <label>
              <span>{t.adminConfig.apiKeyAuth}</span>
              <span className="admin-config-switch">
                <input type="checkbox" checked={config.apiKeyEnabled} onChange={(event) => setConfig({ ...config, apiKeyEnabled: event.target.checked })} />
                <i />
                <b>{config.apiKeyEnabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
              </span>
            </label>
            <label>
              <span>{t.adminConfig.apiKeyValue}</span>
              <input
                type="text"
                value={config.apiKey || ''}
                onChange={(event) => setConfig({ ...config, apiKey: event.target.value })}
                placeholder={config.apiKeyEnabled ? t.adminConfig.apiKeyPlaceholder : t.adminStatus.notConfigured}
                disabled={!config.apiKeyEnabled}
              />
            </label>
            <label>
              <span>{t.adminConfig.defaultScope}</span>
              <select value={config.defaultScope} onChange={(event) => setConfig({ ...config, defaultScope: event.target.value as 'all' | 'groups' })}>
                <option value="all">{t.adminConfig.scopeAll}</option>
                <option value="groups">{t.adminConfig.scopeGroups}</option>
              </select>
            </label>
            {config.defaultScope === 'groups' && (
              <label className="admin-config-groups">
                <span>{t.adminConfig.defaultGroups}</span>
                <div className="admin-config-group-list">
                  {groups.length === 0 ? (
                    <output>{t.adminConfig.none}</output>
                  ) : (
                    groups.map((group) => (
                      <label key={group.id}>
                        <input
                          type="checkbox"
                          checked={config.defaultGroups.includes(group.id)}
                          onChange={(event) => {
                            if (event.target.checked) {
                              setConfig({ ...config, defaultGroups: [...config.defaultGroups, group.id] })
                            } else {
                              setConfig({
                                ...config,
                                defaultGroups: config.defaultGroups.filter((id) => id !== group.id)
                              })
                            }
                          }}
                        />
                        <b>{group.name}</b>
                      </label>
                    ))
                  )}
                </div>
              </label>
            )}
            <label>
              <span>{t.adminUi.responseMode}</span>
              <span className="admin-config-switch">
                <input type="checkbox" checked={config.enableDirectResponse} onChange={(event) => setConfig({ ...config, enableDirectResponse: event.target.checked })} />
                <i />
                <b>{config.enableDirectResponse ? t.adminUi.directResponse : t.adminUi.redirectResponse}</b>
              </span>
            </label>
            <label>
              <span>{t.adminConfig.formatParamTitle}</span>
              <span className="admin-config-switch">
                <input
                  type="checkbox"
                  checked={config.responseParams.format.enabled}
                  onChange={(event) => setConfig({
                    ...config,
                    responseParams: {
                      ...config.responseParams,
                      format: {
                        ...config.responseParams.format,
                        enabled: event.target.checked
                      }
                    }
                  })}
                />
                <i />
                <b>{config.responseParams.format.enabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
              </span>
            </label>
            <label className="admin-config-formats">
              <span>{t.adminUi.defaultFormats}</span>
              <div className="admin-config-format-list">
                {(['jpeg', 'webp'] as const).map((format) => (
                  <label key={format}>
                    <input
                      type="checkbox"
                      checked={config.responseParams.format.allowedValues.includes(format)}
                      onChange={(event) => {
                        const nextValues = event.target.checked
                          ? [...config.responseParams.format.allowedValues, format]
                          : config.responseParams.format.allowedValues.filter((item) => item !== format)

                        setConfig({
                          ...config,
                          responseParams: {
                            ...config.responseParams,
                            format: {
                              ...config.responseParams.format,
                              allowedValues: [...new Set(nextValues)]
                            }
                          }
                        })
                      }}
                    />
                    <b>{format === 'jpeg' ? t.adminConfig.formatOptionJpeg : t.adminConfig.formatOptionWebp}</b>
                  </label>
                ))}
              </div>
            </label>
          </article>
        </section>

        <div className="admin-config-advanced">
          <div className="admin-config-advanced-main">
            <article className="admin-config-panel">
              <h2>{t.adminConfig.apiStatus}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.enablePublicAPI}</p>
              <div className="admin-config-toggle-grid">
                <label>
                  <span>
                    <ConfigSprite kind="icon-shield" className="admin-config-illustration" />
                    <b>{t.adminConfig.apiStatus}</b>
                    <small>{t.adminConfig.enablePublicAPI}</small>
                  </span>
                  <span className="admin-config-switch">
                    <input
                      type="checkbox"
                      checked={config.isEnabled}
                      onChange={(e) => setConfig({ ...config, isEnabled: e.target.checked })}
                    />
                    <i />
                    <b>{config.isEnabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                  </span>
                </label>
                <label>
                  <span>
                    <ConfigSprite kind="icon-lock" className="admin-config-illustration" />
                    <b>{t.adminConfig.apiKeyAuth}</b>
                    <small>{t.adminConfig.enableApiKey}</small>
                  </span>
                  <span className="admin-config-switch">
                    <input
                      type="checkbox"
                      checked={config.apiKeyEnabled}
                      onChange={(e) => setConfig({ ...config, apiKeyEnabled: e.target.checked })}
                    />
                    <i />
                    <b>{config.apiKeyEnabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                  </span>
                </label>
                <label>
                  <span>
                    <ConfigSprite kind="icon-notebook" className="admin-config-illustration" />
                    <b>{t.adminConfig.enableDirectResponse}</b>
                    <small>{t.adminConfig.enableDirectResponseDesc}</small>
                  </span>
                  <span className="admin-config-switch">
                    <input
                      type="checkbox"
                      checked={config.enableDirectResponse}
                      onChange={(e) => setConfig({ ...config, enableDirectResponse: e.target.checked })}
                    />
                    <i />
                    <b>{config.enableDirectResponse ? t.adminUi.directResponse : t.adminUi.redirectResponse}</b>
                  </span>
                </label>
              </div>
            </article>

            {config.apiKeyEnabled && (
              <article className="admin-config-panel">
                <h2>{t.adminConfig.apiKeyValue}</h2>
                <p className="admin-config-panel-desc">{t.adminConfig.apiKeyValueDesc}</p>
                <label className="admin-config-inline-field">
                  <span><ConfigSprite kind="icon-shield" className="admin-config-illustration" /> {t.adminConfig.apiKeyValue}</span>
                  <div className="admin-config-inline-controls">
                    <input
                      type="text"
                      value={config.apiKey || ''}
                      onChange={(e) => setConfig({ ...config, apiKey: e.target.value })}
                      placeholder={t.adminConfig.apiKeyPlaceholder}
                    />
                    <button
                      type="button"
                      className={cn(pageStyles.btn, pageStyles.btnLavender)}
                      onClick={() => {
                        const randomKey = generateSecureApiKey(24)
                        setConfig({ ...config, apiKey: randomKey })
                      }}
                    >
                      {t.adminConfig.generateKey}
                    </button>
                  </div>
                </label>
              </article>
            )}

            <article className="admin-config-panel">
              <h2>{t.adminConfig.responseParamsTitle}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.responseParamsDesc}</p>
              <label>
                <span>{t.adminConfig.formatParamTitle}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.responseParams.format.enabled}
                    onChange={(e) => setConfig({
                      ...config,
                      responseParams: {
                        ...config.responseParams,
                        format: { ...config.responseParams.format, enabled: e.target.checked }
                      }
                    })}
                  />
                  <i />
                  <b>{config.responseParams.format.enabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                </span>
              </label>
              <label className="admin-config-formats">
                <span>{t.adminUi.defaultFormats}</span>
                <div className="admin-config-format-list">
                  {(['jpeg', 'webp'] as const).map((format) => (
                    <label key={format}>
                      <input
                        type="checkbox"
                        checked={config.responseParams.format.allowedValues.includes(format)}
                        onChange={(e) => {
                          const nextValues = e.target.checked
                            ? [...config.responseParams.format.allowedValues, format]
                            : config.responseParams.format.allowedValues.filter((item) => item !== format)
                          setConfig({
                            ...config,
                            responseParams: {
                              ...config.responseParams,
                              format: {
                                ...config.responseParams.format,
                                allowedValues: [...new Set(nextValues)]
                              }
                            }
                          })
                        }}
                      />
                      <b>{format === 'jpeg' ? t.adminConfig.formatOptionJpeg : t.adminConfig.formatOptionWebp}</b>
                    </label>
                  ))}
                </div>
              </label>
              <label>
                <span>{t.adminConfig.qualityParamTitle}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.responseParams.quality.enabled}
                    onChange={(e) => setConfig({
                      ...config,
                      responseParams: {
                        ...config.responseParams,
                        quality: { enabled: e.target.checked }
                      }
                    })}
                  />
                  <i />
                  <b>{config.responseParams.quality.enabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                </span>
              </label>
              <p className="admin-config-hint">{t.adminConfig.qualityParamHint}</p>
              <label>
                <span>{t.adminConfig.defaultWebpDeliveryRandomTitle}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.responseParams.defaultWebpDelivery.random}
                    onChange={(e) => setConfig({
                      ...config,
                      responseParams: {
                        ...config.responseParams,
                        defaultWebpDelivery: {
                          ...config.responseParams.defaultWebpDelivery,
                          random: e.target.checked
                        }
                      }
                    })}
                  />
                  <i />
                  <b>{config.responseParams.defaultWebpDelivery.random ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                </span>
              </label>
              <label className={!config.enableDirectResponse ? 'is-disabled' : undefined}>
                <span>{t.adminConfig.defaultWebpDeliveryResponseTitle}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.responseParams.defaultWebpDelivery.response}
                    disabled={!config.enableDirectResponse}
                    onChange={(e) => setConfig({
                      ...config,
                      responseParams: {
                        ...config.responseParams,
                        defaultWebpDelivery: {
                          ...config.responseParams.defaultWebpDelivery,
                          response: e.target.checked
                        }
                      }
                    })}
                  />
                  <i />
                  <b>
                    {config.enableDirectResponse
                      ? (config.responseParams.defaultWebpDelivery.response ? t.adminStatus.enabled : t.adminStatus.disabled)
                      : t.adminConfig.defaultWebpDeliveryResponseDisabledDesc}
                  </b>
                </span>
              </label>
            </article>

            <article className="admin-config-panel">
              <h2>{t.adminConfig.selectionParamsTitle}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.selectionParamsDesc}</p>
              <label>
                <span>{t.adminConfig.timeWeightingParamTitle}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.selectionParams.timeWeighting.enabled}
                    onChange={(e) => setConfig({
                      ...config,
                      selectionParams: {
                        ...config.selectionParams,
                        timeWeighting: { enabled: e.target.checked }
                      }
                    })}
                  />
                  <i />
                  <b>{config.selectionParams.timeWeighting.enabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                </span>
              </label>
              <p className="admin-config-hint">{t.adminConfig.timeWeightingParamHint}</p>
            </article>

            <article className="admin-config-panel">
              <h2>{t.adminConfig.nodeProviderAvailabilityTitle}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.nodeProviderAvailabilityDesc}</p>
              <div className={cn(pageStyles.tableWrap, 'admin-config-node-provider-table')}>
                <table className={pageStyles.table}>
                  <thead>
                    <tr>
                      <th>{t.adminConfig.nodeColumn}</th>
                      {SWARM_PROVIDER_KEYS.map((provider) => (
                        <th key={provider}>{getProviderLabel(provider)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {nodeProviderRows.map((node) => (
                      <tr key={node.id}>
                        <td className="font-bold">
                          {node.id === UNKNOWN_OWNER_NODE_ID
                            ? t.adminUi.unknownOwner
                            : getNodeDisplayName(node, t.adminUi.currentNode)}
                        </td>
                        {SWARM_PROVIDER_KEYS.map((provider) => (
                          <td key={`${node.id}-${provider}`}>
                            <label className="admin-config-node-provider-check">
                              <input
                                type="checkbox"
                                checked={getNodeProviderEnabled(node.id, provider)}
                                onChange={(event) => toggleNodeProvider(node.id, provider, event.target.checked)}
                              />
                              <b>{getNodeProviderEnabled(node.id, provider) ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                            </label>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="admin-config-hint">{t.adminConfig.nodeProviderAvailabilityHint}</p>
            </article>

            <article className="admin-config-panel">
              <h2>{t.adminConfig.cloudinaryThresholdTitle}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.cloudinaryThresholdDesc}</p>
              <label>
                <span>{t.adminConfig.cloudinaryThresholdEnable}</span>
                <span className="admin-config-switch">
                  <input
                    type="checkbox"
                    checked={config.cloudinaryUsageThreshold.enabled}
                    onChange={(event) => toggleCloudinaryThresholdEnabled(event.target.checked)}
                  />
                  <i />
                  <b>{config.cloudinaryUsageThreshold.enabled ? t.adminStatus.enabled : t.adminStatus.disabled}</b>
                </span>
              </label>
              {config.cloudinaryUsageThreshold.enabled && (
                <div className={cn(pageStyles.tableWrap, 'admin-config-node-provider-table')}>
                  <table className={pageStyles.table}>
                    <thead>
                      <tr>
                        <th>{t.adminConfig.nodeColumn}</th>
                        <th>{t.adminConfig.cloudinaryThresholdCurrentUsage}</th>
                        <th>{t.adminConfig.cloudinaryThresholdColumn}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nodes.map((node) => {
                        const usage = cloudinaryUsageByNode[node.id]
                        const threshold = config.cloudinaryUsageThreshold.nodes[node.id]
                        const exceeded = typeof threshold === 'number'
                          && usage?.status === 'ready'
                          && typeof usage.usedPercent === 'number'
                          && usage.usedPercent >= threshold
                        let usageLabel = '—'
                        if (usage?.status === 'loading') {
                          usageLabel = t.common.loading
                        } else if (usage?.status === 'ready' && typeof usage.usedPercent === 'number') {
                          usageLabel = `${Math.round(usage.usedPercent * 100) / 100}%`
                        }
                        return (
                          <tr key={node.id}>
                            <td className="font-bold">{getNodeDisplayName(node, t.adminUi.currentNode)}</td>
                            <td>
                              <span>{usageLabel}</span>
                              {exceeded && (
                                <span className={cn(pageStyles.pill, pageStyles.pillPink)} style={{ marginLeft: '0.5rem' }}>
                                  {t.adminConfig.cloudinaryThresholdExceeded}
                                </span>
                              )}
                            </td>
                            <td>
                              <input
                                type="number"
                                min={1}
                                max={100}
                                step={1}
                                value={threshold ?? ''}
                                placeholder={t.adminConfig.cloudinaryThresholdUnlimited}
                                onChange={(event) => setNodeCloudinaryThreshold(node.id, event.target.value)}
                                style={{ width: '6.5rem' }}
                              />
                              <span style={{ marginLeft: '0.35rem' }}>%</span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="admin-config-hint">{t.adminConfig.cloudinaryThresholdHint}</p>
            </article>

            <article className="admin-config-panel">
              <h2>{t.adminConfig.defaultScope}</h2>
              <p className="admin-config-panel-desc">{t.adminConfig.defaultScopeDesc}</p>
              <label>
                <span>{t.adminConfig.defaultScope}</span>
                <select
                  value={config.defaultScope}
                  onChange={(e) => setConfig({ ...config, defaultScope: e.target.value as 'all' | 'groups' })}
                >
                  <option value="all">{t.adminConfig.scopeAll}</option>
                  <option value="groups">{t.adminConfig.scopeGroups}</option>
                </select>
              </label>
              {config.defaultScope === 'groups' && (
                <label className="admin-config-groups">
                  <span>{t.adminConfig.defaultGroups}</span>
                  <div className="admin-config-group-list">
                    {groups.length === 0 ? (
                      <output>{t.adminConfig.none}</output>
                    ) : (
                      groups.map((group) => (
                        <label key={group.id}>
                          <input
                            type="checkbox"
                            checked={config.defaultGroups.includes(group.id)}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setConfig({ ...config, defaultGroups: [...config.defaultGroups, group.id] })
                              } else {
                                setConfig({
                                  ...config,
                                  defaultGroups: config.defaultGroups.filter((id) => id !== group.id)
                                })
                              }
                            }}
                          />
                          <b>{group.name}</b>
                        </label>
                      ))
                    )}
                  </div>
                </label>
              )}
            </article>

            <article className="admin-config-panel admin-config-params">
              <h2>{t.adminConfig.parameterManagement}</h2>
              <div className="admin-config-params-toolbar">
                <p className="admin-config-panel-desc">{t.adminConfig.parameterManagement}</p>
                <button
                  type="button"
                  className={cn(pageStyles.btn, pageStyles.btnPink)}
                  onClick={() => setShowAddParameter(true)}
                >
                  <ConfigSprite kind="action-add" className="admin-config-action" />
                  {t.adminConfig.addParameter}
                </button>
              </div>
              {config.allowedParameters.length === 0 ? (
                <div className="admin-config-empty">
                  <p>{t.adminConfig.noParameters}</p>
                  <button
                    type="button"
                    className={cn(pageStyles.btn, pageStyles.btnLavender)}
                    onClick={() => setShowAddParameter(true)}
                  >
                    {t.adminConfig.addFirstParameter}
                  </button>
                </div>
              ) : (
                <ul className="admin-config-param-list">
                  {config.allowedParameters.map((param, index) => (
                    <li key={`${param.name}-${index}`}>
                      <div>
                        <strong>{param.name}</strong>
                        <span className={param.isEnabled ? 'is-on' : 'is-off'}>
                          {param.isEnabled ? t.adminStatus.enabled : t.adminStatus.disabled}
                        </span>
                        <span className="is-type">{param.type}</span>
                        <small>{param.allowedValues.join(', ')}</small>
                      </div>
                      <div className="admin-config-param-actions">
                        <button type="button" aria-label={t.common.edit} onClick={() => setEditingParameter(param)}>
                          <ConfigSprite kind="action-edit" className="admin-config-action" />
                        </button>
                        <button type="button" aria-label={t.common.delete} onClick={() => deleteParameter(index)}>
                          <ConfigSprite kind="action-trash" className="admin-config-action" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          </div>

          <aside className="admin-config-panel admin-config-aside">
            <h2>{t.adminConfig.apiLinks}</h2>
            <label className="admin-config-inline-field">
              <span>Base URL</span>
              <div className="admin-config-inline-controls">
                <output title={generateApiUrl()}>{generateApiUrl()}</output>
                <button
                  type="button"
                  className={cn(pageStyles.btn, pageStyles.btnGhost)}
                  onClick={() => void copyText(generateApiUrl())}
                  aria-label={t.common.copy}
                >
                  <ConfigSprite kind="action-copy" className="admin-config-action" />
                </button>
              </div>
            </label>
            <div className="admin-config-examples">
              <span>Examples</span>
              <ul>
                {generateExampleUrls().map((example, i) => (
                  <li key={i}>
                    <strong title={example.label}>{example.label}</strong>
                    <div>
                      <code title={example.url}>{example.url}</code>
                      <button type="button" aria-label={t.common.copy} onClick={() => void copyText(example.url)}>
                        <ConfigSprite kind="action-copy" className="admin-config-action" />
                      </button>
                      <button type="button" aria-label="open" onClick={() => window.open(example.url, '_blank')}>
                        <ConfigSprite kind="action-external" className="admin-config-action" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="admin-config-test">
              <h3>{t.adminConfig.apiTest}</h3>
              <div className="admin-config-inline-controls">
                <input
                  type="text"
                  value={testUrl}
                  onChange={(e) => setTestUrl(e.target.value)}
                  placeholder="https://..."
                />
                <button
                  type="button"
                  className={cn(pageStyles.btn, pageStyles.btnPink)}
                  onClick={testApi}
                  disabled={!testUrl || testing}
                  aria-label={t.adminConfig.apiTest}
                >
                  <ConfigSprite kind="action-play" className="admin-config-action" />
                </button>
              </div>
              {testResult && (
                <div className={cn('admin-config-test-result', testResult.success ? 'is-ok' : 'is-err')}>
                  <p>
                    <span className={cn('admin-config-result-mark', testResult.success ? 'is-ok' : 'is-error')} aria-hidden="true" />
                    <span>{testResult.status} {testResult.statusText}</span>
                  </p>
                  {testResult.error && <p>{testResult.error}</p>}
                  {testResult.headers && (
                    <pre>{JSON.stringify(testResult.headers, null, 2)}</pre>
                  )}
                </div>
              )}
            </div>
          </aside>
        </div>

        <ParameterModal
          parameter={editingParameter}
          groups={groups}
          isOpen={showAddParameter || editingParameter !== null}
          onClose={() => {
            setShowAddParameter(false);
            setEditingParameter(null);
          }}
          onSave={(parameter) => {
            if (editingParameter) {
              const index = config.allowedParameters.findIndex((p) => p.name === editingParameter.name);
              if (index !== -1) updateParameter(index, parameter);
            } else {
              addParameter(parameter);
            }
          }}
          isEditing={editingParameter !== null}
        />

        <ToastContainer toasts={toasts.map((toast) => ({ ...toast, onClose: removeToast }))} />
      </div>
    );
}
          
