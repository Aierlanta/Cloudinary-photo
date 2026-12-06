/**
 * @jest-environment node
 */
// IP 管理缓存、并发过期清理与访问日志批处理单元测试

jest.mock('../prisma', () => ({
  prisma: {
    bannedIP: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn()
    },
    iPRateLimit: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
      findMany: jest.fn()
    },
    iPTotalAccess: {
      findUnique: jest.fn(),
      upsert: jest.fn()
    },
    accessLog: {
      create: jest.fn(),
      createMany: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn()
    },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn()
  }
}));

import { prisma } from '../prisma';
import {
  isIPBanned,
  banIP,
  unbanIP,
  cleanupExpiredBans,
  getIPRateLimit,
  getCachedIPRateLimit,
  setIPRateLimit,
  removeIPRateLimit,
  clearIPManagementCache
} from '../ip-management';
import {
  logAccess,
  flushAccessTrackingQueue,
  getRealtimeStats,
  clearAccessStatsCache,
  __setAccessLogBatchingForTests
} from '../access-tracking';

describe('ip-management cache & race safety', () => {
  const mockPrisma = prisma as any;

  beforeEach(() => {
    jest.clearAllMocks();
    clearIPManagementCache();
    clearAccessStatsCache();
    __setAccessLogBatchingForTests(null);
  });

  afterAll(() => {
    __setAccessLogBatchingForTests(null);
  });

  it('isIPBanned 应缓存结果并在 banIP/unbanIP 时立即失效缓存', async () => {
    mockPrisma.bannedIP.findUnique.mockResolvedValueOnce(null);

    expect(await isIPBanned('10.0.0.1')).toBe(false);
    expect(await isIPBanned('10.0.0.1')).toBe(false);
    expect(mockPrisma.bannedIP.findUnique).toHaveBeenCalledTimes(1);

    mockPrisma.bannedIP.upsert.mockResolvedValueOnce({});
    await banIP('10.0.0.1', 'spam');

    mockPrisma.bannedIP.findUnique.mockResolvedValueOnce({
      ip: '10.0.0.1',
      expiresAt: null
    });
    expect(await isIPBanned('10.0.0.1')).toBe(true);
    expect(mockPrisma.bannedIP.findUnique).toHaveBeenCalledTimes(2);

    mockPrisma.bannedIP.delete.mockResolvedValueOnce({});
    await unbanIP('10.0.0.1');

    mockPrisma.bannedIP.findUnique.mockResolvedValueOnce(null);
    expect(await isIPBanned('10.0.0.1')).toBe(false);
    expect(mockPrisma.bannedIP.findUnique).toHaveBeenCalledTimes(3);
  });

  it('过期封禁应使用 deleteMany 避免并发 P2025 竞态', async () => {
    mockPrisma.bannedIP.findUnique.mockResolvedValueOnce({
      ip: '10.0.0.2',
      expiresAt: new Date(Date.now() - 10_000)
    });
    mockPrisma.bannedIP.deleteMany.mockResolvedValueOnce({ count: 1 });

    expect(await isIPBanned('10.0.0.2')).toBe(false);
    expect(mockPrisma.bannedIP.deleteMany).toHaveBeenCalledWith({
      where: {
        ip: '10.0.0.2',
        expiresAt: { lt: expect.any(Date) }
      }
    });
    expect(mockPrisma.bannedIP.delete).not.toHaveBeenCalled();
  });

  it('getIPRateLimit 应缓存并在 set/remove 时失效', async () => {
    const limitRow = { ip: '10.0.0.3', maxRequests: 30, windowMs: 60000, maxTotal: 500 };
    mockPrisma.iPRateLimit.findUnique.mockResolvedValueOnce(limitRow);

    expect(await getIPRateLimit('10.0.0.3')).toEqual(limitRow);
    expect(await getIPRateLimit('10.0.0.3')).toEqual(limitRow);
    expect(mockPrisma.iPRateLimit.findUnique).toHaveBeenCalledTimes(1);

    mockPrisma.iPRateLimit.upsert.mockResolvedValueOnce({});
    await setIPRateLimit('10.0.0.3', 60, 60000, 1000);
    mockPrisma.iPRateLimit.findUnique.mockResolvedValueOnce({ ...limitRow, maxRequests: 60 });
    expect((await getIPRateLimit('10.0.0.3'))?.maxRequests).toBe(60);

    mockPrisma.iPRateLimit.delete.mockResolvedValueOnce({});
    await removeIPRateLimit('10.0.0.3');
    mockPrisma.iPRateLimit.findUnique.mockResolvedValueOnce(null);
    expect(await getIPRateLimit('10.0.0.3')).toBeNull();
  });

  it('开启批处理时 logAccess 应聚合写入 createMany + 批量 IP 计数，对 maxTotal IP 立即写库', async () => {
    __setAccessLogBatchingForTests(true);
    mockPrisma.accessLog.createMany.mockResolvedValue({ count: 2 });
    mockPrisma.$executeRaw.mockResolvedValue(1);

    await logAccess('198.51.100.1', '/api/random?t=123', 'GET', 'ua', 200, 10);
    await logAccess('198.51.100.1', '/api/random?t=456', 'GET', 'ua', 200, 12);

    expect(mockPrisma.accessLog.create).not.toHaveBeenCalled();
    await flushAccessTrackingQueue();

    expect(mockPrisma.accessLog.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ ip: '198.51.100.1', path: '/api/random' })
      ])
    });
    expect(mockPrisma.accessLog.createMany.mock.calls[0][0].data).toHaveLength(2);
    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);

    // 对配置了 maxTotal 的 IP，即使批处理开启也必须立即写库
    mockPrisma.iPRateLimit.findUnique.mockResolvedValueOnce({
      ip: '198.51.100.9',
      maxRequests: 60,
      windowMs: 60000,
      maxTotal: 10
    });
    await getIPRateLimit('198.51.100.9');
    mockPrisma.accessLog.create.mockResolvedValueOnce({});
    mockPrisma.iPTotalAccess.upsert.mockResolvedValueOnce({});

    await logAccess('198.51.100.9', '/api/random', 'GET', 'ua', 200, 5);
    expect(mockPrisma.accessLog.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPTotalAccess.upsert).toHaveBeenCalledTimes(1);
  });

  it('getRealtimeStats 应使用单条条件聚合 SQL 查询', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      { total: BigInt(1200), last24Hours: BigInt(300), lastHour: BigInt(45) }
    ]);

    const stats = await getRealtimeStats();
    expect(stats).toEqual({ total: 1200, last24Hours: 300, lastHour: 45 });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mockPrisma.accessLog.count).not.toHaveBeenCalled();
  });
});

describe('ip-management whole-table snapshot cache (Phase 4A)', () => {
  const mockPrisma = prisma as any;

  beforeEach(() => {
    jest.clearAllMocks();
    clearIPManagementCache();
    clearAccessStatsCache();
    __setAccessLogBatchingForTests(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('全表快照预热后对新访客 IP 应实现 0 DB 查询，并去重并发冷启动', async () => {
    const rateLimitRow = {
      id: 'rl_1',
      ip: '203.0.113.20',
      maxRequests: 10,
      windowMs: 60_000,
      maxTotal: 100,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    mockPrisma.bannedIP.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.10', expiresAt: null },
      { ip: '203.0.113.11', expiresAt: new Date(Date.now() - 5_000) } // 已过期应自动忽略
    ]);
    mockPrisma.iPRateLimit.findMany.mockResolvedValueOnce([rateLimitRow]);

    // 并发冷启动应复用同一次 findMany
    const [b1, b2, b3] = await Promise.all([
      isIPBanned('203.0.113.10'),
      isIPBanned('203.0.113.11'),
      isIPBanned('203.0.113.99')
    ]);
    expect(b1).toBe(true);
    expect(b2).toBe(false);
    expect(b3).toBe(false);
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.bannedIP.findUnique).not.toHaveBeenCalled();

    const [r1, r2] = await Promise.all([
      getIPRateLimit('203.0.113.20'),
      getIPRateLimit('203.0.113.99')
    ]);
    expect(r1).toEqual(rateLimitRow);
    expect(r2).toBeNull();
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPRateLimit.findUnique).not.toHaveBeenCalled();

    // 大量全新访客 IP 全部命中全表内存快照，0 次 DB 查询
    for (let i = 1; i <= 5; i += 1) {
      expect(await isIPBanned(`198.51.100.${i}`)).toBe(false);
      expect(await getIPRateLimit(`198.51.100.${i}`)).toBeNull();
    }
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.bannedIP.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.iPRateLimit.findUnique).not.toHaveBeenCalled();

    // getCachedIPRateLimit 应直接同步命中快照
    expect(getCachedIPRateLimit('203.0.113.20')).toEqual(rateLimitRow);
    expect(getCachedIPRateLimit('198.51.100.1')).toBeNull();
  });

  it('banIP/unbanIP/setIPRateLimit/removeIPRateLimit/cleanupExpiredBans 应立即写穿透快照', async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    mockPrisma.bannedIP.findMany.mockResolvedValueOnce([]);
    mockPrisma.iPRateLimit.findMany.mockResolvedValueOnce([]);

    expect(await isIPBanned('203.0.113.50')).toBe(false);
    expect(await getIPRateLimit('203.0.113.60')).toBeNull();

    // 封禁写穿透（0 额外读库）
    mockPrisma.bannedIP.upsert.mockResolvedValueOnce({
      ip: '203.0.113.50',
      expiresAt: null
    });
    await banIP('203.0.113.50', 'abuse');
    expect(await isIPBanned('203.0.113.50')).toBe(true);
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);

    // 解封写穿透
    mockPrisma.bannedIP.delete.mockResolvedValueOnce({});
    await unbanIP('203.0.113.50');
    expect(await isIPBanned('203.0.113.50')).toBe(false);
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);

    // 临时封禁 + cleanupExpiredBans 写穿透
    const tempExpiry = new Date(now + 2_000);
    mockPrisma.bannedIP.upsert.mockResolvedValueOnce({
      ip: '203.0.113.51',
      expiresAt: tempExpiry
    });
    await banIP('203.0.113.51', 'temp', 'admin', tempExpiry);
    expect(await isIPBanned('203.0.113.51')).toBe(true);

    now += 3_000;
    mockPrisma.bannedIP.deleteMany.mockResolvedValueOnce({ count: 1 });
    expect(await cleanupExpiredBans()).toBe(1);
    expect(await isIPBanned('203.0.113.51')).toBe(false);
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);

    // setIPRateLimit / removeIPRateLimit 写穿透
    mockPrisma.iPRateLimit.upsert.mockResolvedValueOnce({});
    await setIPRateLimit('203.0.113.60', 15, 60_000, 200);
    expect(await getIPRateLimit('203.0.113.60')).toMatchObject({
      ip: '203.0.113.60',
      maxRequests: 15,
      windowMs: 60_000,
      maxTotal: 200
    });
    expect(getCachedIPRateLimit('203.0.113.60')).toMatchObject({
      ip: '203.0.113.60',
      maxRequests: 15,
      maxTotal: 200
    });
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);

    mockPrisma.iPRateLimit.delete.mockResolvedValueOnce({});
    await removeIPRateLimit('203.0.113.60');
    expect(await getIPRateLimit('203.0.113.60')).toBeNull();
    expect(getCachedIPRateLimit('203.0.113.60')).toBeNull();
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);
  });

  it('TTL 过期遇到 TiDB P1001 时应保留旧快照（SWR）并在退避期内节流重试', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let now = 1_700_100_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const p1001Error = Object.assign(new Error("Can't reach database server"), { code: 'P1001' });
    const limitRow = {
      id: 'rl_swr',
      ip: '203.0.113.71',
      maxRequests: 25,
      windowMs: 60_000,
      maxTotal: null,
      createdAt: new Date(now),
      updatedAt: new Date(now)
    };

    mockPrisma.bannedIP.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.70', expiresAt: null }
    ]);
    mockPrisma.iPRateLimit.findMany.mockResolvedValueOnce([limitRow]);

    expect(await isIPBanned('203.0.113.70')).toBe(true);
    expect(await getIPRateLimit('203.0.113.71')).toEqual(limitRow);

    // 推进超过 30s TTL，后台刷新遇到 P1001
    now += 31_000;
    mockPrisma.bannedIP.findMany.mockRejectedValueOnce(p1001Error);
    mockPrisma.iPRateLimit.findMany.mockRejectedValueOnce(p1001Error);

    // 仍立即返回旧快照（不抛出异常、不阻塞）
    expect(await isIPBanned('203.0.113.70')).toBe(true);
    expect(await getIPRateLimit('203.0.113.71')).toEqual(limitRow);

    // 等待后台失败 Promise 落地
    await Promise.resolve();
    await Promise.resolve();
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(2);

    // 5s 退避期内继续命中旧快照，不再冲击 DB
    now += 2_000;
    expect(await isIPBanned('203.0.113.70')).toBe(true);
    expect(await getIPRateLimit('203.0.113.71')).toEqual(limitRow);
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(2);

    // 超过退避期后恢复正常，后台刷新更新快照
    now += 4_000;
    mockPrisma.bannedIP.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.72', expiresAt: null }
    ]);
    mockPrisma.iPRateLimit.findMany.mockResolvedValueOnce([]);

    // 触发后台刷新（当前调用仍走 SWR 返回旧快照）
    expect(await isIPBanned('203.0.113.70')).toBe(true);
    expect(await getIPRateLimit('203.0.113.71')).toEqual(limitRow);
    await Promise.resolve();
    await Promise.resolve();

    // 后台刷新完成后生效
    expect(await isIPBanned('203.0.113.70')).toBe(false);
    expect(await isIPBanned('203.0.113.72')).toBe(true);
    expect(await getIPRateLimit('203.0.113.71')).toBeNull();
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(3);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(3);

    consoleErrorSpy.mockRestore();
  });

  it('冷启动遇到 TiDB P1001 应 fail-open 并在退避期内节流', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let now = 1_700_200_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const p1001Error = Object.assign(new Error("Can't reach database server"), { code: 'P1001' });
    mockPrisma.bannedIP.findMany.mockRejectedValueOnce(p1001Error);
    mockPrisma.iPRateLimit.findMany.mockRejectedValueOnce(p1001Error);

    expect(await isIPBanned('198.51.100.80')).toBe(false);
    expect(await getIPRateLimit('198.51.100.80')).toBeNull();
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);

    // 退避期内不再查库
    now += 2_000;
    expect(await isIPBanned('198.51.100.81')).toBe(false);
    expect(await getIPRateLimit('198.51.100.81')).toBeNull();
    expect(mockPrisma.bannedIP.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPRateLimit.findMany).toHaveBeenCalledTimes(1);

    consoleErrorSpy.mockRestore();
  });

  it('快照预热后 logAccess 应通过 getCachedIPRateLimit 零查库识别 maxTotal IP 并立即写库', async () => {
    __setAccessLogBatchingForTests(true);
    mockPrisma.iPRateLimit.findMany.mockResolvedValueOnce([
      {
        id: 'rl_max',
        ip: '198.51.100.90',
        maxRequests: 60,
        windowMs: 60_000,
        maxTotal: 10,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    ]);
    await getIPRateLimit('198.51.100.1'); // 用其他 IP 预热整表快照

    mockPrisma.accessLog.create.mockResolvedValueOnce({});
    mockPrisma.iPTotalAccess.upsert.mockResolvedValueOnce({});

    // 即使从未单独查询过 198.51.100.90，也应命中快照并立即写库
    await logAccess('198.51.100.90', '/api/random', 'GET', 'ua', 200, 5);
    expect(mockPrisma.accessLog.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPTotalAccess.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.iPRateLimit.findUnique).not.toHaveBeenCalled();
  });

  it('prisma 代理属性读取同步抛错（如 jsdom 浏览器 PrismaClient Proxy）时应安全 fail-open', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const originalBannedIPDescriptor = Object.getOwnPropertyDescriptor(mockPrisma, 'bannedIP');
    const originalRateLimitDescriptor = Object.getOwnPropertyDescriptor(mockPrisma, 'iPRateLimit');

    Object.defineProperty(mockPrisma, 'bannedIP', {
      configurable: true,
      get() {
        throw new Error('PrismaClient is unable to run in this browser environment');
      }
    });
    Object.defineProperty(mockPrisma, 'iPRateLimit', {
      configurable: true,
      get() {
        throw new Error('PrismaClient is unable to run in this browser environment');
      }
    });

    try {
      await expect(isIPBanned('198.51.100.200')).resolves.toBe(false);
      await expect(getIPRateLimit('198.51.100.200')).resolves.toBeNull();
    } finally {
      if (originalBannedIPDescriptor) {
        Object.defineProperty(mockPrisma, 'bannedIP', originalBannedIPDescriptor);
      }
      if (originalRateLimitDescriptor) {
        Object.defineProperty(mockPrisma, 'iPRateLimit', originalRateLimitDescriptor);
      }
      consoleErrorSpy.mockRestore();
    }
  });
});
