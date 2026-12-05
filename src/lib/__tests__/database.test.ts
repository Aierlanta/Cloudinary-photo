/**
 * 数据库服务单元测试
 */

import { DatabaseService } from '../database';
import { Image, Group, APIConfig } from '@/types/models';
import { DatabaseError, NotFoundError } from '@/types/errors';

jest.mock('../swarm-node', () => ({
  getCurrentNode: jest.fn(() => ({
    id: 'local',
    name: '当前节点',
    baseUrl: 'http://localhost:3000'
  }))
}));

// Mock Prisma Client
jest.mock('@prisma/client', () => {
  const mockPrisma = {
    image: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
    },
    group: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
    },
    aPIConfig: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
    systemLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn(),
      count: jest.fn()
    },
    swarmConfig: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    counter: {
      findUnique: jest.fn(),
      create: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $disconnect: jest.fn(),
    $transaction: jest.fn(),
  };

  mockPrisma.$transaction.mockImplementation(async (handler) => handler(mockPrisma));

  return {
    PrismaClient: jest.fn().mockImplementation(() => mockPrisma),
  };
});

// 获取mock实例
const { PrismaClient } = require('@prisma/client');
const mockPrisma = new PrismaClient();

function createRandomImageRow(overrides: Record<string, any> = {}) {
  return {
    id: 'img_test',
    url: 'https://example.com/test.jpg',
    publicId: 'test',
    title: null,
    description: null,
    tags: null,
    width: null,
    height: null,
    orientation: null,
    groupId: null,
    uploadedAt: new Date('2026-05-15T00:00:00.000Z'),
    primaryProvider: 'cloudinary',
    backupProvider: null,
    ownerNodeId: null,
    telegramFileId: null,
    telegramThumbnailFileId: null,
    telegramFilePath: null,
    telegramThumbnailPath: null,
    telegramBotToken: null,
    storageMetadata: null,
    ...overrides
  };
}

describe('DatabaseService', () => {
  let databaseService: DatabaseService;

  beforeEach(() => {
    // 重置所有mock
    jest.clearAllMocks();

    // 创建新的数据库服务实例
    databaseService = new DatabaseService();
    mockPrisma.$transaction.mockImplementation(async (handler: any) => handler(mockPrisma));
    mockPrisma.$queryRaw.mockReset();

    mockPrisma.systemLog.create.mockResolvedValue({});
    mockPrisma.swarmConfig.findUnique.mockResolvedValue({
      id: 'default',
      uploadStrategy: 'manual',
      providerDeliveryPolicy: JSON.stringify({
        cloudinary: { mode: 'owner-node', warnOnDisable: true },
        tgstate: { mode: 'existing-chain' },
        telegram: { mode: 'existing-chain' },
        custom: { mode: 'existing-chain' }
      }),
      previewDeliveryEnabled: true,
      cloudinaryNodeDeliveryRequired: true,
      updatedAt: new Date()
    });
    mockPrisma.swarmConfig.upsert.mockResolvedValue({});
  });

  describe('初始化', () => {
    it('应该正确初始化数据库', async () => {
      mockPrisma.image.findMany.mockResolvedValue([]);
      mockPrisma.group.findMany.mockResolvedValue([]);
      mockPrisma.counter.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      mockPrisma.counter.create
        .mockResolvedValueOnce({ id: 'image_counter', value: 0 })
        .mockResolvedValueOnce({ id: 'groupId', value: 0 });

      // 模拟API配置不存在
      mockPrisma.aPIConfig.findUnique.mockResolvedValue(null);
      mockPrisma.aPIConfig.upsert.mockResolvedValue({
        id: 'default',
        isEnabled: true,
        defaultScope: 'all',
        defaultGroups: '[]',
        allowedParameters: '[]',
        enableDirectResponse: false,
        apiKeyEnabled: false,
        apiKey: null,
        updatedAt: new Date()
      });

      await databaseService.initialize();

      expect(mockPrisma.counter.findUnique).toHaveBeenNthCalledWith(1, {
        where: { id: 'image_counter' }
      });
      expect(mockPrisma.counter.findUnique).toHaveBeenNthCalledWith(2, {
        where: { id: 'groupId' }
      });

      expect(mockPrisma.counter.create).toHaveBeenNthCalledWith(1, {
        data: { id: 'image_counter', value: 0 }
      });
      expect(mockPrisma.counter.create).toHaveBeenNthCalledWith(2, {
        data: { id: 'groupId', value: 0 }
      });

      expect(mockPrisma.aPIConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            allowedParameters: JSON.stringify({
              version: 5,
              items: [],
              responseParams: {
                format: {
                  enabled: false,
                  allowedValues: ['jpeg', 'webp']
                },
                quality: {
                  enabled: false
                },
                defaultWebpDelivery: {
                  random: false,
                  response: false
                }
              },
              selectionParams: {
                timeWeighting: {
                  enabled: false
                }
              },
              nodeProviderAvailability: {},
              cloudinaryUsageThreshold: {
                enabled: false,
                nodes: {}
              }
            }),
            enableDirectResponse: false,
            apiKeyEnabled: false,
            apiKey: undefined
          }),
          create: expect.objectContaining({
            allowedParameters: JSON.stringify({
              version: 5,
              items: [],
              responseParams: {
                format: {
                  enabled: false,
                  allowedValues: ['jpeg', 'webp']
                },
                quality: {
                  enabled: false
                },
                defaultWebpDelivery: {
                  random: false,
                  response: false
                }
              },
              selectionParams: {
                timeWeighting: {
                  enabled: false
                }
              },
              nodeProviderAvailability: {},
              cloudinaryUsageThreshold: {
                enabled: false,
                nodes: {}
              }
            }),
            enableDirectResponse: false,
            apiKeyEnabled: false,
            apiKey: undefined
          })
        })
      );
    });
  });

  describe('图片操作', () => {
    it('应该正确保存图片', async () => {
      const imageData = {
        url: 'https://example.com/image.jpg',
        publicId: 'test_image',
        title: '测试图片',
        description: '这是一个测试图片',
        tags: ['test', 'image'],
        groupId: 'grp_000001',
        primaryProvider: 'cloudinary',
        backupProvider: 'tgstate'
      };

      // 模拟计数器更新
      mockPrisma.counter.update.mockResolvedValue({ id: 'image_counter', value: 1 });

      // 模拟图片创建
      const mockImage = {
        id: 'img_000001',
        url: imageData.url,
        publicId: imageData.publicId,
        title: imageData.title,
        description: imageData.description,
        tags: JSON.stringify(imageData.tags),
        groupId: imageData.groupId,
        primaryProvider: imageData.primaryProvider,
        backupProvider: imageData.backupProvider,
        ownerNodeId: 'local',
        uploadedAt: new Date(),
        group: { id: 'grp_000001', name: '测试分组' }
      };
      mockPrisma.image.create.mockResolvedValue(mockImage);

      // 模拟分组更新
      mockPrisma.group.update.mockResolvedValue({});

      const result = await databaseService.saveImage(imageData);

      expect(mockPrisma.counter.update).toHaveBeenCalledWith({
        where: { id: 'image_counter' },
        data: { value: { increment: 1 } }
      });

      expect(mockPrisma.image.create).toHaveBeenCalledWith({
        data: {
          id: 'img_000001',
          url: imageData.url,
          publicId: imageData.publicId,
          width: null,
          height: null,
          orientation: null,
          title: imageData.title,
          description: imageData.description,
          tags: JSON.stringify(imageData.tags),
          groupId: imageData.groupId,
          primaryProvider: imageData.primaryProvider,
          backupProvider: imageData.backupProvider,
          ownerNodeId: 'local'
        },
        include: { group: true }
      });

      expect(mockPrisma.group.update).toHaveBeenCalledWith({
        where: { id: imageData.groupId },
        data: { imageCount: { increment: 1 } }
      });

      expect(result).toMatchObject({
        id: 'img_000001',
        url: imageData.url,
        publicId: imageData.publicId,
        title: imageData.title,
        description: imageData.description,
        tags: imageData.tags,
        groupId: imageData.groupId,
        uploadedAt: expect.any(Date),
        ownerNodeId: 'local'
      });
    });

    it('应该正确获取图片', async () => {
      const mockImage = {
        id: 'img_000001',
        url: 'https://example.com/image.jpg',
        publicId: 'test_image',
        title: '测试图片',
        description: '这是一个测试图片',
        tags: '["test","image"]',
        groupId: 'grp_000001',
        uploadedAt: new Date(),
        primaryProvider: 'cloudinary',
        backupProvider: 'tgstate',
        group: { id: 'grp_000001', name: '测试分组' }
      };

      mockPrisma.image.findUnique.mockResolvedValue(mockImage);

      const result = await databaseService.getImage('img_000001');

      expect(mockPrisma.image.findUnique).toHaveBeenCalledWith({
        where: { id: 'img_000001' },
        include: { group: true }
      });

      expect(result).toMatchObject({
        id: 'img_000001',
        url: 'https://example.com/image.jpg',
        publicId: 'test_image',
        title: '测试图片',
        description: '这是一个测试图片',
        tags: ['test', 'image'],
        groupId: 'grp_000001',
        uploadedAt: expect.any(Date),
        primaryProvider: 'cloudinary',
        backupProvider: 'tgstate'
      });
    });

    it('应该在图片不存在时返回null', async () => {
      mockPrisma.image.findUnique.mockResolvedValue(null);

      const result = await databaseService.getImage('nonexistent');

      expect(result).toBeNull();
    });

    it('应该按时间窗口权重选择窗口内图片（候选ID池 + PK回表）', async () => {
      const start = new Date('2026-05-01T00:00:00.000Z');
      const end = new Date('2026-05-31T23:59:59.000Z');
      const insideRow = createRandomImageRow({
        id: 'img_weighted',
        url: 'https://example.com/weighted.jpg',
        publicId: 'weighted',
        uploadedAt: new Date('2026-05-15T00:00:00.000Z')
      });

      mockPrisma.image.count.mockResolvedValueOnce(3);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_in_1', uploadedAt: new Date('2026-05-10T00:00:00.000Z') },
        { id: 'img_weighted', uploadedAt: new Date('2026-05-15T00:00:00.000Z') },
        { id: 'img_out_1', uploadedAt: new Date('2026-04-15T00:00:00.000Z') }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(insideRow);
      const randomSpy = jest.spyOn(Math, 'random')
        .mockReturnValueOnce(0.2)
        .mockReturnValueOnce(0.6);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        timeWeighting: {
          start,
          end,
          weight: 5,
          source: 'fixed',
          cacheKey: 'fixed:test'
        }
      });

      expect(mockPrisma.image.findMany).toHaveBeenCalledWith({
        where: {},
        select: { id: true, uploadedAt: true }
      });
      expect(mockPrisma.image.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'img_weighted' }
      }));
      expect(result).toMatchObject({
        images: [
          {
            id: 'img_weighted',
            publicId: 'weighted'
          }
        ],
        queryCount: 3,
        candidateCount: 3
      });

      // 第二次请求应命中内存候选 ID 池，仅 1 次主键 findUnique，不再 count/findMany
      mockPrisma.image.findUnique.mockResolvedValueOnce(insideRow);
      randomSpy.mockReturnValueOnce(0.1).mockReturnValueOnce(0.6);
      const cachedResult = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        timeWeighting: {
          start,
          end,
          weight: 5,
          source: 'fixed',
          cacheKey: 'fixed:test'
        }
      });
      expect(mockPrisma.image.count).toHaveBeenCalledTimes(1);
      expect(mockPrisma.image.findMany).toHaveBeenCalledTimes(1);
      expect(cachedResult.queryCount).toBe(1);

      randomSpy.mockRestore();
    });

    it('应该按时间窗口权重选择窗口外图片', async () => {
      const start = new Date('2026-05-01T00:00:00.000Z');
      const end = new Date('2026-05-31T23:59:59.000Z');
      const outsideRow = createRandomImageRow({
        id: 'img_outside_weighted',
        publicId: 'outside_weighted',
        uploadedAt: new Date('2026-04-15T00:00:00.000Z')
      });

      mockPrisma.image.count.mockResolvedValueOnce(3);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_in_1', uploadedAt: new Date('2026-05-10T00:00:00.000Z') },
        { id: 'img_outside_weighted', uploadedAt: new Date('2026-04-15T00:00:00.000Z') },
        { id: 'img_out_2', uploadedAt: new Date('2026-04-20T00:00:00.000Z') }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(outsideRow);
      // inside=1 * weight=5 => 5, outside=2 => total=7; 0.85 * 7 = 5.95 >= 5 => outside[0]
      const randomSpy = jest.spyOn(Math, 'random')
        .mockReturnValueOnce(0.85)
        .mockReturnValueOnce(0.1);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        timeWeighting: {
          start,
          end,
          weight: 5,
          source: 'fixed',
          cacheKey: 'fixed:test'
        }
      });

      expect(mockPrisma.image.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'img_outside_weighted' }
      }));
      expect(result).toMatchObject({
        images: [
          {
            id: 'img_outside_weighted',
            publicId: 'outside_weighted'
          }
        ],
        queryCount: 3,
        candidateCount: 3
      });

      randomSpy.mockRestore();
    });

    it('时间窗口外为空时应只从窗口内选择', async () => {
      const start = new Date('2026-05-01T00:00:00.000Z');
      const end = new Date('2026-05-31T23:59:59.000Z');
      const insideRow = createRandomImageRow({
        id: 'img_inside_only',
        publicId: 'inside_only',
        uploadedAt: new Date('2026-05-15T00:00:00.000Z')
      });

      mockPrisma.image.count.mockResolvedValueOnce(2);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_in_a', uploadedAt: new Date('2026-05-10T00:00:00.000Z') },
        { id: 'img_inside_only', uploadedAt: new Date('2026-05-15T00:00:00.000Z') }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(insideRow);
      const randomSpy = jest.spyOn(Math, 'random')
        .mockReturnValueOnce(0.99)
        .mockReturnValueOnce(0.5);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        timeWeighting: {
          start,
          end,
          weight: 5,
          source: 'fixed',
          cacheKey: 'fixed:test'
        }
      });

      expect(mockPrisma.image.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'img_inside_only' }
      }));
      expect(result.images[0]).toMatchObject({
        id: 'img_inside_only',
        publicId: 'inside_only'
      });

      randomSpy.mockRestore();
    });

    it('时间窗口内为空时应只从窗口外选择', async () => {
      const start = new Date('2026-05-01T00:00:00.000Z');
      const end = new Date('2026-05-31T23:59:59.000Z');
      const outsideRow = createRandomImageRow({
        id: 'img_outside_only',
        publicId: 'outside_only',
        uploadedAt: new Date('2026-06-15T00:00:00.000Z')
      });

      mockPrisma.image.count.mockResolvedValueOnce(3);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_o1', uploadedAt: new Date('2026-06-10T00:00:00.000Z') },
        { id: 'img_o2', uploadedAt: new Date('2026-06-12T00:00:00.000Z') },
        { id: 'img_outside_only', uploadedAt: new Date('2026-06-15T00:00:00.000Z') }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(outsideRow);
      const randomSpy = jest.spyOn(Math, 'random')
        .mockReturnValueOnce(0.01)
        .mockReturnValueOnce(0.7);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        timeWeighting: {
          start,
          end,
          weight: 5,
          source: 'fixed',
          cacheKey: 'fixed:test'
        }
      });

      expect(mockPrisma.image.findUnique).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'img_outside_only' }
      }));
      expect(result.images[0]).toMatchObject({
        id: 'img_outside_only',
        publicId: 'outside_only'
      });

      randomSpy.mockRestore();
    });

    it('超大候选池（>50000）应自动降级为 deferred-join 覆盖索引 OFFSET 抽样', async () => {
      const row = createRandomImageRow({
        id: 'img_huge_pool',
        publicId: 'huge_pool'
      });

      mockPrisma.image.count
        .mockResolvedValueOnce(60000)
        .mockResolvedValueOnce(60000);
      mockPrisma.image.findMany.mockResolvedValueOnce([{ id: 'img_huge_pool' }]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(row);
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValueOnce(0.5);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true
      });

      expect(mockPrisma.image.findMany).toHaveBeenCalledWith(expect.objectContaining({
        select: { id: true },
        skip: 30000,
        take: 1
      }));
      expect(result.images[0]).toMatchObject({
        id: 'img_huge_pool',
        publicId: 'huge_pool'
      });

      randomSpy.mockRestore();
    });

    it('写入或失效缓存后应清空随机候选 ID 池', async () => {
      const row1 = createRandomImageRow({ id: 'img_pool_1', publicId: 'pool_1' });
      const row2 = createRandomImageRow({ id: 'img_pool_2', publicId: 'pool_2' });

      mockPrisma.image.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      mockPrisma.image.findMany
        .mockResolvedValueOnce([{ id: 'img_pool_1', uploadedAt: new Date() }])
        .mockResolvedValueOnce([
          { id: 'img_pool_1', uploadedAt: new Date() },
          { id: 'img_pool_2', uploadedAt: new Date() }
        ]);
      mockPrisma.image.findUnique
        .mockResolvedValueOnce(row1)
        .mockResolvedValueOnce(row2);

      const randomSpy = jest.spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0.9);

      const first = await databaseService.selectRandomImages({ count: 1, includeTelegram: true });
      expect(first.images[0].id).toBe('img_pool_1');

      databaseService.invalidateGroupAndStatsCache();

      const second = await databaseService.selectRandomImages({ count: 1, includeTelegram: true });
      expect(second.images[0].id).toBe('img_pool_2');
      expect(mockPrisma.image.count).toHaveBeenCalledTimes(2);

      randomSpy.mockRestore();
    });

    it('应该按节点图床禁用组合排除候选图片', async () => {
      const allowedRow = createRandomImageRow({
        id: 'img_allowed',
        publicId: 'allowed',
        ownerNodeId: 'nodeB',
        primaryProvider: 'cloudinary'
      });

      mockPrisma.image.count.mockResolvedValueOnce(1);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_allowed', uploadedAt: allowedRow.uploadedAt }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(allowedRow);
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        excludeNodeProviders: [
          { ownerNodeId: 'nodeA', provider: 'cloudinary' }
        ]
      });

      expect(mockPrisma.image.count).toHaveBeenCalledWith({
        where: {
          AND: [
            {
              OR: [
                { ownerNodeId: null },
                { ownerNodeId: { not: 'nodeA' } },
                { primaryProvider: { not: 'cloudinary' } }
              ]
            }
          ]
        }
      });
      expect(result.images[0]).toMatchObject({
        id: 'img_allowed',
        publicId: 'allowed'
      });

      randomSpy.mockRestore();
    });

    it('禁用已知节点图床时不应误杀 ownerNodeId 为空的历史图片候选', async () => {
      const nullOwnerRow = createRandomImageRow({
        id: 'img_null_owner',
        publicId: 'null_owner',
        ownerNodeId: null,
        primaryProvider: 'cloudinary'
      });

      mockPrisma.image.count.mockResolvedValueOnce(1);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_null_owner', uploadedAt: nullOwnerRow.uploadedAt }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(nullOwnerRow);
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        excludeNodeProviders: [
          { ownerNodeId: 'nodeA', provider: 'cloudinary' }
        ]
      });

      expect(mockPrisma.image.count).toHaveBeenCalledWith({
        where: {
          AND: [
            {
              OR: [
                { ownerNodeId: null },
                { ownerNodeId: { not: 'nodeA' } },
                { primaryProvider: { not: 'cloudinary' } }
              ]
            }
          ]
        }
      });
      expect(result.images[0]).toMatchObject({
        id: 'img_null_owner',
        publicId: 'null_owner'
      });

      randomSpy.mockRestore();
    });

    it('禁用 unknown 节点图床时应排除 ownerNodeId 为空的图片', async () => {
      const allowedRow = createRandomImageRow({
        id: 'img_owned',
        publicId: 'owned',
        ownerNodeId: 'nodeA',
        primaryProvider: 'cloudinary'
      });

      mockPrisma.image.count.mockResolvedValueOnce(1);
      mockPrisma.image.findMany.mockResolvedValueOnce([
        { id: 'img_owned', uploadedAt: allowedRow.uploadedAt }
      ]);
      mockPrisma.image.findUnique.mockResolvedValueOnce(allowedRow);
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

      const result = await databaseService.selectRandomImages({
        count: 1,
        includeTelegram: true,
        excludeNodeProviders: [
          { ownerNodeId: 'unknown', provider: 'cloudinary' }
        ]
      });

      expect(mockPrisma.image.count).toHaveBeenCalledWith({
        where: {
          AND: [
            {
              OR: [
                { ownerNodeId: { not: null } },
                { primaryProvider: { not: 'cloudinary' } }
              ]
            }
          ]
        }
      });
      expect(result.images[0]).toMatchObject({
        id: 'img_owned',
        publicId: 'owned'
      });

      randomSpy.mockRestore();
    });

    it('搜索图片不应传入 MySQL 不支持的 mode: insensitive', async () => {
      mockPrisma.image.count.mockResolvedValueOnce(0);
      mockPrisma.image.findMany.mockResolvedValueOnce([]);

      await databaseService.getImages({ page: 1, limit: 20, search: 'Sunset' });

      expect(mockPrisma.image.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          OR: [
            { title: { contains: 'Sunset' } },
            { description: { contains: 'Sunset' } },
            { tags: { contains: 'Sunset' } }
          ]
        }
      }));
    });

    it('getSwarmConfig 应命中缓存并在 updateSwarmConfig 后失效', async () => {
      const first = await databaseService.getSwarmConfig();
      const second = await databaseService.getSwarmConfig();
      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(mockPrisma.swarmConfig.findUnique).toHaveBeenCalledTimes(1);

      await databaseService.updateSwarmConfig(first!);
      await databaseService.getSwarmConfig();
      expect(mockPrisma.swarmConfig.findUnique).toHaveBeenCalledTimes(2);
    });
  });

  describe('分组操作', () => {
    it('应该正确保存分组', async () => {
      const groupData = {
        name: '测试分组',
        description: '这是一个测试分组'
      };

      // 模拟计数器更新
      mockPrisma.counter.update.mockResolvedValue({ id: 'groupId', value: 1 });

      // 模拟分组创建
      const mockGroup = {
        id: 'grp_000001',
        name: groupData.name,
        description: groupData.description,
        imageCount: 0,
        createdAt: new Date()
      };
      mockPrisma.group.create.mockResolvedValue(mockGroup);

      const result = await databaseService.saveGroup(groupData);

      expect(mockPrisma.counter.update).toHaveBeenCalledWith({
        where: { id: 'groupId' },
        data: { value: { increment: 1 } }
      });

      expect(mockPrisma.group.create).toHaveBeenCalledWith({
        data: {
          id: 'grp_000001',
          name: groupData.name,
          description: groupData.description,
          imageCount: 0
        }
      });

      expect(result).toEqual({
        id: 'grp_000001',
        name: groupData.name,
        description: groupData.description,
        imageCount: 0,
        createdAt: expect.any(Date)
      });
    });

    it('计数器不存在时应自动初始化后再保存分组', async () => {
      const groupData = {
        name: '自动初始化分组',
        description: '首次建库后的分组'
      };

      mockPrisma.counter.update
        .mockRejectedValueOnce(new Error('Record to update not found'))
        .mockResolvedValueOnce({ id: 'groupId', value: 1 });

      mockPrisma.image.findMany.mockResolvedValue([]);
      mockPrisma.group.findMany.mockResolvedValue([]);
      mockPrisma.counter.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      mockPrisma.counter.create
        .mockResolvedValueOnce({ id: 'image_counter', value: 0 })
        .mockResolvedValueOnce({ id: 'groupId', value: 0 });
      mockPrisma.aPIConfig.findUnique.mockResolvedValue(null);
      mockPrisma.aPIConfig.upsert.mockResolvedValue({
        id: 'default',
        isEnabled: true,
        defaultScope: 'all',
        defaultGroups: '[]',
        allowedParameters: '[]',
        enableDirectResponse: false,
        apiKeyEnabled: false,
        apiKey: null,
        updatedAt: new Date()
      });
      mockPrisma.$transaction.mockImplementation(async (callback: any) => callback(mockPrisma));

      const mockGroup = {
        id: 'grp_000001',
        name: groupData.name,
        description: groupData.description,
        imageCount: 0,
        createdAt: new Date()
      };
      mockPrisma.group.create.mockResolvedValue(mockGroup);

      const result = await databaseService.saveGroup(groupData);

      expect(mockPrisma.counter.create).toHaveBeenCalledWith({
        data: { id: 'groupId', value: 0 }
      });
      expect(mockPrisma.group.create).toHaveBeenCalledWith({
        data: {
          id: 'grp_000001',
          name: groupData.name,
          description: groupData.description,
          imageCount: 0
        }
      });
      expect(result).toEqual({
        id: 'grp_000001',
        name: groupData.name,
        description: groupData.description,
        imageCount: 0,
        createdAt: expect.any(Date)
      });
    });
  });

  describe('API配置操作', () => {
    it('应该正确获取API配置', async () => {
      const mockConfig = {
        id: 'default',
        isEnabled: true,
        defaultScope: 'all',
        defaultGroups: '["grp_000001"]',
        allowedParameters: JSON.stringify({
          version: 3,
          items: [
            {
              name: 'category',
              type: 'group',
              allowedValues: ['grp_000001'],
              mappedGroups: ['grp_000001'],
              isEnabled: true
            }
          ],
          responseParams: {
            format: {
              enabled: true,
              allowedValues: ['webp']
            },
            quality: {
              enabled: true
            },
            defaultWebpDelivery: {
              random: false,
              response: false
            }
          },
          selectionParams: {
            timeWeighting: {
              enabled: true
            }
          }
        }),
        enableDirectResponse: true,
        apiKeyEnabled: true,
        apiKey: 'secret',
        updatedAt: new Date()
      };

      mockPrisma.aPIConfig.findUnique.mockResolvedValue(mockConfig);

      const result = await databaseService.getAPIConfig();

      expect(mockPrisma.aPIConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'default' }
      });

      expect(result).toEqual({
        id: 'default',
        isEnabled: true,
        defaultScope: 'all',
        defaultGroups: ['grp_000001'],
        allowedParameters: [
          {
            name: 'category',
            type: 'group',
            allowedValues: ['grp_000001'],
            mappedGroups: ['grp_000001'],
            isEnabled: true
          }
        ],
        responseParams: {
          format: {
            enabled: true,
            allowedValues: ['webp']
          },
          quality: {
            enabled: true
          },
          defaultWebpDelivery: {
            random: false,
            response: false
          }
        },
        selectionParams: {
          timeWeighting: {
            enabled: true
          }
        },
        nodeProviderAvailability: {},
        cloudinaryUsageThreshold: {
          enabled: false,
          nodes: {}
        },
        enableDirectResponse: true,
        apiKeyEnabled: true,
        apiKey: 'secret',
        updatedAt: expect.any(Date)
      });
    });

    it('应该正确解析并回传节点图床出图范围', async () => {
      const mockConfig = {
        id: 'default',
        isEnabled: true,
        defaultScope: 'all',
        defaultGroups: '[]',
        allowedParameters: JSON.stringify({
          version: 4,
          items: [],
          nodeProviderAvailability: {
            nodeA: {
              cloudinary: false
            }
          }
        }),
        enableDirectResponse: false,
        apiKeyEnabled: false,
        apiKey: null,
        updatedAt: new Date()
      };

      mockPrisma.aPIConfig.findUnique.mockResolvedValue(mockConfig);

      const result = await databaseService.getAPIConfig();

      expect(result?.nodeProviderAvailability).toEqual({
        nodeA: {
          cloudinary: false,
          tgstate: true,
          telegram: true,
          custom: true
        }
      });
    });

    it('应该在配置不存在时返回null', async () => {
      mockPrisma.aPIConfig.findUnique.mockResolvedValue(null);

      const result = await databaseService.getAPIConfig();

      expect(result).toBeNull();
    });
  });

  describe('工具方法', () => {
    it('应该正确检查数据库连接', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ '1': 1 }]);

      const result = await databaseService.checkConnection();

      expect(mockPrisma.$queryRaw).toHaveBeenCalledWith(expect.anything());
      expect(result).toBe(true);
    });

    it('应该在连接失败时返回false', async () => {
      mockPrisma.$queryRaw.mockRejectedValue(new Error('Connection failed'));

      const result = await databaseService.checkConnection();

      expect(result).toBe(false);
    });

    it('应该正确获取统计信息', async () => {
      mockPrisma.image.count.mockResolvedValue(10);
      mockPrisma.group.count.mockResolvedValue(3);

      const result = await databaseService.getStats();

      expect(result).toEqual({
        totalImages: 10,
        totalGroups: 3
      });
    });
  });
});
