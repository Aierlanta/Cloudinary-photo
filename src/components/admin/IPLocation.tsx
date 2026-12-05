'use client';

import { SecuritySprite } from "@/components/ui/admin-ui-sprites";
import { useState, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { useTheme } from '@/hooks/useTheme';
import { useLocale } from '@/hooks/useLocale';
import { useAdminApi } from '@/lib/admin-api-client';

interface IPLocationInfo {
  ip: string;
  country?: string;
  countryCode?: string;
  region?: string;
  city?: string;
  isp?: string;
  status: 'success' | 'fail' | 'private';
  message?: string;
}

type AdminFetchFn = (path: string, init?: RequestInit) => Promise<Response>;

const MAX_LOCATION_CACHE_SIZE = 500;
const BATCH_COALESCE_DELAY_MS = 50;
const MAX_BATCH_IPS_PER_REQUEST = 50;

// 全局 LRU 缓存（上限 500 条），组件间共享
const globalLocationCache = new Map<string, IPLocationInfo>();
const inFlightLocationPromises = new Map<string, Promise<IPLocationInfo | null>>();

interface PendingBatchEntry {
  ip: string;
  resolve: (value: IPLocationInfo | null) => void;
}

let pendingBatchEntries: PendingBatchEntry[] = [];
let pendingBatchTimer: ReturnType<typeof setTimeout> | null = null;
let latestAdminFetch: AdminFetchFn | null = null;

function getCachedLocation(ip: string): IPLocationInfo | undefined {
  const existing = globalLocationCache.get(ip);
  if (!existing) return undefined;
  // Refresh LRU recency
  globalLocationCache.delete(ip);
  globalLocationCache.set(ip, existing);
  return existing;
}

function setCachedLocation(ip: string, location: IPLocationInfo): void {
  if (globalLocationCache.has(ip)) {
    globalLocationCache.delete(ip);
  }
  globalLocationCache.set(ip, location);
  while (globalLocationCache.size > MAX_LOCATION_CACHE_SIZE) {
    const oldestKey = globalLocationCache.keys().next().value;
    if (oldestKey === undefined) break;
    globalLocationCache.delete(oldestKey);
  }
}

async function flushPendingBatch(): Promise<void> {
  pendingBatchTimer = null;
  const entries = pendingBatchEntries;
  pendingBatchEntries = [];

  if (entries.length === 0) return;

  const fetcher: AdminFetchFn = latestAdminFetch ?? ((path, init) => fetch(path, { credentials: 'include', ...init }));

  // Group resolvers by unique IP
  const resolversByIp = new Map<string, Array<(value: IPLocationInfo | null) => void>>();
  for (const entry of entries) {
    const list = resolversByIp.get(entry.ip) ?? [];
    list.push(entry.resolve);
    resolversByIp.set(entry.ip, list);
  }

  const allIps = Array.from(resolversByIp.keys());

  for (let i = 0; i < allIps.length; i += MAX_BATCH_IPS_PER_REQUEST) {
    const chunk = allIps.slice(i, i + MAX_BATCH_IPS_PER_REQUEST);
    try {
      const response = await fetcher(
        `/api/admin/security/ip-location?ips=${encodeURIComponent(chunk.join(','))}`
      );
      if (response.ok) {
        const data = await response.json();
        const locationsMap = data?.success ? data?.data?.locations : null;
        if (locationsMap && typeof locationsMap === 'object') {
          Object.entries(locationsMap).forEach(([ipKey, loc]) => {
            if (loc && typeof loc === 'object') {
              setCachedLocation(ipKey, loc as IPLocationInfo);
            }
          });
        }
      }
    } catch (error) {
      console.error('Failed to fetch batch IP locations:', error);
    } finally {
      for (const ip of chunk) {
        const resolved = getCachedLocation(ip) ?? null;
        const resolvers = resolversByIp.get(ip) ?? [];
        inFlightLocationPromises.delete(ip);
        resolvers.forEach((resolve) => resolve(resolved));
      }
    }
  }
}

function requestCoalescedIPLocation(
  ip: string,
  adminFetch: AdminFetchFn
): Promise<IPLocationInfo | null> {
  const cached = getCachedLocation(ip);
  if (cached) {
    return Promise.resolve(cached);
  }

  latestAdminFetch = adminFetch;

  const existingInFlight = inFlightLocationPromises.get(ip);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = new Promise<IPLocationInfo | null>((resolve) => {
    pendingBatchEntries.push({ ip, resolve });
    if (!pendingBatchTimer) {
      pendingBatchTimer = setTimeout(() => {
        void flushPendingBatch();
      }, BATCH_COALESCE_DELAY_MS);
    }
  });

  inFlightLocationPromises.set(ip, promise);
  return promise;
}

// 格式化位置显示
function formatLocation(
  location: IPLocationInfo,
  labels: { privateNetwork: string; unknownLocation: string },
): string {
  if (location.status === 'private') {
    return labels.privateNetwork;
  }
  
  if (location.status === 'fail') {
    return labels.unknownLocation;
  }

  const parts: string[] = [];
  
  if (location.country) {
    parts.push(location.country);
  }
  
  if (location.city && location.city !== location.country) {
    parts.push(location.city);
  } else if (location.region && location.region !== location.country) {
    parts.push(location.region);
  }

  return parts.join(' · ') || labels.unknownLocation;
}

// 使用两位国家代码作为稳定的纸牌徽章，避免依赖平台 emoji 字体。
function getCountryFlag(countryCode?: string): string {
  if (!countryCode || countryCode.length !== 2) return '??';
  return countryCode.toUpperCase();
}

interface IPLocationBadgeProps {
  ip: string;
  className?: string;
  showFlag?: boolean;
  compact?: boolean;
}

/**
 * IP地域显示徽章组件
 * 自动将并发挂载的多个 IP 合并为单次批量查询，并通过 adminFetch 携带认证头和节点路由
 */
export function IPLocationBadge({ 
  ip, 
  className,
  showFlag = true,
  compact = false,
}: IPLocationBadgeProps) {
  const isLight = useTheme();
  const { t } = useLocale();
  const { adminFetch } = useAdminApi();
  const [location, setLocation] = useState<IPLocationInfo | null>(() => 
    getCachedLocation(ip) || null
  );
  const [loading, setLoading] = useState(!getCachedLocation(ip));

  useEffect(() => {
    const cached = getCachedLocation(ip);
    if (cached) {
      setLocation(cached);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    requestCoalescedIPLocation(ip, adminFetch)
      .then((resolved) => {
        if (cancelled) return;
        setLocation(resolved);
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [ip, adminFetch]);

  if (loading) {
    return (
      <span className={cn(
        "inline-flex items-center gap-1 text-xs",
        isLight ? "text-gray-400" : "text-gray-500",
        className
      )}>
        <span className="admin-security-location-loader" aria-hidden="true">
          <SecuritySprite kind="action-refresh" className="admin-security-action-artwork animate-spin" />
        </span>
      </span>
    );
  }

  if (!location) {
    return null;
  }

  const locationText = formatLocation(location, t.adminUi);
  const flag = showFlag ? getCountryFlag(location.countryCode) : null;

  if (compact) {
    return (
      <span 
        className={cn(
          "inline-flex items-center gap-1 text-xs",
          isLight ? "text-gray-500" : "text-gray-400",
          className
        )}
        title={`${location.country || ''} ${location.region || ''} ${location.city || ''} ${location.isp || ''}`.trim()}
      >
        {flag && <span className="admin-security-country-badge">{flag}</span>}
        <span>{locationText}</span>
      </span>
    );
  }

  return (
    <span 
      className={cn(
        "inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs",
        location.status === 'private' 
          ? isLight ? "bg-gray-100 text-gray-600" : "bg-gray-700 text-gray-300"
          : location.status === 'success'
            ? isLight ? "bg-blue-50 text-blue-700" : "bg-blue-900/30 text-blue-300"
            : isLight ? "bg-gray-100 text-gray-500" : "bg-gray-700 text-gray-400",
        className
      )}
      title={`${location.country || ''} ${location.region || ''} ${location.city || ''} ${location.isp || ''}`.trim()}
    >
      {flag && <span className="admin-security-country-badge">{flag}</span>}
      <span>{locationText}</span>
    </span>
  );
}

interface IPWithLocationProps {
  ip: string;
  className?: string;
  ipClassName?: string;
  locationClassName?: string;
}

/**
 * IP地址+地域组合显示组件
 * 在同一行显示IP地址和地域信息
 */
export function IPWithLocation({ 
  ip, 
  className,
  ipClassName,
  locationClassName,
}: IPWithLocationProps) {
  const isLight = useTheme();

  return (
    <div className={cn("flex items-center gap-2 flex-wrap", className)}>
      <span className={cn(
        "font-mono text-sm",
        isLight ? "text-gray-900" : "text-gray-100",
        ipClassName
      )}>
        {ip}
      </span>
      <IPLocationBadge 
        ip={ip} 
        className={locationClassName}
        compact
      />
    </div>
  );
}

interface BatchIPLocationProviderProps {
  ips: string[];
  children: (locations: Map<string, IPLocationInfo>, loading: boolean) => React.ReactNode;
}

/**
 * 批量IP地域查询Provider
 * 一次性查询多个IP的地域信息，减少API调用
 */
export function BatchIPLocationProvider({ ips, children }: BatchIPLocationProviderProps) {
  const { adminFetch } = useAdminApi();
  const [locations, setLocations] = useState<Map<string, IPLocationInfo>>(new Map());
  const [loading, setLoading] = useState(true);
  const prevIpsKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (ips.length === 0) {
      setLocations(new Map());
      setLoading(false);
      prevIpsKeyRef.current = '';
      return;
    }

    const uniqueIps = Array.from(new Set(ips));
    const ipsKey = uniqueIps.slice().sort().join(',');

    if (prevIpsKeyRef.current === ipsKey) {
      return;
    }

    const uncachedIPs = uniqueIps.filter(ip => !getCachedLocation(ip));

    if (uncachedIPs.length === 0) {
      const cachedLocations = new Map<string, IPLocationInfo>();
      uniqueIps.forEach(ip => {
        const cached = getCachedLocation(ip);
        if (cached) {
          cachedLocations.set(ip, cached);
        }
      });
      setLocations(cachedLocations);
      setLoading(false);
      prevIpsKeyRef.current = ipsKey;
      return;
    }

    prevIpsKeyRef.current = ipsKey;
    setLoading(true);
    let cancelled = false;

    Promise.all(uncachedIPs.map((ip) => requestCoalescedIPLocation(ip, adminFetch)))
      .finally(() => {
        if (cancelled) return;
        const newLocations = new Map<string, IPLocationInfo>();
        uniqueIps.forEach(ip => {
          const cached = getCachedLocation(ip);
          if (cached) {
            newLocations.set(ip, cached);
          }
        });
        setLocations(newLocations);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [ips, adminFetch]);

  return <>{children(locations, loading)}</>;
}

// 导出工具函数
export { formatLocation, getCountryFlag };

// 清除缓存的工具函数（如果需要）
export function clearLocationCache() {
  globalLocationCache.clear();
  inFlightLocationPromises.clear();
}


