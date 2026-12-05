/**
 * @jest-environment node
 */

jest.mock('@/lib/auth', () => ({
  withAdminAuth: (handler: any) => handler
}));

jest.mock('@/lib/security', () => ({
  withSecurity: jest.fn(() => (handler: any) => handler)
}));

jest.mock('@/lib/error-handler', () => ({
  withErrorHandler: (handler: any) => handler
}));

jest.mock('@/lib/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  }
}));

const mockUploadImage = jest.fn();
const mockValidateAtLeastOneEnabled = jest.fn();
jest.mock('@/lib/storage', () => ({
  getDefaultStorageManager: jest.fn(() => ({
    uploadImage: mockUploadImage
  })),
  validateAtLeastOneEnabled: (...args: any[]) => mockValidateAtLeastOneEnabled(...args)
}));

const mockGetStorageConfig = jest.fn();
const mockSaveImageWithStorage = jest.fn();
const mockGetImagesWithStorage = jest.fn();
const mockGetStorageStats = jest.fn();
jest.mock('@/lib/database/storage', () => ({
  storageDatabaseService: {
    getStorageConfig: (...args: any[]) => mockGetStorageConfig(...args),
    saveImageWithStorage: (...args: any[]) => mockSaveImageWithStorage(...args),
    getImagesWithStorage: (...args: any[]) => mockGetImagesWithStorage(...args),
    getStorageStats: (...args: any[]) => mockGetStorageStats(...args)
  }
}));

jest.mock('@/lib/image-utils', () => ({
  applyProxyToImageUrl: (img: any) => img
}));

jest.mock('@/lib/swarm-node', () => ({
  getCurrentNode: jest.fn(() => ({ id: 'node-1', name: 'Node 1' }))
}));

import { POST, GET } from '@/app/api/admin/images/multi-storage/route';
import { withSecurity } from '@/lib/security';
import { StorageProvider } from '@/lib/storage/base';

const capturedSecurityOptions = (withSecurity as jest.Mock).mock.calls.map((call) => call[0]);

function createUploadRequest(): any {
  const file = {
    name: 'sample.jpg',
    size: 1024,
    type: 'image/jpeg'
  };
  const fields = new Map<string, any>([
    ['file', file],
    ['title', 'Test Photo'],
    ['description', 'Failover test'],
    ['groupId', 'grp_000001'],
    ['tags', 'nature, test']
  ]);

  return {
    method: 'POST',
    url: 'http://localhost/api/admin/images/multi-storage',
    formData: jest.fn().mockResolvedValue({
      get: (key: string) => fields.get(key) ?? null
    })
  };
}

describe('/api/admin/images/multi-storage route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockValidateAtLeastOneEnabled.mockReturnValue(undefined);
    mockSaveImageWithStorage.mockImplementation(async (data: any) => ({
      id: 'img_000001',
      url: data.url,
      publicId: data.publicId,
      title: data.title,
      description: data.description,
      tags: JSON.stringify(data.tags || []),
      groupId: data.groupId,
      uploadedAt: new Date('2026-01-01T00:00:00Z'),
      primaryProvider: data.primaryProvider,
      backupProvider: data.backupProvider,
      ownerNodeId: data.ownerNodeId,
      storageRecords: []
    }));
  });

  it('GET 端点应使用 admin 限流配置并正常返回多图床列表', async () => {
    const getConfig = capturedSecurityOptions.find((opt) => opt?.allowedMethods?.includes('GET'));
    expect(getConfig?.rateLimit).toBe('admin');

    mockGetImagesWithStorage.mockResolvedValue({
      images: [],
      page: 1,
      limit: 20,
      total: 0
    });
    mockGetStorageStats.mockResolvedValue({ total: 0 });

    const response = await GET({
      method: 'GET',
      url: 'http://localhost/api/admin/images/multi-storage?page=1&limit=20'
    } as any);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.pagination.total).toBe(0);
  });

  it('故障转移到 Telegram 时应保留 storageResults 与 Telegram 元数据，且 backupProvider 为 undefined', async () => {
    const telegramBackupResult = {
      id: 'tg_msg_1',
      publicId: 'tg_file_123',
      url: '/api/telegram/image?file_id=tg_file_123',
      width: 1920,
      height: 1080,
      metadata: {
        telegramFileId: 'AgACAgUAAxkBAA1',
        telegramFilePath: 'photos/file_1.jpg',
        telegramBotToken: 'bot-token-secret',
        telegramBotId: 'bot-primary'
      }
    };

    mockUploadImage.mockResolvedValue({
      success: true,
      primaryResult: undefined,
      backupResult: telegramBackupResult,
      provider: StorageProvider.TELEGRAM,
      failedOver: true,
      metadata: { uploadTime: 120 }
    });

    const response = await POST(createUploadRequest());
    expect(response.status).toBe(201);

    expect(mockGetStorageConfig).not.toHaveBeenCalled();
    expect(mockSaveImageWithStorage).toHaveBeenCalledTimes(1);
    const savedArg = mockSaveImageWithStorage.mock.calls[0][0];
    expect(savedArg.primaryProvider).toBe(StorageProvider.TELEGRAM);
    expect(savedArg.backupProvider).toBeUndefined();
    expect(savedArg.publicId).toBe('tg_file_123');
    expect(savedArg.url).toBe('/api/telegram/image?file_id=tg_file_123');
    expect(savedArg.storageResults).toEqual([
      {
        provider: StorageProvider.TELEGRAM,
        result: telegramBackupResult
      }
    ]);
  });

  it('主备双写成功时应仅查询一次存储配置并同时保存主备 storageResults', async () => {
    const primaryResult = {
      id: 'cld_1',
      publicId: 'random-image-api/sample',
      url: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
      width: 800,
      height: 600
    };
    const backupResult = {
      id: 'tg_2',
      publicId: 'tg_file_456',
      url: '/api/telegram/image?file_id=tg_file_456',
      width: 800,
      height: 600,
      metadata: {
        telegramFileId: 'AgACAgUAAxkBAA2'
      }
    };

    mockUploadImage.mockResolvedValue({
      success: true,
      primaryResult,
      backupResult,
      provider: StorageProvider.CLOUDINARY,
      failedOver: false,
      metadata: { uploadTime: 210 }
    });
    mockGetStorageConfig.mockResolvedValue({
      primaryProvider: StorageProvider.CLOUDINARY,
      backupProvider: StorageProvider.TELEGRAM
    });

    const response = await POST(createUploadRequest());
    expect(response.status).toBe(201);

    expect(mockGetStorageConfig).toHaveBeenCalledTimes(1);
    const savedArg = mockSaveImageWithStorage.mock.calls[0][0];
    expect(savedArg.primaryProvider).toBe(StorageProvider.CLOUDINARY);
    expect(savedArg.backupProvider).toBe(StorageProvider.TELEGRAM);
    expect(savedArg.storageResults).toEqual([
      { provider: StorageProvider.CLOUDINARY, result: primaryResult },
      { provider: StorageProvider.TELEGRAM, result: backupResult }
    ]);
  });
});
