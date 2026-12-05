/**
 * 访问统计追踪服务
 * 记录API访问日志,用于统计和分析
 */

import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { NextRequest } from 'next/server';
import type { MetricsRecorder } from './perf';
import { getCachedIPRateLimit, incrementIPTotalAccess } from './ip-management';

const HOUR_IN_MS = 60 * 60 * 1000;
const DAY_IN_MS = 24 * HOUR_IN_MS;
const ACCESS_LOG_PATH_MAX_LENGTH = 191;
const REALTIME_STATS_CACHE_TTL_MS = 15_000;
const ACCESS_STATS_CACHE_TTL_MS = 30_000;
const MAX_ACCESS_STATS_CACHE_ENTRIES = 50;

const ACCESS_LOG_FLUSH_INTERVAL_MS = 1_500;
const ACCESS_LOG_FLUSH_BATCH_SIZE = 100;
const ACCESS_LOG_MAX_QUEUE_SIZE = 5_000;
const CLEANUP_CHUNK_SIZE = 5_000;

interface CachedValue<T> {
  value: T;
  expiresAt: number;
}

interface PendingAccessLogItem {
  ip: string;
  path: string;
  method: string;
  userAgent: string | null;
  statusCode?: number;
  responseTime?: number;
  timestamp: Date;
}

let realtimeStatsCache: CachedValue<{ lastHour: number; last24Hours: number; total: number }> | null = null;
const accessStatsCache = new Map<string, CachedValue<{
  totalAccess: number;
  uniqueIPCount: number;
  pathStats: Array<{ path: string; count: number }>;
  topIPs: Array<{ ip: string; count: number }>;
  dailyStats: Array<{ date: string; count: number }>;
}>>();

let pendingAccessLogs: PendingAccessLogItem[] = [];
const pendingIPCounts = new Map<string, number>();
let flushTimer: NodeJS.Timeout | null = null;
let flushInFlight: Promise<void> | null = null;
let batchingOverrideForTests: boolean | null = null;

function isAccessLogBatchingEnabled(): boolean {
  if (batchingOverrideForTests !== null) {
    return batchingOverrideForTests;
  }
  return process.env.NODE_ENV !== 'test';
}

export function __setAccessLogBatchingForTests(enabled: boolean | null): void {
  batchingOverrideForTests = enabled;
}

export function clearAccessStatsCache(): void {
  realtimeStatsCache = null;
  accessStatsCache.clear();
}

function getCachedValue<T>(cached: CachedValue<T> | null): T | null {
  if (!cached) {
    return null;
  }
  if (Date.now() > cached.expiresAt) {
    return null;
  }
  return cached.value;
}

function setCachedValue<T>(value: T, ttlMs: number): CachedValue<T> {
  return {
    value,
    expiresAt: Date.now() + ttlMs
  };
}

function setBoundedAccessStatsCache(
  key: string,
  entry: CachedValue<{
    totalAccess: number;
    uniqueIPCount: number;
    pathStats: Array<{ path: string; count: number }>;
    topIPs: Array<{ ip: string; count: number }>;
    dailyStats: Array<{ date: string; count: number }>;
  }>
): void {
  if (accessStatsCache.has(key)) {
    accessStatsCache.delete(key);
  } else if (accessStatsCache.size >= MAX_ACCESS_STATS_CACHE_ENTRIES) {
    const oldestKey = accessStatsCache.keys().next().value;
    if (oldestKey !== undefined) {
      accessStatsCache.delete(oldestKey);
    }
  }
  accessStatsCache.set(key, entry);
}

function truncateAccessLogPath(path: string): string {
  if (path.length <= ACCESS_LOG_PATH_MAX_LENGTH) return path;
  return `${path.slice(0, ACCESS_LOG_PATH_MAX_LENGTH - 3)}...`;
}

function normalizeDeliveryResolvePath(url: URL): string {
  const compactParams = new URLSearchParams();
  ['imageId', 'mode', 'sourceNodeId'].forEach((key) => {
    const value = url.searchParams.get(key);
    if (value) compactParams.set(key, value);
  });

  const search = compactParams.toString();
  return url.pathname + (search ? `?${search}` : '');
}

/**
 * 规范化路径，移除 t 参数（时间戳参数，用于缓存破坏）
 */
function normalizePath(path: string): string {
  try {
    const url = new URL(path, 'http://localhost');
    if (url.pathname === '/api/delivery/resolve') {
      return truncateAccessLogPath(normalizeDeliveryResolvePath(url));
    }

    // 移除 t 参数
    url.searchParams.delete('t');
    url.searchParams.delete('signature');
    url.searchParams.delete('expires');
    url.searchParams.delete('key');
    // 重新构建路径，保留其他参数
    const normalizedPath = url.pathname + (url.search ? url.search : '');
    return truncateAccessLogPath(normalizedPath);
  } catch {
    // 如果解析失败，尝试手动处理
    const [pathname, search] = path.split('?');
    if (!search) return truncateAccessLogPath(pathname);

    const params = new URLSearchParams(search);
    params.delete('t');
    params.delete('signature');
    params.delete('expires');
    params.delete('key');
    const newSearch = params.toString();
    return truncateAccessLogPath(pathname + (newSearch ? '?' + newSearch : ''));
  }
}

interface AccessStatsOptions {
  days?: number;
  hours?: number;
}

/**
 * 获取客户端IP地址
 */
export function getClientIP(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }

  const realIP = request.headers.get('x-real-ip');
  if (realIP) {
    return realIP;
  }

  const cfConnectingIP = request.headers.get('cf-connecting-ip');
  if (cfConnectingIP) {
    return cfConnectingIP;
  }

  return 'unknown';
}

function scheduleFlush(): void {
  if (flushTimer) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAccessTrackingQueue();
  }, ACCESS_LOG_FLUSH_INTERVAL_MS);
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

async function flushAggregatedIPCounts(counts: Array<[string, number]>): Promise<void> {
  if (counts.length === 0) return;

  const now = new Date();
  try {
    if (typeof prisma.$executeRaw === 'function') {
      const valueTuples = counts.map(([ip, delta]) =>
        Prisma.sql`(${ip}, ${delta}, ${now}, ${now})`
      );
      await prisma.$executeRaw(
        Prisma.sql`
          INSERT INTO ip_total_access (ip, count, createdAt, updatedAt)
          VALUES ${Prisma.join(valueTuples)}
          ON DUPLICATE KEY UPDATE
            count = count + VALUES(count),
            updatedAt = VALUES(updatedAt)
        `
      );
      return;
    }
  } catch (error) {
    console.error('Batch increment ip_total_access failed, falling back to per-IP upsert:', error);
  }

  await Promise.all(counts.map(([ip, delta]) => incrementIPTotalAccess(ip, delta)));
}

/**
 * 主动刷盘访问日志与 IP 访问计数缓冲队列
 */
export async function flushAccessTrackingQueue(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  if (flushInFlight) {
    await flushInFlight;
    if (pendingAccessLogs.length === 0 && pendingIPCounts.size === 0) {
      return;
    }
  }

  const logsBatch = pendingAccessLogs;
  pendingAccessLogs = [];

  const countsBatch = Array.from(pendingIPCounts.entries());
  pendingIPCounts.clear();

  if (logsBatch.length === 0 && countsBatch.length === 0) {
    return;
  }

  const task = (async () => {
    try {
      if (logsBatch.length > 0) {
        if (typeof prisma.accessLog.createMany === 'function') {
          await prisma.accessLog.createMany({
            data: logsBatch,
          });
        } else {
          await Promise.all(
            logsBatch.map((item) => prisma.accessLog.create({ data: item }))
          );
        }
      }
    } catch (error) {
      console.error('Failed to flush batched access logs:', error);
    }

    try {
      await flushAggregatedIPCounts(countsBatch);
    } catch (error) {
      console.error('Failed to flush batched IP counts:', error);
    }
  })();

  flushInFlight = task;
  try {
    await task;
  } finally {
    if (flushInFlight === task) {
      flushInFlight = null;
    }
    if (pendingAccessLogs.length > 0 || pendingIPCounts.size > 0) {
      scheduleFlush();
    }
  }
}

const ACCESS_TRACKING_SHUTDOWN_KEY = '__accessTrackingShutdownRegistered__';
if (
  typeof process !== 'undefined' &&
  typeof process.on === 'function' &&
  !(globalThis as Record<string, unknown>)[ACCESS_TRACKING_SHUTDOWN_KEY]
) {
  (globalThis as Record<string, unknown>)[ACCESS_TRACKING_SHUTDOWN_KEY] = true;
  const drain = () => {
    void flushAccessTrackingQueue();
  };
  process.on('beforeExit', drain);
  process.on('SIGINT', drain);
  process.on('SIGTERM', drain);
}

/**
 * 记录访问日志
 */
export async function logAccess(
  ip: string,
  path: string,
  method: string,
  userAgent: string | null,
  statusCode?: number,
  responseTime?: number
): Promise<void> {
  const normalizedPath = normalizePath(path);
  const now = new Date();

  if (realtimeStatsCache && Date.now() <= realtimeStatsCache.expiresAt) {
    realtimeStatsCache = setCachedValue({
      lastHour: realtimeStatsCache.value.lastHour + 1,
      last24Hours: realtimeStatsCache.value.last24Hours + 1,
      total: realtimeStatsCache.value.total + 1,
    }, REALTIME_STATS_CACHE_TTL_MS);
  }

  // 当 IP 配置了总访问上限（maxTotal）或关闭批处理时，立即同步写入以保证精确限流
  const cachedLimit = getCachedIPRateLimit(ip);
  const mustWriteImmediately = !isAccessLogBatchingEnabled() || Boolean(cachedLimit?.maxTotal);

  if (mustWriteImmediately) {
    try {
      await prisma.accessLog.create({
        data: {
          ip,
          path: normalizedPath,
          method,
          userAgent,
          statusCode,
          responseTime,
        },
      });
      await incrementIPTotalAccess(ip, 1);
    } catch (error) {
      // 记录失败不应该影响主流程
      console.error('Failed to log access:', error);
    }
    return;
  }

  if (pendingAccessLogs.length >= ACCESS_LOG_MAX_QUEUE_SIZE) {
    pendingAccessLogs.shift();
  }
  pendingAccessLogs.push({
    ip,
    path: normalizedPath,
    method,
    userAgent,
    statusCode,
    responseTime,
    timestamp: now,
  });
  pendingIPCounts.set(ip, (pendingIPCounts.get(ip) || 0) + 1);

  if (pendingAccessLogs.length >= ACCESS_LOG_FLUSH_BATCH_SIZE) {
    void flushAccessTrackingQueue();
  } else {
    scheduleFlush();
  }
}

/**
 * 获取访问统计概览
 */
export async function getAccessStats(options: AccessStatsOptions = {}, metrics?: MetricsRecorder) {
  const { days, hours } = options;
  const effectiveHours = typeof hours === 'number' && hours > 0 ? hours : undefined;
  const effectiveDays = typeof days === 'number' && days > 0 ? days : 7;
  const startTimestamp = effectiveHours
    ? Date.now() - effectiveHours * HOUR_IN_MS
    : Date.now() - effectiveDays * DAY_IN_MS;
  const startDate = new Date(startTimestamp);
  const cacheKey = `d:${effectiveDays}:h:${effectiveHours ?? 'none'}`;

  const cached = accessStatsCache.get(cacheKey);
  if (cached && Date.now() <= cached.expiresAt) {
    // 刷新 LRU 顺序
    accessStatsCache.delete(cacheKey);
    accessStatsCache.set(cacheKey, cached);
    return cached.value;
  }
  if (cached) {
    accessStatsCache.delete(cacheKey);
  }

  try {
    const [totalAccess, uniqueIpCountRows, filteredPathStats, dailyStats, topIPs] = await Promise.all([
      prisma.accessLog.count({
        where: {
          timestamp: {
            gte: startDate,
          },
        },
      }),
      prisma.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(DISTINCT ip) as count
        FROM access_logs
        WHERE timestamp >= ${startDate}
      `,
      prisma.accessLog.groupBy({
        by: ['path'],
        where: {
          timestamp: {
            gte: startDate,
          },
          OR: [
            { path: { startsWith: '/api/random' } },
            { path: { startsWith: '/api/response' } },
          ],
        },
        _count: true,
        orderBy: {
          _count: {
            path: 'desc',
          },
        },
        take: 200,
      }),
      prisma.$queryRaw<Array<{ date: string; count: number | bigint }>>`
        SELECT DATE(timestamp) as date, COUNT(*) as count
        FROM access_logs
        WHERE timestamp >= ${startDate}
        GROUP BY DATE(timestamp)
        ORDER BY date DESC
      `,
      prisma.accessLog.groupBy({
        by: ['ip'],
        where: {
          timestamp: {
            gte: startDate,
          },
        },
        _count: true,
        orderBy: {
          _count: {
            ip: 'desc',
          },
        },
        take: 10,
      }),
    ]);

    // 规范化路径（移除 t 参数）并重新聚合
    const normalizedPathMap = new Map<string, number>();
    for (const stat of filteredPathStats) {
      const normalizedPath = normalizePath(stat.path);
      const currentCount = normalizedPathMap.get(normalizedPath) || 0;
      const statCount =
        typeof stat._count === 'number'
          ? stat._count
          : (stat as any)._count?._all ?? (stat as any)._count?.path ?? 0;
      normalizedPathMap.set(normalizedPath, currentCount + statCount);
    }

    // 转换为数组并按计数排序
    const normalizedPathStats = Array.from(normalizedPathMap.entries())
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    metrics?.addDbQueries(5);

    const uniqueIPCount = Number(uniqueIpCountRows[0]?.count ?? 0);

    const result = {
      totalAccess,
      uniqueIPCount,
      pathStats: normalizedPathStats,
      dailyStats: dailyStats.map(stat => ({
        date: stat.date,
        count: Number(stat.count),
      })),
      topIPs: topIPs.map(stat => ({
        ip: stat.ip,
        count: typeof stat._count === 'number'
          ? stat._count
          : (stat as any)._count?._all ?? (stat as any)._count?.ip ?? 0,
      })),
    };
    setBoundedAccessStatsCache(cacheKey, setCachedValue(result, ACCESS_STATS_CACHE_TTL_MS));
    return result;
  } catch (error) {
    console.error('Failed to get access stats:', error);
    throw error;
  }
}

/**
 * 获取特定IP的访问记录
 */
export async function getIPAccessHistory(
  ip: string,
  limit: number = 100
) {
  try {
    const [records, totalCount] = await Promise.all([
      prisma.accessLog.findMany({
        where: { ip },
        orderBy: { timestamp: 'desc' },
        take: limit,
      }),
      prisma.accessLog.count({
        where: { ip },
      }),
    ]);

    return {
      records,
      totalCount,
    };
  } catch (error) {
    console.error('Failed to get IP access history:', error);
    throw error;
  }
}

/**
 * 分块清理旧的访问日志，避免单次大事务锁表
 */
export async function cleanupOldAccessLogs(
  daysToKeep: number = 30,
  chunkSize: number = CLEANUP_CHUNK_SIZE
): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
  const safeChunkSize = Math.max(100, Math.floor(chunkSize));

  try {
    if (typeof prisma.$executeRaw === 'function') {
      let totalDeleted = 0;
      const maxIterations = 200;
      for (let i = 0; i < maxIterations; i += 1) {
        const affected = await prisma.$executeRaw`
          DELETE FROM access_logs
          WHERE timestamp < ${cutoffDate}
          LIMIT ${safeChunkSize}
        `;
        const deleted = Number(affected || 0);
        totalDeleted += deleted;
        if (deleted < safeChunkSize) {
          break;
        }
      }
      return totalDeleted;
    }

    const result = await prisma.accessLog.deleteMany({
      where: {
        timestamp: {
          lt: cutoffDate,
        },
      },
    });

    return result.count;
  } catch (error) {
    console.error('Failed to cleanup old access logs:', error);
    throw error;
  }
}

/**
 * 获取实时访问统计（单条条件聚合查询）
 */
export async function getRealtimeStats(metrics?: MetricsRecorder) {
  const cached = getCachedValue(realtimeStatsCache);
  if (cached) {
    return cached;
  }

  const now = new Date();
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  try {
    let lastHourCount = 0;
    let last24HoursCount = 0;
    let totalCount = 0;

    if (typeof prisma.$queryRaw === 'function') {
      const rows = await prisma.$queryRaw<Array<{
        lastHour: bigint | number | null;
        last24Hours: bigint | number | null;
        total: bigint | number | null;
      }>>`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN timestamp >= ${oneDayAgo} THEN 1 ELSE 0 END), 0) as last24Hours,
          COALESCE(SUM(CASE WHEN timestamp >= ${oneHourAgo} THEN 1 ELSE 0 END), 0) as lastHour
        FROM access_logs
      `;
      const row = rows[0];
      lastHourCount = Number(row?.lastHour ?? 0);
      last24HoursCount = Number(row?.last24Hours ?? 0);
      totalCount = Number(row?.total ?? 0);
      metrics?.addDbQueries(1);
    } else {
      const [h, d, t] = await Promise.all([
        prisma.accessLog.count({ where: { timestamp: { gte: oneHourAgo } } }),
        prisma.accessLog.count({ where: { timestamp: { gte: oneDayAgo } } }),
        prisma.accessLog.count(),
      ]);
      lastHourCount = h;
      last24HoursCount = d;
      totalCount = t;
      metrics?.addDbQueries(3);
    }

    const result = {
      lastHour: lastHourCount,
      last24Hours: last24HoursCount,
      total: totalCount,
    };
    realtimeStatsCache = setCachedValue(result, REALTIME_STATS_CACHE_TTL_MS);
    return result;
  } catch (error) {
    console.error('Failed to get realtime stats:', error);
    throw error;
  }
}
