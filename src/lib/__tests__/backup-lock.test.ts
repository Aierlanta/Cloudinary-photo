/**
 * @jest-environment node
 */
// BackupService 并发锁、交互式事务重命名与确定性 ORDER BY 单元测试

const mockMainTx = {
  $executeRawUnsafe: jest.fn().mockResolvedValue(0)
};

const mockMain = {
  $queryRaw: jest.fn(),
  $queryRawUnsafe: jest.fn(),
  $executeRaw: jest.fn().mockResolvedValue(0),
  $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  $transaction: jest.fn(async (fn: any) => fn(mockMainTx)),
  $connect: jest.fn().mockResolvedValue(undefined),
  $disconnect: jest.fn().mockResolvedValue(undefined),
  aPIConfig: {
    findUnique: jest.fn().mockResolvedValue(null),
    upsert: jest.fn().mockResolvedValue({})
  },
  systemLog: {
    create: jest.fn().mockResolvedValue({})
  }
};

const mockBackup = {
  $queryRaw: jest.fn(),
  $queryRawUnsafe: jest.fn(),
  $executeRaw: jest.fn().mockResolvedValue(0),
  $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  $transaction: jest.fn((items: Promise<unknown>[]) => Promise.all(items)),
  $connect: jest.fn().mockResolvedValue(undefined),
  $disconnect: jest.fn().mockResolvedValue(undefined)
};

jest.mock('../prisma', () => ({
  prisma: mockMain
}));

jest.mock('@prisma/client', () => {
  const ctor = jest
    .fn()
    .mockImplementationOnce(() => mockMain)
    .mockImplementationOnce(() => mockBackup);

  const sqlTag = (strings: TemplateStringsArray, ...values: any[]) =>
    strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');

  return {
    PrismaClient: ctor,
    Prisma: {
      sql: sqlTag,
      raw: (v: string) => v,
      join: (items: any[], sep = ',') => items.map(String).join(sep)
    }
  };
});

process.env.DATABASE_URL = 'mysql://test:test@localhost:3306/main_db';
process.env.BACKUP_DATABASE_URL = 'mysql://test:test@localhost:3306/backup_db';

describe('BackupService restore lock, pinned transaction & deterministic ORDER BY', () => {
  let service: any;

  beforeAll(async () => {
    const mod = await import('../backup');
    service = mod.BackupService.getInstance();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockMain.$transaction.mockImplementation(async (fn: any) => fn(mockMainTx));
    mockMainTx.$executeRawUnsafe.mockResolvedValue(0);
    mockBackup.$executeRawUnsafe.mockResolvedValue(0);
    mockBackup.$executeRaw.mockResolvedValue(0);
  });

  it('restoreFromBackup 在分布式锁被其他任务持有时应安全跳过', async () => {
    mockBackup.$queryRaw.mockImplementation((sql: string) => {
      if (String(sql).includes('SELECT owner')) {
        return Promise.resolve([{ owner: 'snap_other_owner', expiresAt: new Date(Date.now() + 60_000) }]);
      }
      return Promise.resolve([]);
    });

    const result = await service.restoreFromBackup();
    expect(result.status).toBe('skipped');
    expect(result.success).toBe(false);
    expect(mockMain.$transaction).not.toHaveBeenCalled();
  });

  it('restoreFromBackup 应在单条交互式事务内执行 FK 开关与 RENAME，并按主键 ORDER BY 分页复制', async () => {
    let lockOwner = '';
    mockBackup.$executeRaw.mockImplementation((sql: string) => {
      const m = String(sql).match(/VALUES\s*\(\s*backup,\s*(restore_[^,\s]+)/);
      if (m) lockOwner = m[1];
      return Promise.resolve(0);
    });
    mockBackup.$queryRaw.mockImplementation((sql: string) => {
      if (String(sql).includes('SELECT owner')) {
        return Promise.resolve([{ owner: lockOwner, expiresAt: new Date(Date.now() + 60_000) }]);
      }
      return Promise.resolve([
        {
          snapshotId: 'snap_ok',
          sourceTableName: 'images',
          backupTableName: '__bk_ok_0',
          rowCount: 1,
          schemaHash: 'h',
          createTableSql: 'CREATE TABLE `images` (`id` varchar(191) NOT NULL, PRIMARY KEY (`id`))',
          status: 'completed',
          error: null
        }
      ]);
    });
    mockBackup.$queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql.includes('FROM `_backup_snapshots`')) {
        return Promise.resolve([{
          id: 'snap_ok',
          status: 'completed',
          isActive: true,
          startedAt: new Date(),
          completedAt: new Date(),
          tableCount: 1,
          totalRows: 1,
          error: null,
          metadata: null
        }]);
      }
      if (sql.includes('COUNT(*) as count FROM `__bk_ok_0`')) {
        return Promise.resolve([{ count: 1 }]);
      }
      if (sql.startsWith('SELECT * FROM `__bk_ok_0`')) {
        return Promise.resolve([{ id: 'img_000001' }]);
      }
      return Promise.resolve([]);
    });
    mockMain.$queryRaw.mockResolvedValue([{ TABLE_NAME: 'images' }]);

    const result = await service.restoreFromBackup();
    expect(result.success).toBe(true);

    // 验证使用主键 ORDER BY 确定性分页读取
    const selectCall = mockBackup.$queryRawUnsafe.mock.calls.find(
      (c: any[]) => typeof c[0] === 'string' && c[0].startsWith('SELECT * FROM `__bk_ok_0`')
    );
    expect(selectCall?.[0]).toContain('ORDER BY `id` ASC');

    // 验证 SET FOREIGN_KEY_CHECKS=0 / RENAME TABLE / SET FOREIGN_KEY_CHECKS=1 在同一交互式事务内执行
    expect(mockMain.$transaction).toHaveBeenCalledTimes(1);
    const txCalls = mockMainTx.$executeRawUnsafe.mock.calls.map((c: any[]) => c[0]);
    expect(txCalls[0]).toBe('SET FOREIGN_KEY_CHECKS = 0;');
    expect(txCalls[1]).toContain('RENAME TABLE');
    expect(txCalls[2]).toBe('SET FOREIGN_KEY_CHECKS = 1;');
  });
});
