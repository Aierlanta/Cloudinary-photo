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
  getIPRateLimit,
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
