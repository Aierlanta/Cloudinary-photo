jest.mock('next/server', () => {
  const G: any = typeof globalThis !== 'undefined' ? globalThis : global;
  const BaseResponse: any = G.Response || class {
    status: number;
    headers: any;
    private body: any;
    constructor(body?: any, init?: any) {
      this.status = init?.status ?? 200;
      this.headers = new Map(Object.entries(init?.headers || {}));
      this.body = body;
    }
    async json() {
      return typeof this.body === 'string' ? JSON.parse(this.body) : this.body;
    }
  };
  return {
    NextRequest: class {},
    NextResponse: {
      json: (data: any, init?: any) => new BaseResponse(JSON.stringify(data), {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) }
      })
    }
  };
});

jest.mock('@/lib/prisma', () => ({
  prisma: {
    bannedIP: { findUnique: jest.fn(), deleteMany: jest.fn() },
    iPRateLimit: { findUnique: jest.fn() },
    iPTotalAccess: { findUnique: jest.fn() },
    securityConfig: { upsert: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    iPWhitelistEntry: { findMany: jest.fn() },
    accessLog: { groupBy: jest.fn(), create: jest.fn() }
  }
}));

jest.mock('@/lib/access-tracking', () => ({
  logAccess: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('@/lib/database', () => ({
  databaseService: {
    checkConnection: jest.fn(),
    getAPIConfig: jest.fn(),
    getStats: jest.fn(),
    getDatabaseVersion: jest.fn(),
    getLogStats: jest.fn()
  }
}));

jest.mock('@/lib/storage', () => ({
  isStorageEnabled: jest.fn().mockReturnValue(false),
  StorageProvider: { CLOUDINARY: 'cloudinary' }
}));

import { prisma } from '@/lib/prisma';
import { databaseService } from '@/lib/database';
import { clearRiskControlCache } from '@/lib/risk-control';
import { clearRateLimitStore } from '@/lib/security';
import { clearIPManagementCache } from '@/lib/ip-management';
import { GET } from '../route';

describe('GET /api/status degraded behavior when DB is unreachable', () => {
  const mockPrisma = prisma as any;
  const mockDb = databaseService as any;

  beforeEach(() => {
    jest.clearAllMocks();
    clearRiskControlCache();
    clearRateLimitStore();
    clearIPManagementCache();
  });

  it('returns 503 degraded payload instead of 500 when Prisma throws auth/connection error', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const dbError = new Error('Authentication failed against database server');
    dbError.name = 'PrismaClientInitializationError';

    mockPrisma.bannedIP.findUnique.mockRejectedValue(dbError);
    mockPrisma.iPRateLimit.findUnique.mockRejectedValue(dbError);
    mockPrisma.securityConfig.upsert.mockRejectedValue(dbError);
    mockPrisma.iPWhitelistEntry.findMany.mockRejectedValue(dbError);

    mockDb.checkConnection.mockResolvedValue(false);
    mockDb.getAPIConfig.mockRejectedValue(dbError);
    mockDb.getStats.mockRejectedValue(dbError);

    const request = {
      method: 'GET',
      nextUrl: {
        protocol: 'http:',
        host: '127.0.0.1:3099',
        pathname: '/api/status',
        search: '?mode=summary',
        searchParams: new URLSearchParams('mode=summary')
      },
      headers: new Map([['x-forwarded-for', '198.51.100.10']])
    } as any;

    try {
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.success).toBe(true);
      expect(body.data.status).toBe('down');
      expect(body.data.services.database.healthy).toBe(false);
      expect(body.data.stats).toEqual({ totalImages: 0, totalGroups: 0 });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
