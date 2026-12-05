/**
 * 备份历史查询路由单元测试
 */

jest.mock('next/server', () => {
  class MockResponse {
    status: number;
    headers: Map<string, string>;
    private body: any;
    constructor(body?: any, init?: any) {
      this.status = init?.status ?? 200;
      this.headers = new Map(Object.entries(init?.headers || {}));
      this.body = body;
    }
    async json() {
      return typeof this.body === 'string' ? JSON.parse(this.body) : this.body;
    }
    async text() {
      return typeof this.body === 'string' ? this.body : JSON.stringify(this.body);
    }
  }
  return {
    NextRequest: jest.fn(),
    NextResponse: Object.assign(MockResponse, {
      json: (data: any, init?: any) => new MockResponse(JSON.stringify(data), init)
    })
  };
});

jest.mock('@/lib/auth', () => ({
  withAdminAuth: (handler: any) => handler
}));

jest.mock('@/lib/security', () => ({
  withSecurity: () => (handler: any) => handler
}));

jest.mock('@/lib/error-handler', () => ({
  withErrorHandler: (handler: any) => handler
}));

jest.mock('@/lib/database', () => ({
  databaseService: {
    getLogs: jest.fn()
  }
}));

import { GET } from '../route';
import { databaseService } from '@/lib/database';

describe('GET /api/admin/backup/history', () => {
  const mockGetLogs = databaseService.getLogs as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('应按 type="backup_operation" 查询并使用 logs.total 作为分页总数', async () => {
    mockGetLogs.mockResolvedValueOnce({
      data: [
        {
          id: 'log_1',
          timestamp: new Date('2026-12-01T00:00:00Z'),
          level: 1,
          message: '数据库备份成功',
          context: {
            type: 'backup_operation',
            success: true,
            error: null,
            result: {
              snapshotId: 'snap_123',
              durationMs: 250,
              failedTables: []
            }
          }
        }
      ],
      total: 42,
      page: 2,
      limit: 10,
      totalPages: 5,
      hasNext: true,
      hasPrev: true
    });

    const req = {
      url: 'http://localhost:3000/api/admin/backup/history?page=2&limit=10',
      headers: new Map()
    } as any;

    const response = await GET(req);
    expect(response.status).toBe(200);
    expect(mockGetLogs).toHaveBeenCalledWith({
      page: 2,
      limit: 10,
      level: undefined,
      type: 'backup_operation'
    });

    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.history).toHaveLength(1);
    expect(body.data.history[0].snapshotId).toBe('snap_123');
    expect(body.data.pagination).toEqual({
      page: 2,
      limit: 10,
      total: 42,
      totalPages: 5
    });
  });
});
