/**
 * 数据库服务层实现
 * 使用Prisma和MySQL进行数据存储和管理
 */

import {
  Image,
  Group,
  APIConfig,
  PaginationOptions,
  PaginatedResult,
  ProviderDeliveryPolicy,
  SwarmConfig,
  UploadStrategy
} from '@/types/models';
import { DatabaseError, NotFoundError } from '@/types/errors';
import {
  createDefaultResponseParamsConfig,
  normalizeResponseParamsConfig
} from '@/lib/response-params';
import {
  createDefaultSelectionParamsConfig,
  normalizeSelectionParamsConfig,
  type TimeWeightingOptions
} from '@/lib/selection-params';
import {
  buildExcludeNodeProviderWhereConditions,
  createDefaultNodeProviderAvailability,
  normalizeNodeProviderAvailability,
  UNKNOWN_OWNER_NODE_ID,
  type ExcludedNodeProvider
} from '@/lib/node-provider-availability';
import {
  createDefaultCloudinaryUsageThreshold,
  normalizeCloudinaryUsageThreshold
} from '@/lib/cloudinary-usage-threshold';
import { LogLevel, LogEntry } from './logger';
import { prisma } from './prisma';
import { getCurrentNode } from './swarm-node';
import type { MetricsRecorder } from './perf';

type OrientationFilter = 'landscape' | 'portrait' | 'square';

interface CachedValue<T> {
  value: T;
  expiresAt: number;
}

interface RandomImageRow {
  id: string;
  url: string;
  publicId: string;
  title: string | null;
  description: string | null;
  tags: string | null;
  width: number | null;
  height: number | null;
  orientation: string | null;
  groupId: string | null;
  uploadedAt: Date;
  primaryProvider: string;
  backupProvider: string | null;
  ownerNodeId: string | null;
  telegramFileId: string | null;
  telegramThumbnailFileId: string | null;
  telegramFilePath: string | null;
  telegramThumbnailPath: string | null;
  telegramBotToken: string | null;
  storageMetadata: string | null;
}

const API_CONFIG_CACHE_TTL_MS = 10_000;
const GROUPS_CACHE_TTL_MS = 15_000;
const STATS_CACHE_TTL_MS = 10_000;
const SWARM_CONFIG_CACHE_TTL_MS = 20_000;
const RANDOM_POOL_CACHE_TTL_MS = 20_000;
const RANDOM_POOL_MAX_KEYS = 32;
const RANDOM_POOL_MAX_ENTRIES_PER_KEY = 50_000;
const DEFAULT_IMAGE_CATALOG_MAX_ENTRIES = 50_000;
const IMAGE_CATALOG_TTL_MS = 60_000;
const IMAGE_CATALOG_ERROR_BACKOFF_MS = 5_000;
const STRING_INTERN_POOL_MAX_ENTRIES = 4_096;

function getImageCatalogMaxEntries(): number {
  const raw = process.env.IMAGE_CATALOG_MAX_ENTRIES;
  if (raw == null || raw.trim() === '') {
    return DEFAULT_IMAGE_CATALOG_MAX_ENTRIES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_IMAGE_CATALOG_MAX_ENTRIES;
  }
  return Math.floor(parsed);
}

class StringInternPool {
  private pool = new Map<string, string>();

  constructor(private readonly maxEntries: number = STRING_INTERN_POOL_MAX_ENTRIES) {}

  intern(value?: string | null): string | null {
    if (value == null || value === '') {
      return null;
    }
    const existing = this.pool.get(value);
    if (existing !== undefined) {
      return existing;
    }
    if (this.pool.size < this.maxEntries) {
      this.pool.set(value, value);
    }
    return value;
  }

  internRequired(value: string | null | undefined, fallback: string): string {
    const normalized = value || fallback;
    const existing = this.pool.get(normalized);
    if (existing !== undefined) {
      return existing;
    }
    if (this.pool.size < this.maxEntries) {
      this.pool.set(normalized, normalized);
    }
    return normalized;
  }

  clear(): void {
    this.pool.clear();
  }
}

const CATALOG_IMAGE_SELECT = {
  id: true,
  url: true,
  publicId: true,
  orientation: true,
  groupId: true,
  uploadedAt: true,
  primaryProvider: true,
  ownerNodeId: true,
  telegramFileId: true,
  telegramFilePath: true,
  telegramBotToken: true,
  storageMetadata: true
} as const;

interface CatalogImageRow {
  id: string;
  url: string;
  publicId: string;
  orientation?: string | null;
  groupId?: string | null;
  uploadedAt?: Date | string | null;
  primaryProvider?: string | null;
  ownerNodeId?: string | null;
  telegramFileId?: string | null;
  telegramFilePath?: string | null;
  telegramBotToken?: string | null;
  storageMetadata?: string | null;
}

interface CompactImageCatalogEntry {
  id: string;
  url: string;
  publicId: string;
  orientation: string | null;
  groupId: string | null;
  uploadedAtMs: number;
  primaryProvider: string;
  ownerNodeId: string | null;
  telegramFileId: string | null;
  telegramFilePath: string | null;
  telegramBotToken: string | null;
  storageMetadata: string | null;
}

type ImageCatalogRefreshResult = 'loaded' | 'overflow' | 'fallback' | 'error';

interface RandomCandidateEntry {
  id: string;
  uploadedAtMs: number;
}

interface RandomCandidatePool {
  entries: RandomCandidateEntry[];
  expiresAt: number;
}

const RANDOM_IMAGE_SELECT = {
  id: true,
  url: true,
  publicId: true,
  title: true,
  description: true,
  tags: true,
  width: true,
  height: true,
  orientation: true,
  groupId: true,
  uploadedAt: true,
  primaryProvider: true,
  backupProvider: true,
  ownerNodeId: true,
  telegramFileId: true,
  telegramThumbnailFileId: true,
  telegramFilePath: true,
  telegramThumbnailPath: true,
  telegramBotToken: true,
  storageMetadata: true
} as const;

function normalizeOrientationValue(orientation?: string | null): Image['orientation'] {
  if (!orientation) return undefined;
  if (orientation === 'landscape' || orientation === 'portrait' || orientation === 'square') {
    return orientation;
  }
  return 'unknown';
}

function parseStoredAPIConfigPayload(raw: string | null | undefined): {
  allowedParameters: APIConfig['allowedParameters'];
  responseParams: NonNullable<APIConfig['responseParams']>;
  selectionParams: NonNullable<APIConfig['selectionParams']>;
  nodeProviderAvailability: NonNullable<APIConfig['nodeProviderAvailability']>;
  cloudinaryUsageThreshold: NonNullable<APIConfig['cloudinaryUsageThreshold']>;
} {
  const defaultResponseParams = createDefaultResponseParamsConfig();
  const defaultSelectionParams = createDefaultSelectionParamsConfig();
  const defaultNodeProviderAvailability = createDefaultNodeProviderAvailability();
  const defaultCloudinaryUsageThreshold = createDefaultCloudinaryUsageThreshold();

  if (!raw) {
    return {
      allowedParameters: [],
      responseParams: defaultResponseParams,
      selectionParams: defaultSelectionParams,
      nodeProviderAvailability: defaultNodeProviderAvailability,
      cloudinaryUsageThreshold: defaultCloudinaryUsageThreshold
    };
  }

  try {
    const parsed = JSON.parse(raw);

    if (Array.isArray(parsed)) {
      return {
        allowedParameters: parsed,
        responseParams: defaultResponseParams,
        selectionParams: defaultSelectionParams,
        nodeProviderAvailability: defaultNodeProviderAvailability,
        cloudinaryUsageThreshold: defaultCloudinaryUsageThreshold
      };
    }

    if (parsed && typeof parsed === 'object') {
      const container = parsed as {
        items?: APIConfig['allowedParameters'];
        allowedParameters?: APIConfig['allowedParameters'];
        responseParams?: APIConfig['responseParams'];
        selectionParams?: APIConfig['selectionParams'];
        nodeProviderAvailability?: APIConfig['nodeProviderAvailability'];
        cloudinaryUsageThreshold?: APIConfig['cloudinaryUsageThreshold'];
      };

      return {
        allowedParameters: Array.isArray(container.items)
          ? container.items
          : Array.isArray(container.allowedParameters)
          ? container.allowedParameters
          : [],
        responseParams: normalizeResponseParamsConfig(container.responseParams),
        selectionParams: normalizeSelectionParamsConfig(container.selectionParams),
        nodeProviderAvailability: normalizeNodeProviderAvailability(container.nodeProviderAvailability),
        cloudinaryUsageThreshold: normalizeCloudinaryUsageThreshold(container.cloudinaryUsageThreshold)
      };
    }
  } catch {
    // ignore parse errors and fall back to defaults
  }

  return {
    allowedParameters: [],
    responseParams: defaultResponseParams,
    selectionParams: defaultSelectionParams,
    nodeProviderAvailability: defaultNodeProviderAvailability,
    cloudinaryUsageThreshold: defaultCloudinaryUsageThreshold
  };
}

function stringifyStoredAPIConfigPayload(config: APIConfig): string {
  return JSON.stringify({
    version: 5,
    items: config.allowedParameters,
    responseParams: normalizeResponseParamsConfig(config.responseParams),
    selectionParams: normalizeSelectionParamsConfig(config.selectionParams),
    nodeProviderAvailability: normalizeNodeProviderAvailability(config.nodeProviderAvailability),
    cloudinaryUsageThreshold: normalizeCloudinaryUsageThreshold(config.cloudinaryUsageThreshold)
  });
}

function createDefaultProviderDeliveryPolicy(): ProviderDeliveryPolicy {
  return {
    cloudinary: { mode: 'owner-node', warnOnDisable: true },
    tgstate: { mode: 'existing-chain' },
    telegram: { mode: 'existing-chain' },
    custom: { mode: 'existing-chain' }
  };
}

function normalizeUploadStrategy(value?: string | null): UploadStrategy {
  if (value === 'manual' || value === 'round-robin' || value === 'random' || value === 'available-first') {
    return value;
  }
  return 'manual';
}

function normalizeProviderDeliveryPolicy(raw?: string | ProviderDeliveryPolicy | null): ProviderDeliveryPolicy {
  const defaults = createDefaultProviderDeliveryPolicy();
  const parsed = typeof raw === 'string'
    ? (() => {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      })()
    : raw;

  if (!parsed || typeof parsed !== 'object') {
    return defaults;
  }

  const result = { ...defaults };
  for (const provider of Object.keys(defaults) as Array<keyof ProviderDeliveryPolicy>) {
    const item = (parsed as Partial<ProviderDeliveryPolicy>)[provider];
    if (item?.mode === 'owner-node' || item?.mode === 'existing-chain') {
      result[provider] = {
        mode: item.mode,
        warnOnDisable: item.warnOnDisable ?? defaults[provider].warnOnDisable
      };
    }
  }
  return result;
}

function createDefaultSwarmConfig(): SwarmConfig {
  return {
    id: 'default',
    uploadStrategy: 'manual',
    providerDeliveryPolicy: createDefaultProviderDeliveryPolicy(),
    previewDeliveryEnabled: true,
    cloudinaryNodeDeliveryRequired: true,
    updatedAt: new Date()
  };
}

function isCounterMissingError(error: unknown): boolean {
  const maybeCode = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    maybeCode === 'P2025' ||
    message.includes('Record to update not found') ||
    message.includes('required but not found')
  );
}

export class DatabaseService {
  private static instance: DatabaseService;
  private isInitializing: boolean = false;
  private isInitialized: boolean = false;
  private initializationPromise: Promise<void> | null = null;
  private apiConfigCache: CachedValue<APIConfig | null> | null = null;
  private groupsCache: CachedValue<Group[]> | null = null;
  private statsCache: CachedValue<{ totalImages: number; totalGroups: number }> | null = null;
  private swarmConfigCache: CachedValue<SwarmConfig | null> | null = null;
  private randomPoolCache = new Map<string, RandomCandidatePool>();
  private imageCatalogEntries: CompactImageCatalogEntry[] = [];
  private imageCatalogIndexById = new Map<string, number>();
  private imageCatalogInternPool = new StringInternPool();
  private imageCatalogLoaded = false;
  private imageCatalogExpiresAt = 0;
  private imageCatalogOverflowUntil = 0;
  private imageCatalogNextRetryAt = 0;
  private imageCatalogInflight: Promise<ImageCatalogRefreshResult> | null = null;
  private imageCatalogEpoch = 0;
  private imageCatalogMutationVersion = 0;
  private imageCatalogNeedsReRefresh = false;

  constructor() {
    // 构造函数为空，使用全局Prisma实例
  }

  // 单例模式
  static getInstance(): DatabaseService {
    if (!DatabaseService.instance) {
      DatabaseService.instance = new DatabaseService();
    }
    return DatabaseService.instance;
  }

  /**
   * 初始化数据库
   * 创建必要的索引和默认配置
   * 使用锁机制防止并发初始化
   */
  async initialize(): Promise<void> {
    // 如果已经初始化完成，直接返回
    if (this.isInitialized) {
      return;
    }

    // 如果正在初始化，等待现有的初始化完成
    if (this.isInitializing && this.initializationPromise) {
      await this.initializationPromise;
      return;
    }

    // 开始初始化
    this.isInitializing = true;
    this.initializationPromise = this.performInitialization();

    try {
      await this.initializationPromise;
      this.isInitialized = true;
    } catch (error) {
      // 初始化失败，重置状态以允许重试
      this.isInitialized = false;
      throw error;
    } finally {
      this.isInitializing = false;
      this.initializationPromise = null;
    }
  }

  /**
   * 执行实际的初始化操作
   */
  private async performInitialization(): Promise<void> {
    try {
      // 初始化计数器 - 从现有数据的最大值开始
      await this.initializeCounters();

      // 初始化API配置
      const apiConfig = await this.getAPIConfig();
      if (!apiConfig) {
        const defaultConfig: APIConfig = {
          id: 'default',
          isEnabled: true,
          defaultScope: 'all',
          defaultGroups: [],
          allowedParameters: [],
          responseParams: createDefaultResponseParamsConfig(),
          selectionParams: createDefaultSelectionParamsConfig(),
          nodeProviderAvailability: createDefaultNodeProviderAvailability(),
          cloudinaryUsageThreshold: createDefaultCloudinaryUsageThreshold(),
          enableDirectResponse: false, // 默认关闭直接响应模式
          apiKeyEnabled: false, // 默认关闭 API Key 鉴权
          apiKey: undefined,
          updatedAt: new Date()
        };
        await this.updateAPIConfig(defaultConfig);
      }

      const swarmConfig = await this.getSwarmConfig();
      if (!swarmConfig) {
        await this.updateSwarmConfig(createDefaultSwarmConfig());
      }

      console.log('数据库初始化完成');

      // 记录数据库初始化日志
      try {
        const { logger } = await import('./logger');
        logger.info('数据库初始化完成', {
          type: 'database',
          operation: 'initialize',
          success: true
        });
      } catch (logError) {
        // 忽略日志记录错误，避免循环依赖
        console.warn('记录初始化日志失败:', logError);
      }
    } catch (error) {
      console.error('数据库初始化失败:', error);
      throw new DatabaseError('数据库初始化失败', error);
    }
  }

  // ==================== 内部工具方法 ====================

  /**
   * 初始化计数器，从现有数据的最大值开始
   */
  private async initializeCounters(): Promise<void> {
    try {
      let maxImageId = 0;
      let maxGroupId = 0;
      let computedBySql = false;

      if (typeof prisma.$queryRaw === 'function') {
        try {
          const [imgMaxRows, grpMaxRows] = await Promise.all([
            prisma.$queryRaw<Array<{ maxId: bigint | number | null }>>`
              SELECT MAX(CAST(SUBSTRING(id, 5) AS UNSIGNED)) AS maxId
              FROM images
              WHERE id REGEXP '^img_[0-9]+$'
            `,
            prisma.$queryRaw<Array<{ maxId: bigint | number | null }>>`
              SELECT MAX(CAST(SUBSTRING(id, 5) AS UNSIGNED)) AS maxId
              FROM groups
              WHERE id REGEXP '^grp_[0-9]+$'
            `
          ]);

          if (Array.isArray(imgMaxRows) && Array.isArray(grpMaxRows)) {
            maxImageId = Number(imgMaxRows[0]?.maxId ?? 0);
            maxGroupId = Number(grpMaxRows[0]?.maxId ?? 0);
            computedBySql = true;
          }
        } catch {
          // 回退到扫描模式（兼容非 MySQL / 测试 mock）
        }
      }

      if (!computedBySql) {
        // 回退：获取现有图片中的最大数字ID
        const existingImages = await prisma.image.findMany({
          where: {
            id: {
              startsWith: 'img_'
            }
          },
          select: { id: true }
        });

        for (const image of existingImages) {
          const match = image.id.match(/^img_(\d+)$/);
          if (match) {
            const num = parseInt(match[1], 10);
            if (num > maxImageId) {
              maxImageId = num;
            }
          }
        }

        // 回退：获取现有分组中的最大数字ID
        const existingGroups = await prisma.group.findMany({
          where: {
            id: {
              startsWith: 'grp_'
            }
          },
          select: { id: true }
        });

        for (const group of existingGroups) {
          const match = group.id.match(/^grp_(\d+)$/);
          if (match) {
            const num = parseInt(match[1], 10);
            if (num > maxGroupId) {
              maxGroupId = num;
            }
          }
        }
      }

      // 使用事务来避免并发冲突
      await prisma.$transaction(async (tx) => {
        // 先尝试查找现有计数器
        const existingImageCounter = await tx.counter.findUnique({
          where: { id: 'image_counter' }
        });

        const existingGroupCounter = await tx.counter.findUnique({
          where: { id: 'groupId' }
        });

        // 如果计数器不存在，则创建；如果存在，则更新
        if (!existingImageCounter) {
          await tx.counter.create({
            data: { id: 'image_counter', value: maxImageId }
          });
        } else {
          await tx.counter.update({
            where: { id: 'image_counter' },
            data: { value: Math.max(maxImageId, existingImageCounter.value) }
          });
        }

        if (!existingGroupCounter) {
          await tx.counter.create({
            data: { id: 'groupId', value: maxGroupId }
          });
        } else {
          await tx.counter.update({
            where: { id: 'groupId' },
            data: { value: Math.max(maxGroupId, existingGroupCounter.value) }
          });
        }
      });

      console.log(`计数器初始化完成 - 图片ID从 ${maxImageId + 1} 开始，分组ID从 ${maxGroupId + 1} 开始`);
    } catch (error) {
      console.error('初始化计数器失败:', error);
      // 如果是主键冲突错误，可能是并发初始化导致的，可以忽略
      if (error instanceof Error && error.message.includes('Unique constraint failed')) {
        console.log('计数器已存在，跳过初始化');
        return;
      }
      throw new DatabaseError('初始化计数器失败', error);
    }
  }

  /**
   * 生成新的图片ID
   */
  private async generateImageId(retryOnMissingCounter: boolean = true): Promise<string> {
    try {
      const counter = await prisma.counter.update({
        where: { id: 'image_counter' },
        data: { value: { increment: 1 } }
      });
      return `img_${counter.value.toString().padStart(6, '0')}`;
    } catch (error) {
      if (retryOnMissingCounter && isCounterMissingError(error)) {
        await this.initialize();
        return this.generateImageId(false);
      }
      throw new DatabaseError('生成图片ID失败', error);
    }
  }

  /**
   * 生成新的分组ID
   */
  private async generateGroupId(retryOnMissingCounter: boolean = true): Promise<string> {
    try {
      const counter = await prisma.counter.update({
        where: { id: 'groupId' },
        data: { value: { increment: 1 } }
      });
      return `grp_${counter.value.toString().padStart(6, '0')}`;
    } catch (error) {
      if (retryOnMissingCounter && isCounterMissingError(error)) {
        await this.initialize();
        return this.generateGroupId(false);
      }
      throw new DatabaseError('生成分组ID失败', error);
    }
  }

  private determineOrientation(width?: number | null, height?: number | null): OrientationFilter | 'unknown' | null {
    if (!width || !height) return null;
    if (width === height) return 'square';
    return width > height ? 'landscape' : 'portrait';
  }

  private getCachedValue<T>(cached: CachedValue<T> | null): T | null {
    if (!cached) {
      return null;
    }
    if (Date.now() > cached.expiresAt) {
      return null;
    }
    return cached.value;
  }

  private createCachedValue<T>(value: T, ttlMs: number): CachedValue<T> {
    return {
      value,
      expiresAt: Date.now() + ttlMs
    };
  }

  private invalidateGroupCache(): void {
    this.groupsCache = null;
    this.statsCache = null;
    this.randomPoolCache.clear();
  }

  private invalidateAPIConfigCache(): void {
    this.apiConfigCache = null;
  }

  private invalidateSwarmConfigCache(): void {
    this.swarmConfigCache = null;
  }

  private invalidateStatsCache(): void {
    this.statsCache = null;
    this.randomPoolCache.clear();
  }

  /**
   * 供外部服务（如 StorageDatabaseService）在写入/删除图片后同步失效分组、统计及随机候选池缓存，
   * 并对已预热的内存图片目录触发异步后台刷新（SWR）。
   */
  public invalidateGroupAndStatsCache(): void {
    this.groupsCache = null;
    this.statsCache = null;
    this.randomPoolCache.clear();
    this.imageCatalogExpiresAt = 0;
    this.imageCatalogOverflowUntil = 0;
    this.imageCatalogNextRetryAt = 0;
    this.imageCatalogMutationVersion += 1;

    const maxEntries = getImageCatalogMaxEntries();
    if (this.imageCatalogLoaded && maxEntries > 0) {
      if (this.imageCatalogInflight) {
        this.imageCatalogNeedsReRefresh = true;
      } else {
        void this.refreshImageCatalog(maxEntries);
      }
    }
  }

  private resetImageCatalog(): void {
    this.imageCatalogEntries = [];
    this.imageCatalogIndexById = new Map<string, number>();
    this.imageCatalogInternPool.clear();
    this.imageCatalogLoaded = false;
    this.imageCatalogExpiresAt = 0;
    this.imageCatalogOverflowUntil = 0;
    this.imageCatalogNextRetryAt = 0;
    this.imageCatalogInflight = null;
    this.imageCatalogNeedsReRefresh = false;
    this.imageCatalogEpoch += 1;
    this.imageCatalogMutationVersion += 1;
  }

  private toCompactCatalogEntry(
    row: CatalogImageRow,
    internPool: StringInternPool
  ): CompactImageCatalogEntry {
    const rawUploadedAt = row.uploadedAt;
    const parsedMs = rawUploadedAt instanceof Date
      ? rawUploadedAt.getTime()
      : rawUploadedAt
      ? new Date(rawUploadedAt).getTime()
      : Date.now();
    const uploadedAtMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();

    return {
      id: row.id,
      url: row.url,
      publicId: row.publicId,
      orientation: internPool.intern(row.orientation),
      groupId: internPool.intern(row.groupId),
      uploadedAtMs,
      primaryProvider: internPool.internRequired(row.primaryProvider, 'cloudinary'),
      ownerNodeId: internPool.intern(row.ownerNodeId),
      telegramFileId: row.telegramFileId || null,
      telegramFilePath: row.telegramFilePath || null,
      telegramBotToken: internPool.intern(row.telegramBotToken),
      storageMetadata: row.storageMetadata || null
    };
  }

  private mapCatalogEntryToImage(entry: CompactImageCatalogEntry): Image {
    return {
      id: entry.id,
      url: entry.url,
      publicId: entry.publicId,
      orientation: normalizeOrientationValue(entry.orientation),
      groupId: entry.groupId || undefined,
      uploadedAt: new Date(entry.uploadedAtMs),
      primaryProvider: entry.primaryProvider || 'cloudinary',
      ownerNodeId: entry.ownerNodeId || undefined,
      telegramFileId: entry.telegramFileId || undefined,
      telegramFilePath: entry.telegramFilePath || undefined,
      telegramBotToken: entry.telegramBotToken || undefined,
      storageMetadata: entry.storageMetadata || undefined
    };
  }

  private refreshImageCatalog(maxEntries: number): Promise<ImageCatalogRefreshResult> {
    if (this.imageCatalogInflight) {
      return this.imageCatalogInflight;
    }

    if (maxEntries <= 0) {
      return Promise.resolve('fallback');
    }

    let hasFindMany = false;
    try {
      hasFindMany = typeof prisma.image?.findMany === 'function';
    } catch {
      hasFindMany = false;
    }
    if (!hasFindMany) {
      return Promise.resolve('fallback');
    }

    const startEpoch = this.imageCatalogEpoch;
    const startMutationVersion = this.imageCatalogMutationVersion;

    let task: Promise<ImageCatalogRefreshResult>;
    task = (async (): Promise<ImageCatalogRefreshResult> => {
      try {
        const rows = await prisma.image.findMany({
          select: CATALOG_IMAGE_SELECT,
          take: maxEntries + 1
        });

        if (!Array.isArray(rows)) {
          return 'fallback';
        }

        if (startEpoch !== this.imageCatalogEpoch) {
          return 'fallback';
        }

        if (rows.length > maxEntries) {
          this.imageCatalogEntries = [];
          this.imageCatalogIndexById = new Map<string, number>();
          this.imageCatalogInternPool.clear();
          this.imageCatalogLoaded = false;
          this.imageCatalogExpiresAt = 0;
          this.imageCatalogOverflowUntil = Date.now() + IMAGE_CATALOG_TTL_MS;
          this.imageCatalogNextRetryAt = 0;
          return 'overflow';
        }

        if (
          rows.length > 0 &&
          !rows.every(
            (row) =>
              row &&
              typeof row.id === 'string' &&
              typeof row.url === 'string' &&
              typeof row.publicId === 'string'
          )
        ) {
          return 'fallback';
        }

        if (startMutationVersion !== this.imageCatalogMutationVersion) {
          if (this.imageCatalogLoaded) {
            this.imageCatalogExpiresAt = 0;
            return 'loaded';
          }
          return 'fallback';
        }

        const nextInternPool = new StringInternPool();
        const nextEntries: CompactImageCatalogEntry[] = new Array(rows.length);
        const nextIndexById = new Map<string, number>();

        for (let i = 0; i < rows.length; i += 1) {
          const entry = this.toCompactCatalogEntry(rows[i] as CatalogImageRow, nextInternPool);
          nextEntries[i] = entry;
          nextIndexById.set(entry.id, i);
        }

        this.imageCatalogEntries = nextEntries;
        this.imageCatalogIndexById = nextIndexById;
        this.imageCatalogInternPool = nextInternPool;
        this.imageCatalogLoaded = true;
        this.imageCatalogExpiresAt = Date.now() + IMAGE_CATALOG_TTL_MS;
        this.imageCatalogOverflowUntil = 0;
        this.imageCatalogNextRetryAt = 0;
        return 'loaded';
      } catch (error) {
        console.error('刷新内存图片目录失败:', error);
        if (startEpoch === this.imageCatalogEpoch) {
          this.imageCatalogNextRetryAt = Date.now() + IMAGE_CATALOG_ERROR_BACKOFF_MS;
        }
        return 'error';
      }
    })().finally(() => {
      if (this.imageCatalogInflight === task) {
        this.imageCatalogInflight = null;
      }
      if (this.imageCatalogNeedsReRefresh && startEpoch === this.imageCatalogEpoch) {
        this.imageCatalogNeedsReRefresh = false;
        const currentMax = getImageCatalogMaxEntries();
        if (currentMax > 0 && this.imageCatalogLoaded) {
          void this.refreshImageCatalog(currentMax);
        }
      }
    });

    this.imageCatalogInflight = task;
    return task;
  }

  private writeThroughCatalogUpsert(row: CatalogImageRow): void {
    this.imageCatalogMutationVersion += 1;
    if (!this.imageCatalogLoaded) {
      return;
    }

    const existingIndex = this.imageCatalogIndexById.get(row.id);
    const maxEntries = getImageCatalogMaxEntries();
    if (existingIndex === undefined && maxEntries > 0 && this.imageCatalogEntries.length >= maxEntries) {
      this.imageCatalogEntries = [];
      this.imageCatalogIndexById = new Map<string, number>();
      this.imageCatalogInternPool.clear();
      this.imageCatalogLoaded = false;
      this.imageCatalogExpiresAt = 0;
      this.imageCatalogOverflowUntil = Date.now() + IMAGE_CATALOG_TTL_MS;
      return;
    }

    const entry = this.toCompactCatalogEntry(row, this.imageCatalogInternPool);
    if (existingIndex !== undefined) {
      this.imageCatalogEntries[existingIndex] = entry;
    } else {
      this.imageCatalogIndexById.set(entry.id, this.imageCatalogEntries.length);
      this.imageCatalogEntries.push(entry);
    }
  }

  private writeThroughCatalogUpdateGroup(ids: string[], nextGroupId: string | null): void {
    this.imageCatalogMutationVersion += 1;
    if (!this.imageCatalogLoaded || ids.length === 0) {
      return;
    }

    const internedGroupId = this.imageCatalogInternPool.intern(nextGroupId);
    for (const id of ids) {
      const index = this.imageCatalogIndexById.get(id);
      if (index !== undefined) {
        this.imageCatalogEntries[index].groupId = internedGroupId;
      }
    }
  }

  private writeThroughCatalogDelete(ids: string[]): void {
    this.imageCatalogMutationVersion += 1;
    if (!this.imageCatalogLoaded || ids.length === 0) {
      return;
    }

    for (const id of ids) {
      const index = this.imageCatalogIndexById.get(id);
      if (index === undefined) {
        continue;
      }
      const lastIndex = this.imageCatalogEntries.length - 1;
      if (index !== lastIndex) {
        const lastEntry = this.imageCatalogEntries[lastIndex];
        this.imageCatalogEntries[index] = lastEntry;
        this.imageCatalogIndexById.set(lastEntry.id, index);
      }
      this.imageCatalogEntries.pop();
      this.imageCatalogIndexById.delete(id);
    }
  }

  private writeThroughCatalogClearGroup(groupId: string): void {
    this.imageCatalogMutationVersion += 1;
    if (!this.imageCatalogLoaded) {
      return;
    }

    for (let i = 0; i < this.imageCatalogEntries.length; i += 1) {
      if (this.imageCatalogEntries[i].groupId === groupId) {
        this.imageCatalogEntries[i].groupId = null;
      }
    }
  }

  private selectFromImageCatalog(params: {
    count: number;
    groupIds?: string[];
    orientation?: OrientationFilter;
    providers?: string[];
    includeTelegram: boolean;
    excludeIds?: string[];
    excludeOwnerNodeIds?: string[];
    excludeNodeProviders?: ExcludedNodeProvider[];
    timeWeighting?: TimeWeightingOptions;
  }): { images: Image[]; candidateCount: number } {
    const entries = this.imageCatalogEntries;
    if (entries.length === 0) {
      return { images: [], candidateCount: 0 };
    }

    const groupIds = (params.groupIds || []).filter(Boolean);
    const hasGroupFilter = groupIds.length > 0;
    const includesUnassigned = hasGroupFilter && groupIds.includes('unassigned');
    const normalGroupSet = hasGroupFilter
      ? new Set(groupIds.filter((groupId) => groupId !== 'unassigned'))
      : null;

    const normalizedProviders = [...new Set((params.providers || []).filter(Boolean))];
    let allowedProviderSet: Set<string> | null = null;
    if (normalizedProviders.length > 0) {
      const allowed = params.includeTelegram
        ? normalizedProviders
        : normalizedProviders.filter((provider) => provider !== 'telegram');
      if (allowed.length === 0) {
        return { images: [], candidateCount: 0 };
      }
      allowedProviderSet = new Set(allowed);
    }
    const excludeTelegram = allowedProviderSet === null && !params.includeTelegram;

    const orientation = params.orientation;
    const excludeIdSet = params.excludeIds && params.excludeIds.length > 0
      ? new Set(params.excludeIds)
      : null;
    const excludeOwnerNodeSet = params.excludeOwnerNodeIds && params.excludeOwnerNodeIds.length > 0
      ? new Set(params.excludeOwnerNodeIds.filter(Boolean))
      : null;
    const excludedNodeProviderPairs = (params.excludeNodeProviders || []).filter(
      (item): item is ExcludedNodeProvider => Boolean(item?.ownerNodeId && item?.provider)
    );
    const excludedNodeProviderSet = excludedNodeProviderPairs.length > 0
      ? new Set(excludedNodeProviderPairs.map((item) => `${item.ownerNodeId}\0${item.provider}`))
      : null;

    const hasAnyFilter =
      hasGroupFilter ||
      allowedProviderSet !== null ||
      excludeTelegram ||
      Boolean(orientation) ||
      (excludeIdSet !== null && excludeIdSet.size > 0) ||
      (excludeOwnerNodeSet !== null && excludeOwnerNodeSet.size > 0) ||
      excludedNodeProviderSet !== null;

    if (!hasAnyFilter && !params.timeWeighting && params.count === 1) {
      const idx = Math.floor(Math.random() * entries.length);
      return {
        images: [this.mapCatalogEntryToImage(entries[idx])],
        candidateCount: entries.length
      };
    }

    const matching: CompactImageCatalogEntry[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];

      if (hasGroupFilter) {
        const matchedGroup = entry.groupId === null
          ? includesUnassigned
          : Boolean(normalGroupSet && normalGroupSet.has(entry.groupId));
        if (!matchedGroup) continue;
      }

      if (allowedProviderSet !== null) {
        if (!allowedProviderSet.has(entry.primaryProvider)) continue;
      } else if (excludeTelegram && entry.primaryProvider === 'telegram') {
        continue;
      }

      if (orientation && entry.orientation !== orientation) {
        continue;
      }

      if (excludeIdSet && excludeIdSet.has(entry.id)) {
        continue;
      }

      if (excludeOwnerNodeSet && entry.ownerNodeId !== null && excludeOwnerNodeSet.has(entry.ownerNodeId)) {
        continue;
      }

      if (excludedNodeProviderSet) {
        const effectiveOwner = entry.ownerNodeId ?? UNKNOWN_OWNER_NODE_ID;
        if (excludedNodeProviderSet.has(`${effectiveOwner}\0${entry.primaryProvider}`)) {
          continue;
        }
      }

      matching.push(entry);
    }

    const candidateCount = matching.length;
    if (candidateCount === 0) {
      return { images: [], candidateCount: 0 };
    }

    const picked: Image[] = [];
    const targetCount = Math.min(params.count, candidateCount);

    if (!params.timeWeighting) {
      for (let i = 0; i < targetCount; i += 1) {
        const idx = Math.floor(Math.random() * matching.length);
        const chosen = matching[idx];
        picked.push(this.mapCatalogEntryToImage(chosen));
        if (i + 1 < targetCount) {
          const lastIdx = matching.length - 1;
          if (idx !== lastIdx) {
            matching[idx] = matching[lastIdx];
          }
          matching.pop();
        }
      }
      return { images: picked, candidateCount };
    }

    const startMs = params.timeWeighting.start.getTime();
    const endMs = params.timeWeighting.end.getTime();
    const inside: CompactImageCatalogEntry[] = [];
    const outside: CompactImageCatalogEntry[] = [];

    for (let i = 0; i < matching.length; i += 1) {
      const entry = matching[i];
      if (entry.uploadedAtMs >= startMs && entry.uploadedAtMs <= endMs) {
        inside.push(entry);
      } else {
        outside.push(entry);
      }
    }

    for (let i = 0; i < targetCount; i += 1) {
      const insideWeightedCount = inside.length * params.timeWeighting.weight;
      const weightedTotal = insideWeightedCount + outside.length;
      const selectedInside = Math.random() * weightedTotal < insideWeightedCount;
      const bucket = selectedInside ? inside : outside;
      if (bucket.length === 0) {
        break;
      }
      const idx = Math.floor(Math.random() * bucket.length);
      const chosen = bucket[idx];
      picked.push(this.mapCatalogEntryToImage(chosen));
      if (i + 1 < targetCount) {
        const lastIdx = bucket.length - 1;
        if (idx !== lastIdx) {
          bucket[idx] = bucket[lastIdx];
        }
        bucket.pop();
      }
    }

    return { images: picked, candidateCount };
  }

  private buildRandomPoolCacheKey(params: {
    groupIds?: string[];
    providers?: string[];
    includeTelegram: boolean;
    orientation?: OrientationFilter;
    excludeOwnerNodeIds?: string[];
    excludeNodeProviders?: ExcludedNodeProvider[];
  }): string {
    const groupIds = [...new Set((params.groupIds || []).filter(Boolean))].sort();
    const providers = [...new Set((params.providers || []).filter(Boolean))].sort();
    const excludeOwnerNodeIds = [...new Set((params.excludeOwnerNodeIds || []).filter(Boolean))].sort();
    const excludeNodeProviders = (params.excludeNodeProviders || [])
      .filter((item): item is ExcludedNodeProvider => Boolean(item?.ownerNodeId && item?.provider))
      .map((item) => `${item.ownerNodeId}:${item.provider}`)
      .sort();

    return JSON.stringify({
      g: groupIds,
      p: providers,
      t: params.includeTelegram,
      o: params.orientation || '',
      n: excludeOwnerNodeIds,
      np: excludeNodeProviders
    });
  }

  private getRandomPool(key: string): RandomCandidateEntry[] | null {
    const cached = this.randomPoolCache.get(key);
    if (!cached) {
      return null;
    }
    if (Date.now() > cached.expiresAt) {
      this.randomPoolCache.delete(key);
      return null;
    }
    // 刷新 LRU 位置
    this.randomPoolCache.delete(key);
    this.randomPoolCache.set(key, cached);
    return cached.entries;
  }

  private setRandomPool(key: string, entries: RandomCandidateEntry[]): void {
    if (this.randomPoolCache.has(key)) {
      this.randomPoolCache.delete(key);
    } else if (this.randomPoolCache.size >= RANDOM_POOL_MAX_KEYS) {
      const oldestKey = this.randomPoolCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.randomPoolCache.delete(oldestKey);
      }
    }
    this.randomPoolCache.set(key, {
      entries,
      expiresAt: Date.now() + RANDOM_POOL_CACHE_TTL_MS
    });
  }

  private pickCandidateIdFromPool(
    entries: RandomCandidateEntry[],
    excludeIds: Set<string>,
    timeWeighting?: TimeWeightingOptions
  ): { id: string | null; candidateCount: number } {
    const filtered = excludeIds.size > 0
      ? entries.filter((entry) => !excludeIds.has(entry.id))
      : entries;

    if (filtered.length === 0) {
      return { id: null, candidateCount: 0 };
    }

    if (!timeWeighting) {
      const idx = Math.floor(Math.random() * filtered.length);
      return { id: filtered[idx].id, candidateCount: filtered.length };
    }

    const startMs = timeWeighting.start.getTime();
    const endMs = timeWeighting.end.getTime();
    const inside: RandomCandidateEntry[] = [];
    const outside: RandomCandidateEntry[] = [];

    for (const entry of filtered) {
      if (entry.uploadedAtMs >= startMs && entry.uploadedAtMs <= endMs) {
        inside.push(entry);
      } else {
        outside.push(entry);
      }
    }

    const insideWeightedCount = inside.length * timeWeighting.weight;
    const weightedTotal = insideWeightedCount + outside.length;
    const selectedInside = Math.random() * weightedTotal < insideWeightedCount;
    const target = selectedInside ? inside : outside;
    if (target.length === 0) {
      return { id: null, candidateCount: filtered.length };
    }
    const idx = Math.floor(Math.random() * target.length);
    return { id: target[idx].id, candidateCount: filtered.length };
  }

  private async fetchRandomRowById(id: string): Promise<RandomImageRow | null> {
    const row = await prisma.image.findUnique({
      where: { id },
      select: RANDOM_IMAGE_SELECT
    });
    return (row as RandomImageRow | null) || null;
  }

  private mapRandomImageRow(image: RandomImageRow): Image {
    return {
      id: image.id,
      url: image.url,
      publicId: image.publicId,
      title: image.title || undefined,
      description: image.description || undefined,
      tags: image.tags ? JSON.parse(image.tags) : undefined,
      width: image.width || undefined,
      height: image.height || undefined,
      orientation: normalizeOrientationValue(image.orientation),
      groupId: image.groupId || undefined,
      uploadedAt: image.uploadedAt,
      primaryProvider: image.primaryProvider || 'cloudinary',
      backupProvider: image.backupProvider || undefined,
      ownerNodeId: image.ownerNodeId || undefined,
      telegramFileId: image.telegramFileId || undefined,
      telegramThumbnailFileId: image.telegramThumbnailFileId || undefined,
      telegramFilePath: image.telegramFilePath || undefined,
      telegramThumbnailPath: image.telegramThumbnailPath || undefined,
      telegramBotToken: image.telegramBotToken || undefined,
      storageMetadata: image.storageMetadata || undefined
    };
  }

  private buildRandomImageWhere(params: {
    groupIds?: string[];
    providers?: string[];
    includeTelegram: boolean;
    orientation?: OrientationFilter;
    excludeIds?: string[];
    excludeOwnerNodeIds?: string[];
    excludeNodeProviders?: ExcludedNodeProvider[];
  }) {
    const where: any = {};
    const groupIds = (params.groupIds || []).filter(Boolean);

    if (groupIds.length > 0) {
      const includesUnassigned = groupIds.includes('unassigned');
      const normalGroupIds = groupIds.filter((groupId) => groupId !== 'unassigned');

      if (includesUnassigned && normalGroupIds.length > 0) {
        where.OR = [
          { groupId: { in: normalGroupIds } },
          { groupId: null }
        ];
      } else if (includesUnassigned) {
        where.groupId = null;
      } else if (normalGroupIds.length === 1) {
        where.groupId = normalGroupIds[0];
      } else {
        where.groupId = { in: normalGroupIds };
      }
    }

    const normalizedProviders = [...new Set((params.providers || []).filter(Boolean))];
    if (normalizedProviders.length > 0) {
      const providers = params.includeTelegram
        ? normalizedProviders
        : normalizedProviders.filter((provider) => provider !== 'telegram');
      if (providers.length === 0) {
        return null;
      }
      where.primaryProvider = providers.length === 1 ? providers[0] : { in: providers };
    } else if (!params.includeTelegram) {
      where.primaryProvider = {
        not: 'telegram'
      };
    }

    if (params.orientation) {
      where.orientation = params.orientation;
    }

    if (params.excludeIds && params.excludeIds.length > 0) {
      where.id = {
        notIn: params.excludeIds
      };
    }

    const excludeOwnerNodeIds = [...new Set((params.excludeOwnerNodeIds || []).filter(Boolean))];
    const excludeNodeProviders = (params.excludeNodeProviders || []).filter(
      (item): item is ExcludedNodeProvider => Boolean(item?.ownerNodeId && item?.provider)
    );
    const andConditions: any[] = [];

    // 显式放行 ownerNodeId=null：SQL 的 NOT/IN 对 NULL 是 unknown，会误杀历史无归属图
    if (excludeOwnerNodeIds.length > 0) {
      andConditions.push({
        OR: [
          { ownerNodeId: null },
          { ownerNodeId: { notIn: excludeOwnerNodeIds } }
        ]
      });
    }

    andConditions.push(...buildExcludeNodeProviderWhereConditions(excludeNodeProviders));

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    return where;
  }

  private async findRandomImageByOffset(where: any, totalCount: number): Promise<{
    image: RandomImageRow | null;
    queryCount: number;
  }> {
    if (totalCount <= 0) {
      return { image: null, queryCount: 0 };
    }

    const randomOffset = Math.floor(Math.random() * totalCount);
    // Deferred join：先通过覆盖索引仅取 id，避免 InnoDB 对跳过行回表读取 TEXT 大字段
    const idRows = await prisma.image.findMany({
      where,
      orderBy: [
        { uploadedAt: 'asc' },
        { id: 'asc' }
      ],
      skip: randomOffset,
      take: 1,
      select: { id: true }
    });

    const picked = idRows[0] as (Partial<RandomImageRow> & { id?: string }) | undefined;
    if (!picked?.id) {
      return { image: null, queryCount: 1 };
    }

    const fullRow = await this.fetchRandomRowById(picked.id);
    if (fullRow) {
      return { image: fullRow, queryCount: 2 };
    }

    // 兼容仅 mock 了 findMany 返回完整行、未 mock findUnique 的单测场景
    if (picked.url && picked.publicId) {
      return { image: picked as RandomImageRow, queryCount: 1 };
    }

    return { image: null, queryCount: 2 };
  }

  private async selectSingleRandomImage(where: any): Promise<{
    image: RandomImageRow | null;
    queryCount: number;
    candidateCount: number;
  }> {
    const totalCount = await prisma.image.count({ where });
    if (totalCount === 0) {
      return {
        image: null,
        queryCount: 1,
        candidateCount: 0
      };
    }

    const found = await this.findRandomImageByOffset(where, totalCount);
    return {
      image: found.image,
      queryCount: 1 + found.queryCount,
      candidateCount: totalCount
    };
  }

  private buildTimeWeightedWhere(
    where: any,
    timeWeighting: Pick<TimeWeightingOptions, 'start' | 'end'>,
    insideWindow: boolean
  ) {
    const timeCondition = insideWindow
      ? {
          uploadedAt: {
            gte: timeWeighting.start,
            lte: timeWeighting.end
          }
        }
      : {
          OR: [
            {
              uploadedAt: {
                lt: timeWeighting.start
              }
            },
            {
              uploadedAt: {
                gt: timeWeighting.end
              }
            }
          ]
        };

    return {
      AND: [
        where,
        timeCondition
      ]
    };
  }

  private async selectSingleTimeWeightedRandomImage(
    where: any,
    timeWeighting: TimeWeightingOptions
  ): Promise<{
    image: RandomImageRow | null;
    queryCount: number;
    candidateCount: number;
  }> {
    const insideWhere = this.buildTimeWeightedWhere(where, timeWeighting, true);
    const outsideWhere = this.buildTimeWeightedWhere(where, timeWeighting, false);
    const [insideCount, outsideCount] = await Promise.all([
      prisma.image.count({ where: insideWhere }),
      prisma.image.count({ where: outsideWhere })
    ]);

    const candidateCount = insideCount + outsideCount;
    if (candidateCount === 0) {
      return {
        image: null,
        queryCount: 2,
        candidateCount: 0
      };
    }

    const insideWeightedCount = insideCount * timeWeighting.weight;
    const weightedTotal = insideWeightedCount + outsideCount;
    const selectedInsideWindow = Math.random() * weightedTotal < insideWeightedCount;
    const selectedWhere = selectedInsideWindow ? insideWhere : outsideWhere;
    const selectedCount = selectedInsideWindow ? insideCount : outsideCount;
    const found = await this.findRandomImageByOffset(selectedWhere, selectedCount);

    return {
      image: found.image,
      queryCount: 2 + found.queryCount,
      candidateCount
    };
  }

  async selectRandomImages(params: {
    count?: number;
    groupIds?: string[];
    orientation?: OrientationFilter;
    providers?: string[];
    includeTelegram?: boolean;
    excludeIds?: string[];
    excludeOwnerNodeIds?: string[];
    excludeNodeProviders?: ExcludedNodeProvider[];
    timeWeighting?: TimeWeightingOptions;
    metrics?: MetricsRecorder;
  }): Promise<{
    images: Image[];
    queryCount: number;
    candidateCount: number;
  }> {
    const count = Math.max(1, params.count || 1);
    const includeTelegram = params.includeTelegram !== false;
    const images: Image[] = [];
    let queryCount = 0;
    let candidateCount = 0;

    const baseWhere = this.buildRandomImageWhere({
      groupIds: params.groupIds,
      providers: params.providers,
      includeTelegram,
      orientation: params.orientation,
      excludeOwnerNodeIds: params.excludeOwnerNodeIds,
      excludeNodeProviders: params.excludeNodeProviders
    });

    if (!baseWhere) {
      params.metrics?.addDbQueries(0);
      return { images: [], queryCount: 0, candidateCount: 0 };
    }

    // 热路径优先：紧凑内存图片目录（预热后 0 DB 查询，TTL 60s + 后台 SWR 刷新）
    const catalogMaxEntries = getImageCatalogMaxEntries();
    if (catalogMaxEntries > 0) {
      const now = Date.now();
      if (this.imageCatalogLoaded) {
        if (
          now > this.imageCatalogExpiresAt &&
          now >= this.imageCatalogNextRetryAt &&
          !this.imageCatalogInflight
        ) {
          void this.refreshImageCatalog(catalogMaxEntries);
        }
        const selected = this.selectFromImageCatalog({
          count,
          groupIds: params.groupIds,
          orientation: params.orientation,
          providers: params.providers,
          includeTelegram,
          excludeIds: params.excludeIds,
          excludeOwnerNodeIds: params.excludeOwnerNodeIds,
          excludeNodeProviders: params.excludeNodeProviders,
          timeWeighting: params.timeWeighting
        });
        params.metrics?.addDbQueries(0);
        return {
          images: selected.images,
          queryCount: 0,
          candidateCount: selected.candidateCount
        };
      }

      if (now >= this.imageCatalogOverflowUntil && now >= this.imageCatalogNextRetryAt) {
        const isInitiator = !this.imageCatalogInflight;
        const status = await this.refreshImageCatalog(catalogMaxEntries);
        if (status === 'loaded' && this.imageCatalogLoaded) {
          const coldQueryCount = isInitiator ? 1 : 0;
          const selected = this.selectFromImageCatalog({
            count,
            groupIds: params.groupIds,
            orientation: params.orientation,
            providers: params.providers,
            includeTelegram,
            excludeIds: params.excludeIds,
            excludeOwnerNodeIds: params.excludeOwnerNodeIds,
            excludeNodeProviders: params.excludeNodeProviders,
            timeWeighting: params.timeWeighting
          });
          params.metrics?.addDbQueries(coldQueryCount);
          return {
            images: selected.images,
            queryCount: coldQueryCount,
            candidateCount: selected.candidateCount
          };
        }
      }
    }

    const poolKey = this.buildRandomPoolCacheKey({
      groupIds: params.groupIds,
      providers: params.providers,
      includeTelegram,
      orientation: params.orientation,
      excludeOwnerNodeIds: params.excludeOwnerNodeIds,
      excludeNodeProviders: params.excludeNodeProviders
    });

    let poolEntries = this.getRandomPool(poolKey);

    // 冷启动加载轻量候选 ID 池（仅取 id + uploadedAt，避免 OFFSET 扫描与 TEXT 回表）
    if (!poolEntries) {
      const totalCount = await prisma.image.count({ where: baseWhere });
      queryCount += 1;
      candidateCount = totalCount;

      if (totalCount === 0) {
        this.setRandomPool(poolKey, []);
        params.metrics?.addDbQueries(queryCount);
        return { images: [], queryCount, candidateCount: 0 };
      }

      if (totalCount <= RANDOM_POOL_MAX_ENTRIES_PER_KEY) {
        const lightRows = await prisma.image.findMany({
          where: baseWhere,
          select: { id: true, uploadedAt: true }
        });
        queryCount += 1;

        if (Array.isArray(lightRows) && lightRows.length > 0 && lightRows.every((r) => typeof r?.id === 'string')) {
          poolEntries = lightRows.map((row) => ({
            id: row.id,
            uploadedAtMs: row.uploadedAt instanceof Date
              ? row.uploadedAt.getTime()
              : new Date(row.uploadedAt).getTime()
          }));
          this.setRandomPool(poolKey, poolEntries);
        }
      }
    }

    // 命中候选 ID 池：O(1) 内存抽样 + 单次主键 findUnique
    if (poolEntries && poolEntries.length > 0) {
      const excludeSet = new Set<string>(params.excludeIds || []);
      for (let index = 0; index < count; index += 1) {
        const pick = this.pickCandidateIdFromPool(poolEntries, excludeSet, params.timeWeighting);
        candidateCount = Math.max(candidateCount, pick.candidateCount);
        if (!pick.id) {
          break;
        }
        const row = await this.fetchRandomRowById(pick.id);
        queryCount += 1;

        if (!row) {
          // 该图刚被删除，清空当前池并回退到数据库查询
          this.randomPoolCache.delete(poolKey);
          poolEntries = null;
          break;
        }

        excludeSet.add(row.id);
        images.push(this.mapRandomImageRow(row));
      }

      if (poolEntries !== null) {
        params.metrics?.addDbQueries(queryCount);
        return { images, queryCount, candidateCount };
      }
    }

    // 超大池或失效回退路径：deferred-join OFFSET 抽样
    for (let index = images.length; index < count; index += 1) {
      const where = this.buildRandomImageWhere({
        groupIds: params.groupIds,
        providers: params.providers,
        includeTelegram,
        orientation: params.orientation,
        excludeIds: [...(params.excludeIds || []), ...images.map((image) => image.id)],
        excludeOwnerNodeIds: params.excludeOwnerNodeIds,
        excludeNodeProviders: params.excludeNodeProviders
      });

      if (!where) {
        break;
      }

      const selected = params.timeWeighting
        ? await this.selectSingleTimeWeightedRandomImage(where, params.timeWeighting)
        : await this.selectSingleRandomImage(where);
      queryCount += selected.queryCount;
      candidateCount = Math.max(candidateCount, selected.candidateCount);

      if (!selected.image) {
        break;
      }

      images.push(this.mapRandomImageRow(selected.image));
    }

    params.metrics?.addDbQueries(queryCount);

    return {
      images,
      queryCount,
      candidateCount
    };
  }

  // ==================== 图片相关操作 ====================

  /**
   * 保存图片信息
   */
  async saveImage(imageData: Omit<Image, 'id' | 'uploadedAt'>): Promise<Image> {
    try {
      const id = await this.generateImageId();
      const resolvedWidth = imageData.width ?? null;
      const resolvedHeight = imageData.height ?? null;
      const resolvedOrientation = this.determineOrientation(resolvedWidth, resolvedHeight);
      const ownerNode = getCurrentNode();

      const image = await prisma.$transaction(async (tx) => {
        const created = await tx.image.create({
          data: {
            id,
            url: imageData.url,
            publicId: imageData.publicId,
            width: resolvedWidth,
            height: resolvedHeight,
            orientation: resolvedOrientation,
            title: imageData.title,
            description: imageData.description,
            tags: imageData.tags ? JSON.stringify(imageData.tags) : null,
            groupId: imageData.groupId,
            primaryProvider: imageData.primaryProvider,
            backupProvider: imageData.backupProvider,
            ownerNodeId: imageData.ownerNodeId || ownerNode.id,
          },
          include: {
            group: true
          }
        });

        // 如果有分组，在事务内原子更新分组图片数量
        if (created.groupId) {
          await tx.group.update({
            where: { id: created.groupId },
            data: { imageCount: { increment: 1 } }
          });
        }

        return created;
      });

      console.log(`图片已保存: ${id}`);
      this.writeThroughCatalogUpsert(image as CatalogImageRow);
      this.invalidateGroupCache();
      this.invalidateStatsCache();

      // 转换为应用层的Image类型
      return {
        id: image.id,
        url: image.url,
        publicId: image.publicId,
        title: image.title || undefined,
        description: image.description || undefined,
        tags: image.tags ? JSON.parse(image.tags) : undefined,
        width: image.width || undefined,
        height: image.height || undefined,
        orientation: normalizeOrientationValue(image.orientation),
        groupId: image.groupId || undefined,
        uploadedAt: image.uploadedAt,
        ownerNodeId: image.ownerNodeId || undefined,
        storageMetadata: image.storageMetadata || undefined
      };
    } catch (error) {
      console.error('保存图片失败:', error);
      throw new DatabaseError('保存图片失败', error);
    }
  }

  /**
   * 获取图片信息
   */
  async getImage(id: string): Promise<Image | null> {
    try {
      const image = await prisma.image.findUnique({
        where: { id },
        include: { group: true }
      });

      if (!image) return null;

      return {
        id: image.id,
        url: image.url,
        publicId: image.publicId,
        title: image.title || undefined,
        description: image.description || undefined,
        tags: image.tags ? JSON.parse(image.tags) : undefined,
        width: image.width || undefined,
        height: image.height || undefined,
        orientation: normalizeOrientationValue(image.orientation),
        groupId: image.groupId || undefined,
        uploadedAt: image.uploadedAt,
        primaryProvider: (image as any).primaryProvider || 'cloudinary',
        backupProvider: (image as any).backupProvider || undefined,
        ownerNodeId: (image as any).ownerNodeId || undefined,
        telegramFileId: (image as any).telegramFileId || undefined,
        telegramThumbnailFileId: (image as any).telegramThumbnailFileId || undefined,
        telegramFilePath: (image as any).telegramFilePath || undefined,
        telegramThumbnailPath: (image as any).telegramThumbnailPath || undefined,
        telegramBotToken: (image as any).telegramBotToken || undefined,
        storageMetadata: (image as any).storageMetadata || undefined
      };
    } catch (error) {
      throw new DatabaseError('获取图片失败', error);
    }
  }

  /**
   * 获取图片列表（支持分页和筛选）
   */
  async getImages(options: PaginationOptions): Promise<PaginatedResult<Image>> {
    try {
      const { page = 1, limit = 20, sortBy = 'uploadedAt', sortOrder = 'desc', search, dateFrom, dateTo, groupId, provider, ownerNodeId } = options;

      // 构建查询条件
      const where: any = {};

      if (groupId) {
        if (groupId === 'unassigned') {
          // 查询未分组的图片（groupId 为 null）
          where.groupId = null;
        } else {
          // 查询指定分组的图片
          where.groupId = groupId;
        }
      }

      // 图床筛选
      if (provider) {
        where.primaryProvider = provider;
      }

      if (ownerNodeId) {
        if (ownerNodeId === 'unknown') {
          where.ownerNodeId = null;
        } else {
          where.ownerNodeId = ownerNodeId;
        }
      }

      if (dateFrom || dateTo) {
        where.uploadedAt = {};
        // 前端已经传递了正确的 UTC 时间戳，直接使用
        if (dateFrom) where.uploadedAt.gte = dateFrom;
        if (dateTo) where.uploadedAt.lte = dateTo;
      }

      if (search) {
        // MySQL utf8mb4_unicode_ci 默认不区分大小写，Prisma MySQL 不支持 mode: 'insensitive'
        where.OR = [
          { title: { contains: search } },
          { description: { contains: search } },
          { tags: { contains: search } }
        ];
      }

      // 构建排序条件
      const orderBy: any = {};
      orderBy[sortBy] = sortOrder;

      const [total, images] = await Promise.all([
        prisma.image.count({ where }),
        prisma.image.findMany({
          where,
          orderBy,
          skip: (page - 1) * limit,
          take: limit,
          select: {
            id: true,
            url: true,
            publicId: true,
            title: true,
            description: true,
            tags: true,
            width: true,
            height: true,
            orientation: true,
            groupId: true,
            uploadedAt: true,
            // 图床相关字段
            // 这些字段用于列表展示/筛选
            // 保持选择而不 include 关联，避免不必要 JOIN
            // 并减少网络传输
            primaryProvider: true,
            backupProvider: true,
            ownerNodeId: true,
            // Telegram 相关
            telegramFileId: true,
            telegramThumbnailFileId: true,
            telegramFilePath: true,
            telegramThumbnailPath: true,
            telegramBotToken: true,
            storageMetadata: true
          }
        })
      ]);

      // 转换为应用层的Image类型
      const data: Image[] = images.map(image => ({
        id: image.id,
        url: image.url,
        publicId: image.publicId,
        title: image.title || undefined,
        description: image.description || undefined,
        tags: image.tags ? JSON.parse(image.tags) : undefined,
        width: image.width || undefined,
        height: image.height || undefined,
        orientation: normalizeOrientationValue(image.orientation),
        groupId: image.groupId || undefined,
        uploadedAt: image.uploadedAt,
        primaryProvider: image.primaryProvider || 'cloudinary', // 新增：图床信息
        backupProvider: image.backupProvider || undefined, // 新增：备用图床信息
        ownerNodeId: image.ownerNodeId || undefined,
        // Telegram 相关字段
        telegramFileId: image.telegramFileId || undefined,
        telegramThumbnailFileId: image.telegramThumbnailFileId || undefined,
        telegramFilePath: image.telegramFilePath || undefined,
        telegramThumbnailPath: image.telegramThumbnailPath || undefined,
        telegramBotToken: image.telegramBotToken || undefined,
        storageMetadata: image.storageMetadata || undefined
      }));

      const totalPages = Math.ceil(total / limit);

      return {
        data,
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1
      };
    } catch (error) {
      throw new DatabaseError('获取图片列表失败', error);
    }
  }

  /**
   * 更新图片信息（事务内原子更新分组计数并防负数漂移）
   */
  async updateImage(id: string, updates: Partial<Pick<Image, 'groupId' | 'tags'>>): Promise<Image> {
    try {
      const image = await prisma.$transaction(async (tx) => {
        const existingImage = await tx.image.findUnique({ where: { id } });
        if (!existingImage) {
          throw new NotFoundError('图片不存在');
        }

        // 如果分组发生变化，在事务内原子更新分组图片数量
        if (updates.groupId !== undefined && updates.groupId !== existingImage.groupId) {
          // 从旧分组移除（仅在 imageCount > 0 时递减，防止负数漂移）
          if (existingImage.groupId) {
            await tx.group.updateMany({
              where: {
                id: existingImage.groupId,
                imageCount: { gt: 0 }
              },
              data: { imageCount: { decrement: 1 } }
            });
          }

          // 添加到新分组
          if (updates.groupId) {
            await tx.group.update({
              where: { id: updates.groupId },
              data: { imageCount: { increment: 1 } }
            });
          }
        }

        return tx.image.update({
          where: { id },
          data: {
            groupId: updates.groupId,
            tags: updates.tags !== undefined ? (updates.tags ? JSON.stringify(updates.tags) : null) : undefined
          },
          include: { group: true }
        });
      });

      if (updates.groupId !== undefined) {
        this.writeThroughCatalogUpdateGroup([image.id], image.groupId ?? null);
      }
      this.invalidateGroupCache();

      return {
        id: image.id,
        url: image.url,
        publicId: image.publicId,
        title: image.title || undefined,
        description: image.description || undefined,
        tags: image.tags ? JSON.parse(image.tags) : undefined,
        groupId: image.groupId || undefined,
        uploadedAt: image.uploadedAt
      };
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      throw new DatabaseError('更新图片失败', error);
    }
  }

  /**
   * 批量更新图片信息（事务内读取+更新，消除 TOCTOU 并防计数负数漂移）
   */
  async bulkUpdateImages(imageIds: string[], updates: Partial<Pick<Image, 'groupId' | 'tags'>>): Promise<{
    updatedIds: string[];
    failedIds: string[];
  }> {
    try {
      const uniqueIds = Array.from(new Set(imageIds));
      const updatedIds: string[] = [];
      const failedIds: string[] = [];

      await prisma.$transaction(async (tx) => {
        const existingImages = await tx.image.findMany({
          where: { id: { in: uniqueIds } },
          select: { id: true, groupId: true }
        });

        const existingIdSet = new Set(existingImages.map((img) => img.id));
        for (const id of uniqueIds) {
          if (existingIdSet.has(id)) {
            updatedIds.push(id);
          } else {
            failedIds.push(id);
          }
        }

        if (updatedIds.length === 0) {
          return;
        }

        const updateData: any = {};
        if (updates.groupId !== undefined) {
          updateData.groupId = updates.groupId;
        }
        if (updates.tags !== undefined) {
          updateData.tags = updates.tags ? JSON.stringify(updates.tags) : null;
        }

        await tx.image.updateMany({
          where: { id: { in: updatedIds } },
          data: updateData
        });

        if (updates.groupId !== undefined) {
          const groupCountChanges: Record<string, number> = {};
          for (const image of existingImages) {
            if (image.groupId !== updates.groupId) {
              if (image.groupId) {
                groupCountChanges[image.groupId] = (groupCountChanges[image.groupId] || 0) - 1;
              }
              if (updates.groupId) {
                groupCountChanges[updates.groupId] = (groupCountChanges[updates.groupId] || 0) + 1;
              }
            }
          }

          for (const [groupId, countChange] of Object.entries(groupCountChanges)) {
            if (countChange > 0) {
              await tx.group.update({
                where: { id: groupId },
                data: { imageCount: { increment: countChange } }
              });
            } else if (countChange < 0) {
              const decrementBy = Math.abs(countChange);
              const group = await tx.group.findUnique({
                where: { id: groupId },
                select: { imageCount: true }
              });
              if (group) {
                const nextCount = Math.max(0, group.imageCount - decrementBy);
                await tx.group.update({
                  where: { id: groupId },
                  data: { imageCount: nextCount }
                });
              }
            }
          }
        }
      }, {
        timeout: 30000
      });

      if (updatedIds.length > 0 && updates.groupId !== undefined) {
        this.writeThroughCatalogUpdateGroup(updatedIds, updates.groupId || null);
      }
      this.invalidateGroupCache();
      return { updatedIds, failedIds };
    } catch (error) {
      throw new DatabaseError('批量更新图片失败', error);
    }
  }

  /**
   * 删除图片（事务内原子更新分组计数并防负数漂移）
   */
  async deleteImage(id: string): Promise<void> {
    try {
      await prisma.$transaction(async (tx) => {
        const image = await tx.image.findUnique({ where: { id } });
        if (!image) {
          throw new NotFoundError('图片不存在');
        }

        await tx.image.delete({ where: { id } });

        if (image.groupId) {
          await tx.group.updateMany({
            where: {
              id: image.groupId,
              imageCount: { gt: 0 }
            },
            data: { imageCount: { decrement: 1 } }
          });
        }
      });

      console.log(`图片已删除: ${id}`);
      this.writeThroughCatalogDelete([id]);
      this.invalidateGroupCache();
      this.invalidateStatsCache();
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      throw new DatabaseError('删除图片失败', error);
    }
  }

  /**
   * 批量按 ID 获取图片（用于批量删除等场景避免 N+1 查询）
   */
  async getImagesByIds(ids: string[]): Promise<Image[]> {
    if (ids.length === 0) return [];
    try {
      const rows = await prisma.image.findMany({
        where: { id: { in: ids } },
        select: RANDOM_IMAGE_SELECT
      });
      return rows.map((row) => this.mapRandomImageRow(row as RandomImageRow));
    } catch (error) {
      throw new DatabaseError('批量获取图片失败', error);
    }
  }

  /**
   * 批量删除图片（单事务删除记录并原子更新分组计数）
   */
  async bulkDeleteImages(imageIds: string[]): Promise<{
    deletedIds: string[];
    missingIds: string[];
  }> {
    const uniqueIds = Array.from(new Set(imageIds));
    if (uniqueIds.length === 0) {
      return { deletedIds: [], missingIds: [] };
    }

    try {
      const result = await prisma.$transaction(async (tx) => {
        const existingImages = await tx.image.findMany({
          where: { id: { in: uniqueIds } },
          select: { id: true, groupId: true }
        });

        const existingSet = new Set(existingImages.map((img) => img.id));
        const deletedIds: string[] = [];
        const missingIds: string[] = [];
        const groupDecrements: Record<string, number> = {};

        for (const id of uniqueIds) {
          if (existingSet.has(id)) {
            deletedIds.push(id);
          } else {
            missingIds.push(id);
          }
        }

        if (deletedIds.length === 0) {
          return { deletedIds, missingIds };
        }

        for (const img of existingImages) {
          if (img.groupId) {
            groupDecrements[img.groupId] = (groupDecrements[img.groupId] || 0) + 1;
          }
        }

        await tx.image.deleteMany({
          where: { id: { in: deletedIds } }
        });

        for (const [groupId, decrementBy] of Object.entries(groupDecrements)) {
          const group = await tx.group.findUnique({
            where: { id: groupId },
            select: { imageCount: true }
          });
          if (group) {
            await tx.group.update({
              where: { id: groupId },
              data: { imageCount: Math.max(0, group.imageCount - decrementBy) }
            });
          }
        }

        return { deletedIds, missingIds };
      }, {
        timeout: 30000
      });

      if (result.deletedIds.length > 0) {
        this.writeThroughCatalogDelete(result.deletedIds);
      }
      this.invalidateGroupCache();
      this.invalidateStatsCache();
      return result;
    } catch (error) {
      throw new DatabaseError('批量删除图片失败', error);
    }
  }

  /**
   * 获取随机图片
   * 注意: 此方法用于 /api/random 端点,会自动过滤掉 Telegram 直连图床的图片
   */
  async getRandomImages(
    count: number = 1,
    groupId?: string,
    options?: { orientation?: OrientationFilter },
    provider?: string | string[]
  ): Promise<Image[]> {
    try {
      const result = await this.selectRandomImages({
        count,
        groupIds: groupId ? [groupId] : undefined,
        orientation: options?.orientation,
        providers: provider ? (Array.isArray(provider) ? provider : [provider]) : undefined,
        includeTelegram: false
      });
      return result.images;
    } catch (error) {
      throw new DatabaseError('获取随机图片失败', error);
    }
  }

  /**
   * 获取随机图片（包含 Telegram）
   * 用于 /api/response 端点：不排除 Telegram 直连图床
   */
  async getRandomImagesIncludingTelegram(
    count: number = 1,
    groupId?: string,
    options?: { orientation?: OrientationFilter },
    provider?: string | string[]
  ): Promise<Image[]> {
    try {
      const result = await this.selectRandomImages({
        count,
        groupIds: groupId ? [groupId] : undefined,
        orientation: options?.orientation,
        providers: provider ? (Array.isArray(provider) ? provider : [provider]) : undefined,
        includeTelegram: true
      });
      return result.images;
    } catch (error) {
      throw new DatabaseError('获取随机图片失败', error);
    }
  }

  // ==================== 分组相关操作 ====================

  /**
   * 保存分组信息
   */
  async saveGroup(groupData: Omit<Group, 'id' | 'createdAt' | 'imageCount'>): Promise<Group> {
    try {
      const id = await this.generateGroupId();

      const group = await prisma.group.create({
        data: {
          id,
          name: groupData.name,
          description: groupData.description,
          imageCount: 0
        }
      });

      console.log(`分组已保存: ${id}`);
      this.invalidateGroupCache();
      this.invalidateStatsCache();

      return {
        id: group.id,
        name: group.name,
        description: group.description || undefined,
        imageCount: group.imageCount,
        createdAt: group.createdAt
      };
    } catch (error) {
      throw new DatabaseError('保存分组失败', error);
    }
  }

  /**
   * 获取分组信息
   */
  async getGroup(id: string): Promise<Group | null> {
    try {
      const group = await prisma.group.findUnique({
        where: { id },
        include: { _count: { select: { images: true } } }
      });

      if (!group) return null;

      return {
        id: group.id,
        name: group.name,
        description: group.description || undefined,
        imageCount: group._count.images,
        createdAt: group.createdAt
      };
    } catch (error) {
      throw new DatabaseError('获取分组失败', error);
    }
  }

  /**
   * 获取所有分组
   */
  async getGroups(): Promise<Group[]> {
    try {
      const cached = this.getCachedValue(this.groupsCache);
      if (cached) {
        return cached;
      }

      const groups = await prisma.group.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          description: true,
          imageCount: true,
          createdAt: true
        }
      });

      const mappedGroups = groups.map(group => ({
        id: group.id,
        name: group.name,
        description: group.description || undefined,
        imageCount: group.imageCount,
        createdAt: group.createdAt
      }));
      this.groupsCache = this.createCachedValue(mappedGroups, GROUPS_CACHE_TTL_MS);
      return mappedGroups;
    } catch (error) {
      throw new DatabaseError('获取分组列表失败', error);
    }
  }

  /**
   * 更新分组信息
   */
  async updateGroup(id: string, updates: Partial<Pick<Group, 'name' | 'description'>>): Promise<Group> {
    try {
      const group = await prisma.group.update({
        where: { id },
        data: {
          name: updates.name,
          description: updates.description
        },
        include: { _count: { select: { images: true } } }
      });
      this.invalidateGroupCache();

      return {
        id: group.id,
        name: group.name,
        description: group.description || undefined,
        imageCount: group._count.images,
        createdAt: group.createdAt
      };
    } catch (error) {
      throw new DatabaseError('更新分组失败', error);
    }
  }

  /**
   * 删除分组（事务内解绑图片并删除分组）
   */
  async deleteGroup(id: string): Promise<void> {
    try {
      await prisma.$transaction(async (tx) => {
        // 将分组下的图片移到未分组
        await tx.image.updateMany({
          where: { groupId: id },
          data: { groupId: null }
        });

        await tx.group.delete({ where: { id } });
      });

      console.log(`分组已删除: ${id}`);
      this.writeThroughCatalogClearGroup(id);
      this.invalidateGroupCache();
      this.invalidateStatsCache();
    } catch (error) {
      throw new DatabaseError('删除分组失败', error);
    }
  }

  // ==================== API配置相关操作 ====================

  /**
   * 获取API配置
   */
  async getAPIConfig(metrics?: MetricsRecorder): Promise<APIConfig | null> {
    try {
      if (this.apiConfigCache && Date.now() <= this.apiConfigCache.expiresAt) {
        return this.apiConfigCache.value;
      }

      const config = await prisma.aPIConfig.findUnique({
        where: { id: 'default' }
      });
      metrics?.addDbQueries(1);

      if (!config) {
        this.apiConfigCache = this.createCachedValue(null, API_CONFIG_CACHE_TTL_MS);
        return null;
      }
      const storedConfig = parseStoredAPIConfigPayload(config.allowedParameters);

      const mappedConfig = {
        id: config.id,
        isEnabled: config.isEnabled,
        defaultScope: config.defaultScope as 'all' | 'groups',
        defaultGroups: config.defaultGroups ? JSON.parse(config.defaultGroups) : [],
        allowedParameters: storedConfig.allowedParameters,
        responseParams: storedConfig.responseParams,
        selectionParams: storedConfig.selectionParams,
        nodeProviderAvailability: storedConfig.nodeProviderAvailability,
        cloudinaryUsageThreshold: storedConfig.cloudinaryUsageThreshold,
        enableDirectResponse: config.enableDirectResponse || false,
        apiKeyEnabled: config.apiKeyEnabled || false,
        apiKey: config.apiKey || undefined,
        updatedAt: config.updatedAt
      };
      this.apiConfigCache = this.createCachedValue(mappedConfig, API_CONFIG_CACHE_TTL_MS);
      return mappedConfig;
    } catch (error) {
      throw new DatabaseError('获取API配置失败', error);
    }
  }

  /**
   * 更新API配置
   */
  async updateAPIConfig(config: APIConfig): Promise<void> {
    try {
      await prisma.aPIConfig.upsert({
        where: { id: 'default' },
        update: {
          isEnabled: config.isEnabled,
          defaultScope: config.defaultScope,
          defaultGroups: JSON.stringify(config.defaultGroups),
          allowedParameters: stringifyStoredAPIConfigPayload(config),
          enableDirectResponse: config.enableDirectResponse,
          apiKeyEnabled: config.apiKeyEnabled,
          apiKey: config.apiKey,
          updatedAt: new Date()
        },
        create: {
          id: 'default',
          isEnabled: config.isEnabled,
          defaultScope: config.defaultScope,
          defaultGroups: JSON.stringify(config.defaultGroups),
          allowedParameters: stringifyStoredAPIConfigPayload(config),
          enableDirectResponse: config.enableDirectResponse,
          apiKeyEnabled: config.apiKeyEnabled || false,
          apiKey: config.apiKey,
          updatedAt: new Date()
        }
      });

      console.log('API配置已更新');
      this.invalidateAPIConfigCache();
    } catch (error) {
      throw new DatabaseError('更新API配置失败', error);
    }
  }

  /**
   * 获取蜂群配置（带 20s TTL 缓存）
   */
  async getSwarmConfig(): Promise<SwarmConfig | null> {
    try {
      if (this.swarmConfigCache && Date.now() <= this.swarmConfigCache.expiresAt) {
        return this.swarmConfigCache.value;
      }

      const config = await prisma.swarmConfig.findUnique({
        where: { id: 'default' }
      });

      if (!config) {
        this.swarmConfigCache = this.createCachedValue(null, SWARM_CONFIG_CACHE_TTL_MS);
        return null;
      }

      const mapped: SwarmConfig = {
        id: config.id,
        uploadStrategy: normalizeUploadStrategy(config.uploadStrategy),
        providerDeliveryPolicy: normalizeProviderDeliveryPolicy(config.providerDeliveryPolicy),
        previewDeliveryEnabled: config.previewDeliveryEnabled,
        cloudinaryNodeDeliveryRequired: config.cloudinaryNodeDeliveryRequired,
        updatedAt: config.updatedAt
      };
      this.swarmConfigCache = this.createCachedValue(mapped, SWARM_CONFIG_CACHE_TTL_MS);
      return mapped;
    } catch (error) {
      throw new DatabaseError('获取蜂群配置失败', error);
    }
  }

  /**
   * 获取或创建蜂群配置
   */
  async getOrCreateSwarmConfig(): Promise<SwarmConfig> {
    const existing = await this.getSwarmConfig();
    if (existing) return existing;

    const defaults = createDefaultSwarmConfig();
    await this.updateSwarmConfig(defaults);
    return (await this.getSwarmConfig()) || defaults;
  }

  /**
   * 更新蜂群配置
   */
  async updateSwarmConfig(config: SwarmConfig): Promise<void> {
    try {
      const policy = normalizeProviderDeliveryPolicy(config.providerDeliveryPolicy);
      await prisma.swarmConfig.upsert({
        where: { id: 'default' },
        update: {
          uploadStrategy: normalizeUploadStrategy(config.uploadStrategy),
          providerDeliveryPolicy: JSON.stringify(policy),
          previewDeliveryEnabled: config.previewDeliveryEnabled,
          cloudinaryNodeDeliveryRequired: config.cloudinaryNodeDeliveryRequired,
          updatedAt: new Date()
        },
        create: {
          id: 'default',
          uploadStrategy: normalizeUploadStrategy(config.uploadStrategy),
          providerDeliveryPolicy: JSON.stringify(policy),
          previewDeliveryEnabled: config.previewDeliveryEnabled,
          cloudinaryNodeDeliveryRequired: config.cloudinaryNodeDeliveryRequired,
          updatedAt: new Date()
        }
      });

      console.log('蜂群配置已更新');
      this.invalidateSwarmConfigCache();
    } catch (error) {
      throw new DatabaseError('更新蜂群配置失败', error);
    }
  }

  // ==================== 工具方法 ====================

  /**
   * 获取数据库统计信息
   */
  async getStats(metrics?: MetricsRecorder): Promise<{ totalImages: number; totalGroups: number }> {
    try {
      const cached = this.getCachedValue(this.statsCache);
      if (cached) {
        return cached;
      }

      const [totalImages, totalGroups] = await Promise.all([
        prisma.image.count(),
        prisma.group.count()
      ]);
      metrics?.addDbQueries(2);

      const stats = { totalImages, totalGroups };
      this.statsCache = this.createCachedValue(stats, STATS_CACHE_TTL_MS);
      return stats;
    } catch (error) {
      throw new DatabaseError('获取统计信息失败', error);
    }
  }

  async countImages(filters?: {
    dateFrom?: Date;
    dateTo?: Date;
    groupId?: string;
    provider?: string;
    ownerNodeId?: string;
  }, metrics?: MetricsRecorder): Promise<number> {
    try {
      const where: any = {};

      if (filters?.groupId) {
        if (filters.groupId === 'unassigned') {
          where.groupId = null;
        } else {
          where.groupId = filters.groupId;
        }
      }

      if (filters?.provider) {
        where.primaryProvider = filters.provider;
      }

      if (filters?.ownerNodeId) {
        if (filters.ownerNodeId === 'unknown') {
          where.ownerNodeId = null;
        } else {
          where.ownerNodeId = filters.ownerNodeId;
        }
      }

      if (filters?.dateFrom || filters?.dateTo) {
        where.uploadedAt = {};
        if (filters.dateFrom) {
          where.uploadedAt.gte = filters.dateFrom;
        }
        if (filters.dateTo) {
          where.uploadedAt.lte = filters.dateTo;
        }
      }

      const total = await prisma.image.count({ where });
      metrics?.addDbQueries(1);
      return total;
    } catch (error) {
      throw new DatabaseError('获取图片总数失败', error);
    }
  }

  /**
   * 清理数据库（仅用于测试）
   */
  async cleanup(): Promise<void> {
    try {
      await prisma.image.deleteMany();
      await prisma.group.deleteMany();
      await prisma.aPIConfig.deleteMany();
      await prisma.counter.deleteMany();
      this.invalidateGroupCache();
      this.invalidateAPIConfigCache();
      this.invalidateSwarmConfigCache();
      this.resetImageCatalog();
      console.log('数据库已清理');
    } catch (error) {
      throw new DatabaseError('清理数据库失败', error);
    }
  }

  /**
   * 检查数据库连接
   */
  async checkConnection(): Promise<boolean> {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return true;
    } catch (error) {
      console.error('数据库连接检查失败:', error);
      return false;
    }
  }

  /**
   * 获取数据库版本信息
   */
  async getDatabaseVersion(): Promise<string> {
    try {
      const result = await prisma.$queryRaw<Array<{ version: string }>>`SELECT VERSION() as version`;
      return result[0]?.version || 'Unknown';
    } catch (error) {
      console.error('获取数据库版本失败:', error);
      return 'Unknown';
    }
  }

  /**
   * 获取数据库连接池状态
   */
  async getConnectionPoolStatus(): Promise<{
    activeConnections: number;
    idleConnections: number;
    totalConnections: number;
  }> {
    try {
      // 这是一个简化的实现，实际的连接池状态可能需要更复杂的查询
      const result = await prisma.$queryRaw<Array<{
        active: number;
        idle: number;
        total: number;
      }>>`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN COMMAND != 'Sleep' THEN 1 ELSE 0 END) as active,
          SUM(CASE WHEN COMMAND = 'Sleep' THEN 1 ELSE 0 END) as idle
        FROM INFORMATION_SCHEMA.PROCESSLIST
        WHERE DB = DATABASE()
      `;

      const stats = result[0];
      return {
        activeConnections: Number(stats?.active || 0),
        idleConnections: Number(stats?.idle || 0),
        totalConnections: Number(stats?.total || 0)
      };
    } catch (error) {
      console.error('获取连接池状态失败:', error);
      return {
        activeConnections: 0,
        idleConnections: 0,
        totalConnections: 0
      };
    }
  }

  /**
   * 关闭数据库连接
   */
  async disconnect(): Promise<void> {
    await prisma.$disconnect();
  }

  // ==================== 日志相关操作 ====================

  /**
   * 保存日志条目到数据库
   */
  async saveLog(logEntry: LogEntry): Promise<void> {
    try {
      await prisma.systemLog.create({
        data: {
          timestamp: logEntry.timestamp,
          level: logEntry.level,
          message: logEntry.message,
          context: logEntry.context ? JSON.stringify(logEntry.context) : null,
          error: logEntry.error ? JSON.stringify({
            name: logEntry.error.name,
            message: logEntry.error.message,
            stack: logEntry.error.stack
          }) : null,
          userId: logEntry.userId || null,
          requestId: logEntry.requestId || null,
          ip: logEntry.ip || null,
          userAgent: logEntry.userAgent || null,
          type: logEntry.context?.type || null
        }
      });
    } catch (error) {
      // 日志保存失败不应该影响主要业务逻辑，只在控制台输出错误
      console.error('保存日志失败:', error);
    }
  }

  /**
   * 获取日志列表（支持分页和筛选）
   */
  async getLogs(options: {
    page?: number;
    limit?: number;
    level?: LogLevel;
    search?: string;
    type?: string;
    dateFrom?: string;
    dateTo?: string;
  }): Promise<PaginatedResult<LogEntry>> {
    try {
      const {
        page = 1,
        limit = 100,
        level,
        search,
        type,
        dateFrom,
        dateTo
      } = options;

      const skip = (page - 1) * limit;

      // 构建查询条件
      const where: any = {};

      if (level !== undefined) {
        where.level = level;
      }

      if (search) {
        where.message = {
          contains: search
        };
      }

      if (type && type !== 'all') {
        where.type = type;
      }

      if (dateFrom || dateTo) {
        where.timestamp = {};
        // 前端已经传递了正确的 UTC 时间戳，直接使用
        if (dateFrom) where.timestamp.gte = new Date(dateFrom);
        if (dateTo) where.timestamp.lte = new Date(dateTo);
      }

      // 获取总数和数据
      const [total, logs] = await Promise.all([
        prisma.systemLog.count({ where }),
        prisma.systemLog.findMany({
          where,
          orderBy: { timestamp: 'desc' },
          skip,
          take: limit
        })
      ]);

      // 转换数据格式
      const logEntries: LogEntry[] = logs.map(log => {
        let context: Record<string, any> | undefined;
        let error: any;

        try {
          context = log.context ? JSON.parse(log.context) : undefined;
        } catch (e) {
          context = { raw: log.context, parseError: true };
        }

        try {
          error = log.error ? JSON.parse(log.error) : undefined;
        } catch (e) {
          error = log.error ? { message: log.error, parseError: true } : undefined;
        }

        return {
          id: log.id,
          timestamp: log.timestamp,
          level: log.level as LogLevel,
          message: log.message,
          context,
          error,
          userId: log.userId || undefined,
          requestId: log.requestId || undefined,
          ip: log.ip || undefined,
          userAgent: log.userAgent || undefined
        };
      });

      const totalPages = Math.ceil(total / limit);

      return {
        data: logEntries,
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1
      };
    } catch (error) {
      console.error('getLogs error details:', error);
      throw new DatabaseError('获取日志失败', error);
    }
  }

  /**
   * 清理旧日志（保留指定天数的日志）
   */
  async cleanupOldLogs(retentionDays: number = 30): Promise<number> {
    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

      const result = await prisma.systemLog.deleteMany({
        where: {
          timestamp: {
            lt: cutoffDate
          }
        }
      });

      return result.count;
    } catch (error) {
      throw new DatabaseError('清理旧日志失败', error);
    }
  }

  /**
   * 获取日志统计信息
   */
  async getLogStats(): Promise<{
    totalLogs: number;
    logsByLevel: Record<string, number>;
    logsByType: Record<string, number>;
    recentErrors: number;
  }> {
    try {
      const oneDayAgo = new Date();
      oneDayAgo.setDate(oneDayAgo.getDate() - 1);

      const [
        totalLogs,
        logsByLevel,
        logsByType,
        recentErrors
      ] = await Promise.all([
        prisma.systemLog.count(),
        prisma.systemLog.groupBy({
          by: ['level'],
          _count: { level: true }
        }),
        prisma.systemLog.groupBy({
          by: ['type'],
          _count: { type: true },
          where: { type: { not: null } }
        }),
        prisma.systemLog.count({
          where: {
            level: LogLevel.ERROR,
            timestamp: { gte: oneDayAgo }
          }
        })
      ]);

      const levelStats: Record<string, number> = {};
      logsByLevel.forEach(item => {
        const levelName = LogLevel[item.level] || 'UNKNOWN';
        levelStats[levelName] = item._count.level;
      });

      const typeStats: Record<string, number> = {};
      logsByType.forEach(item => {
        if (item.type) {
          typeStats[item.type] = item._count.type;
        }
      });

      return {
        totalLogs,
        logsByLevel: levelStats,
        logsByType: typeStats,
        recentErrors
      };
    } catch (error) {
      throw new DatabaseError('获取日志统计失败', error);
    }
  }
}

// 导出单例实例
export const databaseService = DatabaseService.getInstance();
