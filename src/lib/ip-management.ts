/**
 * IP管理服务
 * 处理IP封禁、速率限制和访问总量限制
 */

import { prisma } from './prisma';

const IP_CACHE_TTL_MS = 20_000;
const MAX_IP_CACHE_ENTRIES = 5_000;
const IP_SNAPSHOT_TTL_MS = 30_000;
const IP_SNAPSHOT_ERROR_BACKOFF_MS = 5_000;

interface BannedIPCacheEntry {
  banned: boolean;
  expiresAt: number | null;
  cachedUntil: number;
}

type IPRateLimitRecord = Awaited<ReturnType<typeof prisma.iPRateLimit.findUnique>>;
type NonNullIPRateLimitRecord = NonNullable<IPRateLimitRecord>;
type SnapshotLoadStatus = 'loaded' | 'fallback' | 'error';

interface RateLimitCacheEntry {
  value: IPRateLimitRecord;
  cachedUntil: number;
}

// Per-IP 回退缓存（仅在极简测试 mock 未实现 findMany 时启用）
const bannedIPCache = new Map<string, BannedIPCacheEntry>();
const rateLimitCache = new Map<string, RateLimitCacheEntry>();

// 全表内存快照（热路径 0 DB 查询，TTL 30s + SWR + 写穿透 + 错误退避）
let bannedIPSnapshot = new Map<string, number | null>();
let bannedIPSnapshotLoaded = false;
let bannedIPSnapshotExpiresAt = 0;
let bannedIPSnapshotNextRetryAt = 0;
let bannedIPSnapshotInflight: Promise<SnapshotLoadStatus> | null = null;
let bannedIPSnapshotEpoch = 0;
let bannedIPMutationVersion = 0;

let rateLimitSnapshot = new Map<string, NonNullIPRateLimitRecord>();
let rateLimitSnapshotLoaded = false;
let rateLimitSnapshotExpiresAt = 0;
let rateLimitSnapshotNextRetryAt = 0;
let rateLimitSnapshotInflight: Promise<SnapshotLoadStatus> | null = null;
let rateLimitSnapshotEpoch = 0;
let rateLimitMutationVersion = 0;

function parseExpiresAtMs(expiresAt: Date | string | null | undefined): number | null {
  if (!expiresAt) {
    return null;
  }
  const ms = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function hasPrismaDelegateMethod(delegateGetter: () => unknown, method: string): boolean {
  try {
    const delegate = delegateGetter() as Record<string, unknown> | null | undefined;
    return typeof delegate?.[method] === 'function';
  } catch {
    return false;
  }
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_IP_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

/**
 * 清空 IP 管理内存缓存（供测试或运维手动刷新使用）
 */
export function clearIPManagementCache(): void {
  bannedIPCache.clear();
  rateLimitCache.clear();

  bannedIPSnapshot = new Map<string, number | null>();
  bannedIPSnapshotLoaded = false;
  bannedIPSnapshotExpiresAt = 0;
  bannedIPSnapshotNextRetryAt = 0;
  bannedIPSnapshotInflight = null;
  bannedIPSnapshotEpoch += 1;
  bannedIPMutationVersion += 1;

  rateLimitSnapshot = new Map<string, NonNullIPRateLimitRecord>();
  rateLimitSnapshotLoaded = false;
  rateLimitSnapshotExpiresAt = 0;
  rateLimitSnapshotNextRetryAt = 0;
  rateLimitSnapshotInflight = null;
  rateLimitSnapshotEpoch += 1;
  rateLimitMutationVersion += 1;
}

function refreshBannedIPSnapshot(): Promise<SnapshotLoadStatus> {
  if (bannedIPSnapshotInflight) {
    return bannedIPSnapshotInflight;
  }

  if (!hasPrismaDelegateMethod(() => prisma.bannedIP, 'findMany')) {
    return Promise.resolve('fallback');
  }

  const startEpoch = bannedIPSnapshotEpoch;
  const startMutationVersion = bannedIPMutationVersion;

  let task: Promise<SnapshotLoadStatus>;
  task = (async () => {
    try {
      const rows = await prisma.bannedIP.findMany({
        select: {
          ip: true,
          expiresAt: true,
        },
      });

      if (!Array.isArray(rows)) {
        return 'fallback';
      }

      if (startEpoch !== bannedIPSnapshotEpoch) {
        return 'fallback';
      }

      if (startMutationVersion !== bannedIPMutationVersion) {
        if (bannedIPSnapshotLoaded) {
          // 刷新期间发生了写穿透变更：保留更新后的内存态，标记立即过期供下次刷新对齐
          bannedIPSnapshotExpiresAt = 0;
          return 'loaded';
        }
        return 'fallback';
      }

      const now = Date.now();
      const nextSnapshot = new Map<string, number | null>();
      for (const row of rows) {
        if (!row || typeof row.ip !== 'string') {
          continue;
        }
        const expiresAtMs = parseExpiresAtMs(row.expiresAt);
        if (expiresAtMs !== null && now > expiresAtMs) {
          continue;
        }
        nextSnapshot.set(row.ip, expiresAtMs);
      }

      bannedIPSnapshot = nextSnapshot;
      bannedIPSnapshotLoaded = true;
      bannedIPSnapshotExpiresAt = now + IP_SNAPSHOT_TTL_MS;
      bannedIPSnapshotNextRetryAt = 0;
      return 'loaded';
    } catch (error) {
      console.error('Failed to refresh banned IP snapshot:', error);
      if (startEpoch === bannedIPSnapshotEpoch) {
        bannedIPSnapshotNextRetryAt = Date.now() + IP_SNAPSHOT_ERROR_BACKOFF_MS;
      }
      return 'error';
    }
  })().finally(() => {
    if (bannedIPSnapshotInflight === task) {
      bannedIPSnapshotInflight = null;
    }
  });

  bannedIPSnapshotInflight = task;
  return task;
}

function refreshRateLimitSnapshot(): Promise<SnapshotLoadStatus> {
  if (rateLimitSnapshotInflight) {
    return rateLimitSnapshotInflight;
  }

  if (!hasPrismaDelegateMethod(() => prisma.iPRateLimit, 'findMany')) {
    return Promise.resolve('fallback');
  }

  const startEpoch = rateLimitSnapshotEpoch;
  const startMutationVersion = rateLimitMutationVersion;

  let task: Promise<SnapshotLoadStatus>;
  task = (async () => {
    try {
      const rows = await prisma.iPRateLimit.findMany();

      if (!Array.isArray(rows)) {
        return 'fallback';
      }

      if (startEpoch !== rateLimitSnapshotEpoch) {
        return 'fallback';
      }

      if (startMutationVersion !== rateLimitMutationVersion) {
        if (rateLimitSnapshotLoaded) {
          rateLimitSnapshotExpiresAt = 0;
          return 'loaded';
        }
        return 'fallback';
      }

      const nextSnapshot = new Map<string, NonNullIPRateLimitRecord>();
      for (const row of rows) {
        if (!row || typeof row.ip !== 'string') {
          continue;
        }
        nextSnapshot.set(row.ip, row as NonNullIPRateLimitRecord);
      }

      rateLimitSnapshot = nextSnapshot;
      rateLimitSnapshotLoaded = true;
      rateLimitSnapshotExpiresAt = Date.now() + IP_SNAPSHOT_TTL_MS;
      rateLimitSnapshotNextRetryAt = 0;
      return 'loaded';
    } catch (error) {
      console.error('Failed to refresh IP rate limit snapshot:', error);
      if (startEpoch === rateLimitSnapshotEpoch) {
        rateLimitSnapshotNextRetryAt = Date.now() + IP_SNAPSHOT_ERROR_BACKOFF_MS;
      }
      return 'error';
    }
  })().finally(() => {
    if (rateLimitSnapshotInflight === task) {
      rateLimitSnapshotInflight = null;
    }
  });

  rateLimitSnapshotInflight = task;
  return task;
}

function lookupBannedIPFromSnapshot(ip: string, now: number): boolean {
  if (!bannedIPSnapshot.has(ip)) {
    return false;
  }
  const expiresAtMs = bannedIPSnapshot.get(ip) ?? null;
  if (expiresAtMs === null || now <= expiresAtMs) {
    return true;
  }

  // 快照中该封禁已过期：立即从内存移除并异步清理 DB，避免阻塞热路径
  bannedIPSnapshot.delete(ip);
  if (hasPrismaDelegateMethod(() => prisma.bannedIP, 'deleteMany')) {
    try {
      void Promise.resolve(
        prisma.bannedIP.deleteMany({
          where: {
            ip,
            expiresAt: {
              lt: new Date(now),
            },
          },
        })
      ).catch(() => {});
    } catch {
      // 忽略浏览器 Proxy 等环境同步抛错
    }
  }
  return false;
}

async function isIPBannedPerIPFallback(ip: string): Promise<boolean> {
  const now = Date.now();
  const cached = bannedIPCache.get(ip);
  if (cached && now <= cached.cachedUntil) {
    if (!cached.banned) {
      return false;
    }
    if (!cached.expiresAt || now <= cached.expiresAt) {
      return true;
    }
    // 封禁已过期，失效缓存并走清理逻辑
    bannedIPCache.delete(ip);
  }

  try {
    const bannedIP = await prisma.bannedIP.findUnique({
      where: { ip },
    });

    if (!bannedIP) {
      setBoundedCache(bannedIPCache, ip, {
        banned: false,
        expiresAt: null,
        cachedUntil: now + IP_CACHE_TTL_MS,
      });
      return false;
    }

    // 检查是否有过期时间
    if (bannedIP.expiresAt) {
      const expiresAtMs = bannedIP.expiresAt.getTime();
      if (now > expiresAtMs) {
        // 已过期，使用 deleteMany 避免并发解封触发 P2025
        await prisma.bannedIP.deleteMany({
          where: {
            ip,
            expiresAt: {
              lt: new Date(now),
            },
          },
        });
        setBoundedCache(bannedIPCache, ip, {
          banned: false,
          expiresAt: null,
          cachedUntil: now + IP_CACHE_TTL_MS,
        });
        return false;
      }
      setBoundedCache(bannedIPCache, ip, {
        banned: true,
        expiresAt: expiresAtMs,
        cachedUntil: Math.min(now + IP_CACHE_TTL_MS, expiresAtMs),
      });
      return true;
    }

    setBoundedCache(bannedIPCache, ip, {
      banned: true,
      expiresAt: null,
      cachedUntil: now + IP_CACHE_TTL_MS,
    });
    return true;
  } catch (error) {
    console.error('Failed to check if IP is banned:', error);
    // 可用性优先：数据库不可用时，视为未封禁，避免阻断主流程
    return false;
  }
}

async function getIPRateLimitPerIPFallback(ip: string): Promise<IPRateLimitRecord> {
  const now = Date.now();
  const cached = rateLimitCache.get(ip);
  if (cached && now <= cached.cachedUntil) {
    return cached.value;
  }

  try {
    const rateLimit = await prisma.iPRateLimit.findUnique({
      where: { ip },
    });
    setBoundedCache(rateLimitCache, ip, {
      value: rateLimit,
      cachedUntil: now + IP_CACHE_TTL_MS,
    });
    return rateLimit;
  } catch (error) {
    console.error('Failed to get IP rate limit:', error);
    return null;
  }
}

/**
 * 同步读取已缓存的 IP 速率限制配置（不触发数据库查询）
 */
export function getCachedIPRateLimit(ip: string): IPRateLimitRecord | undefined {
  if (rateLimitSnapshotLoaded) {
    return rateLimitSnapshot.get(ip) ?? null;
  }

  const cached = rateLimitCache.get(ip);
  if (!cached) {
    return undefined;
  }
  if (Date.now() > cached.cachedUntil) {
    rateLimitCache.delete(ip);
    return undefined;
  }
  return cached.value;
}

/**
 * 检查IP是否被封禁
 */
export async function isIPBanned(ip: string): Promise<boolean> {
  const now = Date.now();

  if (bannedIPSnapshotLoaded) {
    if (now > bannedIPSnapshotExpiresAt && now >= bannedIPSnapshotNextRetryAt && !bannedIPSnapshotInflight) {
      void refreshBannedIPSnapshot();
    }
    return lookupBannedIPFromSnapshot(ip, now);
  }

  if (!hasPrismaDelegateMethod(() => prisma.bannedIP, 'findMany')) {
    return isIPBannedPerIPFallback(ip);
  }

  if (now < bannedIPSnapshotNextRetryAt) {
    // TiDB 冷唤醒/不可用退避期内 fail-open，避免雪崩重试
    return false;
  }

  const status = await refreshBannedIPSnapshot();
  if (status === 'loaded') {
    return lookupBannedIPFromSnapshot(ip, Date.now());
  }
  if (status === 'fallback') {
    return isIPBannedPerIPFallback(ip);
  }
  return false;
}

/**
 * 封禁IP
 */
export async function banIP(
  ip: string,
  reason?: string,
  bannedBy?: string,
  expiresAt?: Date
): Promise<void> {
  try {
    const upserted = await prisma.bannedIP.upsert({
      where: { ip },
      update: {
        reason,
        bannedBy,
        expiresAt,
        bannedAt: new Date(),
      },
      create: {
        ip,
        reason,
        bannedBy,
        expiresAt,
      },
    });
    bannedIPCache.delete(ip);
    bannedIPMutationVersion += 1;

    if (bannedIPSnapshotLoaded) {
      const resolvedExpiresAt =
        upserted && typeof upserted === 'object' && 'expiresAt' in upserted
          ? (upserted as { expiresAt?: Date | string | null }).expiresAt
          : expiresAt;
      const expiresAtMs = parseExpiresAtMs(resolvedExpiresAt);
      if (expiresAtMs !== null && Date.now() > expiresAtMs) {
        bannedIPSnapshot.delete(ip);
      } else {
        bannedIPSnapshot.set(ip, expiresAtMs);
      }
    }
  } catch (error) {
    console.error('Failed to ban IP:', error);
    throw error;
  }
}

/**
 * 解封IP
 */
export async function unbanIP(ip: string): Promise<void> {
  try {
    await prisma.bannedIP.delete({
      where: { ip },
    });
    bannedIPCache.delete(ip);
    bannedIPMutationVersion += 1;
    if (bannedIPSnapshotLoaded) {
      bannedIPSnapshot.delete(ip);
    }
  } catch (error) {
    console.error('Failed to unban IP:', error);
    throw error;
  }
}

/**
 * 获取所有被封禁的IP
 */
export async function getBannedIPs() {
  try {
    const bannedIPs = await prisma.bannedIP.findMany({
      orderBy: { bannedAt: 'desc' },
    });

    // 过滤掉已过期的
    const now = new Date();
    const validBannedIPs = bannedIPs.filter(
      (banned) => !banned.expiresAt || banned.expiresAt > now
    );

    return validBannedIPs;
  } catch (error) {
    console.error('Failed to get banned IPs:', error);
    // 可用性优先：返回空列表，避免管理界面崩溃
    return [];
  }
}

/**
 * 设置IP的自定义速率限制
 */
export async function setIPRateLimit(
  ip: string,
  maxRequests: number,
  windowMs: number,
  maxTotal?: number
): Promise<void> {
  try {
    const upserted = await prisma.iPRateLimit.upsert({
      where: { ip },
      update: {
        maxRequests,
        windowMs,
        maxTotal,
      },
      create: {
        ip,
        maxRequests,
        windowMs,
        maxTotal,
      },
    });
    rateLimitCache.delete(ip);
    rateLimitMutationVersion += 1;

    if (rateLimitSnapshotLoaded) {
      const existing = rateLimitSnapshot.get(ip);
      const nowDate = new Date();
      const nextRecord: NonNullIPRateLimitRecord =
        upserted && typeof upserted === 'object' && 'maxRequests' in upserted
          ? (upserted as NonNullIPRateLimitRecord)
          : ({
              id: existing?.id ?? ip,
              ip,
              maxRequests,
              windowMs,
              maxTotal: maxTotal ?? null,
              createdAt: existing?.createdAt ?? nowDate,
              updatedAt: nowDate,
            } as NonNullIPRateLimitRecord);
      rateLimitSnapshot.set(ip, nextRecord);
    }
  } catch (error) {
    console.error('Failed to set IP rate limit:', error);
    throw error;
  }
}

/**
 * 获取IP的自定义速率限制
 */
export async function getIPRateLimit(ip: string) {
  const now = Date.now();

  if (rateLimitSnapshotLoaded) {
    if (now > rateLimitSnapshotExpiresAt && now >= rateLimitSnapshotNextRetryAt && !rateLimitSnapshotInflight) {
      void refreshRateLimitSnapshot();
    }
    return rateLimitSnapshot.get(ip) ?? null;
  }

  if (!hasPrismaDelegateMethod(() => prisma.iPRateLimit, 'findMany')) {
    return getIPRateLimitPerIPFallback(ip);
  }

  if (now < rateLimitSnapshotNextRetryAt) {
    return null;
  }

  const status = await refreshRateLimitSnapshot();
  if (status === 'loaded') {
    return rateLimitSnapshot.get(ip) ?? null;
  }
  if (status === 'fallback') {
    return getIPRateLimitPerIPFallback(ip);
  }
  return null;
}

/**
 * 删除IP的自定义速率限制
 */
export async function removeIPRateLimit(ip: string): Promise<void> {
  try {
    await prisma.iPRateLimit.delete({
      where: { ip },
    });
    rateLimitCache.delete(ip);
    rateLimitMutationVersion += 1;
    if (rateLimitSnapshotLoaded) {
      rateLimitSnapshot.delete(ip);
    }
  } catch (error) {
    console.error('Failed to remove IP rate limit:', error);
    throw error;
  }
}

/**
 * 获取所有自定义速率限制
 */
export async function getAllIPRateLimits() {
  try {
    return await prisma.iPRateLimit.findMany({
      orderBy: { createdAt: 'desc' },
    });
  } catch (error) {
    console.error('Failed to get all IP rate limits:', error);
    throw error;
  }
}

/**
 * 检查IP是否超过总访问量限制
 */
export async function checkIPTotalLimit(
  ip: string,
  preloadedRateLimit?: IPRateLimitRecord
): Promise<{
  exceeded: boolean;
  current: number;
  limit?: number;
}> {
  try {
    // 复用调用方已查询的自定义限流配置，避免同一次请求重复查库
    const rateLimit = arguments.length >= 2 ? preloadedRateLimit : await getIPRateLimit(ip);

    if (!rateLimit || !rateLimit.maxTotal) {
      return { exceeded: false, current: 0 };
    }

    const totalAccessRecord = await prisma.iPTotalAccess.findUnique({
      where: { ip },
    });
    const totalAccess = totalAccessRecord ? Number(totalAccessRecord.count) : 0;

    return {
      exceeded: totalAccess >= rateLimit.maxTotal,
      current: totalAccess,
      limit: rateLimit.maxTotal,
    };
  } catch (error) {
    console.error('Failed to check IP total limit:', error);
    // 可用性优先：数据库不可用时不触发总量限制
    return { exceeded: false, current: 0 };
  }
}

/**
 * 增加IP的总访问计数
 * 在记录访问日志后调用
 */
export async function incrementIPTotalAccess(ip: string, delta: number = 1): Promise<void> {
  const safeDelta = Number.isFinite(delta) && delta > 0 ? Math.floor(delta) : 1;
  try {
    await prisma.iPTotalAccess.upsert({
      where: { ip },
      create: { ip, count: safeDelta },
      update: { count: { increment: safeDelta } },
    });
  } catch (error) {
    console.error(`Failed to increment IP total access for IP: ${ip}`, error);
    // 计数失败不影响主流程,只记录错误
  }
}

/**
 * 获取IP的访问统计
 */
export async function getIPStats(ip: string) {
  try {
    const [totalAccess, last24Hours, rateLimit, isBanned] = await Promise.all([
      prisma.accessLog.count({ where: { ip } }),
      prisma.accessLog.count({
        where: {
          ip,
          timestamp: {
            gte: new Date(Date.now() - 24 * 60 * 60 * 1000),
          },
        },
      }),
      getIPRateLimit(ip),
      isIPBanned(ip),
    ]);

    return {
      ip,
      totalAccess,
      last24Hours,
      rateLimit,
      isBanned,
    };
  } catch (error) {
    console.error('Failed to get IP stats:', error);
    throw error;
  }
}

/**
 * 批量封禁IP
 */
export async function banMultipleIPs(
  ips: string[],
  reason?: string,
  bannedBy?: string,
  expiresAt?: Date
): Promise<{ success: number; failed: number }> {
  let success = 0;
  let failed = 0;

  for (const ip of ips) {
    try {
      await banIP(ip, reason, bannedBy, expiresAt);
      success++;
    } catch (error) {
      failed++;
    }
  }

  return { success, failed };
}

/**
 * 清理过期的封禁记录
 */
export async function cleanupExpiredBans(): Promise<number> {
  try {
    const now = Date.now();
    const result = await prisma.bannedIP.deleteMany({
      where: {
        expiresAt: {
          lt: new Date(now),
        },
      },
    });
    if (result.count > 0) {
      bannedIPCache.clear();
      bannedIPMutationVersion += 1;
    }

    if (bannedIPSnapshotLoaded) {
      let pruned = false;
      for (const [ip, expiresAtMs] of bannedIPSnapshot.entries()) {
        if (expiresAtMs !== null && now > expiresAtMs) {
          bannedIPSnapshot.delete(ip);
          pruned = true;
        }
      }
      if (pruned && result.count === 0) {
        bannedIPMutationVersion += 1;
      }
    }

    return result.count;
  } catch (error) {
    console.error('Failed to cleanup expired bans:', error);
    throw error;
  }
}

