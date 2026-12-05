/**
 * 直接响应图片API端点
 * 返回图片数据流而不是重定向
 */

import { NextRequest, NextResponse } from 'next/server';
import { databaseService } from '@/lib/database';
import { withSecurity } from '@/lib/security';
import { withErrorHandler } from '@/lib/error-handler';
import { logger } from '@/lib/logger';
import { AppError, ErrorType } from '@/types/errors';
import {
  parseTransparencyParams,
  transformImagePipeline,
  type ResizeFit,
  type TransparencyOptions
} from '@/lib/image-processor';
import { redactTelegramBotTokenInUrl } from '@/lib/telegram-proxy';
import {
  DEFAULT_IMAGE_FETCH_TIMEOUT_MS,
  bufferToZeroCopyStream,
  createTimeoutSignal,
  downloadImageWithCandidates,
  getMimeTypeFromUrl,
  normalizeMimeType
} from '@/lib/image-download';
import type { Image } from '@/types/models';
import { validateManagedResponseParams } from '@/lib/response-params';
import {
  parseSelectionParams,
  type TimeWeightingOptions
} from '@/lib/selection-params';
import {
  buildRandomPrefetchCacheKey,
  getRandomPrefetchTtlMs,
  randomPrefetchCache,
  type CachedImageResponse,
  type ResponseOutputVariant
} from '@/lib/response-cache';
import {
  buildRemoteOwnerResolve,
  getExplicitlyOfflineNodeIds,
  isImageOwnedByCurrentNode
} from '@/lib/swarm-node';
import {
  buildExcludedNodeProvidersCacheKey,
  isExcludedByNodeProvider,
  type ExcludedNodeProvider
} from '@/lib/node-provider-availability';
import { buildEffectiveExcludedNodeProviders } from '@/lib/swarm-cloudinary-usage';


// 强制动态渲染
export const dynamic = 'force-dynamic'
const MAX_RESIZE_DIMENSION = 3000;

interface ResponseResizeOptions {
  width?: number;
  height?: number;
  fit?: ResizeFit;
}

interface ResponseProcessingOptions {
  transparencyOptions: TransparencyOptions | null;
  requestedFormat?: 'jpeg' | 'webp';
  requestedQuality?: number;
  resizeOptions: ResponseResizeOptions;
}

function parseDimension(raw: string | undefined, name: string): number | undefined {
  if (typeof raw === 'undefined' || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_RESIZE_DIMENSION) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      `${name} 必须在 1-${MAX_RESIZE_DIMENSION} 之间`,
      400
    );
  }
  return Math.round(value);
}

function parseFit(raw?: string): ResizeFit | undefined {
  if (!raw) return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === 'cover' || normalized === 'contain') {
    return normalized;
  }
  throw new AppError(ErrorType.VALIDATION_ERROR, 'fit 仅支持 cover 或 contain', 400);
}

function parseResizeOptions(queryParams: Record<string, string>): ResponseResizeOptions {
  const resizeOptions = {
    width: parseDimension(queryParams.width, 'width'),
    height: parseDimension(queryParams.height, 'height'),
    fit: parseFit(queryParams.fit)
  };

  if (resizeOptions.fit && !resizeOptions.width && !resizeOptions.height) {
    throw new AppError(ErrorType.VALIDATION_ERROR, '指定 fit 时需提供 width 或 height', 400);
  }

  return resizeOptions;
}

function buildOutputVariant(options: ResponseProcessingOptions): ResponseOutputVariant {
  return {
    format: options.requestedFormat,
    quality: options.requestedQuality,
    transparency: options.transparencyOptions,
    width: options.resizeOptions.width,
    height: options.resizeOptions.height,
    fit: options.resizeOptions.fit
  };
}

function hasOutputTransform(options: ResponseProcessingOptions): boolean {
  return Boolean(
    options.transparencyOptions ||
    options.requestedFormat ||
    typeof options.requestedQuality !== 'undefined' ||
    options.resizeOptions.width ||
    options.resizeOptions.height
  );
}

function copyOwnerResponseHeaders(ownerHeaders: Headers): Headers {
  const headers = new Headers();
  [
    'content-type',
    'content-disposition',
    'cache-control',
    'pragma',
    'expires',
    'x-image-id',
    'x-image-publicid',
    'x-image-size',
    'x-transfer-mode'
  ].forEach((key) => {
    const value = ownerHeaders.get(key);
    if (value) headers.set(key, value);
  });

  headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.set('Expires', '0');
  return headers;
}

async function proxyRemoteOwnerResponse(
  request: NextRequest,
  image: Pick<Image, 'id' | 'publicId' | 'ownerNodeId'>,
  mode: 'response' = 'response'
): Promise<Response | null> {
  const remoteResolve = buildRemoteOwnerResolve(request, image, mode);
  if (!remoteResolve) return null;

  try {
    const ownerResponse = await fetch(remoteResolve.url, {
      cache: 'no-store',
      redirect: 'follow',
      signal: createTimeoutSignal(DEFAULT_IMAGE_FETCH_TIMEOUT_MS)
    });
    const headers = copyOwnerResponseHeaders(ownerResponse.headers);
    headers.set('X-Image-Id', image.id);
    headers.set('X-Image-PublicId', image.publicId);
    headers.set('X-Swarm-Proxy', 'owner-node');
    headers.set('X-Owner-Node-Id', remoteResolve.owner.id);

    return new NextResponse(ownerResponse.body, {
      status: ownerResponse.status,
      statusText: ownerResponse.statusText,
      headers
    });
  } catch (error) {
    logger.warn('远端 owner 节点响应代理失败', {
      type: 'swarm_owner_proxy',
      imageId: image.id,
      ownerNodeId: remoteResolve.owner.id,
      ownerNodeResolvedBaseUrl: remoteResolve.owner.baseUrl,
      error: error instanceof Error ? error.message : String(error)
    });
    throw new AppError(
      ErrorType.EXTERNAL_SERVICE_ERROR,
      'owner 节点响应失败',
      502,
      {
        imageId: image.id,
        ownerNodeId: remoteResolve.owner.id
      }
    );
  }
}

async function buildFinalResponsePayload(
  image: Image,
  request: NextRequest | undefined,
  options: ResponseProcessingOptions
): Promise<CachedImageResponse & { via: string; usedUrl: string }> {
  const baseMimeType = getMimeTypeFromUrl(image.url);
  const downloaded = await downloadImageWithCandidates(image, {
    request,
    baseMimeType,
    allowCloudinaryDirect: true,
    logType: 'api_download',
    logPrefix: '图片下载'
  });

  const needsManagedConversion = Boolean(options.requestedFormat || typeof options.requestedQuality !== 'undefined');
  const fallbackFormat =
    needsManagedConversion && !options.requestedFormat
      ? (normalizeMimeType(downloaded.mimeType, 'image/jpeg').includes('webp') ? 'webp' : 'jpeg')
      : options.requestedFormat;

  const processed = await transformImagePipeline(downloaded.buffer, {
    transparency: options.transparencyOptions,
    width: options.resizeOptions.width,
    height: options.resizeOptions.height,
    fit: options.resizeOptions.fit,
    format: fallbackFormat,
    quality: options.requestedQuality,
    fallbackMimeType: downloaded.mimeType
  });

  return {
    buffer: processed.buffer,
    mimeType: processed.mimeType,
    size: processed.buffer.length,
    imageId: image.id,
    publicId: image.publicId,
    ownerNodeId: image.ownerNodeId,
    primaryProvider: image.primaryProvider,
    createdAt: Date.now(),
    via: downloaded.reason,
    usedUrl: downloaded.usedUrl
  };
}

async function prefetchNext(
  key: string,
  groupIds: string[],
  providers: string[],
  processingOptions: ResponseProcessingOptions,
  timeWeighting?: TimeWeightingOptions,
  request?: NextRequest,
  excludeNodeProviders: ExcludedNodeProvider[] = []
): Promise<void> {
  const ttlMs = getRandomPrefetchTtlMs(timeWeighting);
  const existingInflight = randomPrefetchCache.getInflight(key);
  if (existingInflight) return existingInflight;

  const inflight = (async () => {
    try {
      let attempts = 0;
      const maxAttempts = Math.max(randomPrefetchCache.getPerKey() * 3, 3);

      while (randomPrefetchCache.getItemCount(key) < randomPrefetchCache.getPerKey() && attempts < maxAttempts) {
        attempts += 1;
        const img = await getRandomImageFromGroupsAndProviders(
          groupIds,
          providers,
          timeWeighting,
          excludeNodeProviders
        );
        if (!img) return;
        if (!isImageOwnedByCurrentNode(img, request)) continue;

        const payload = await buildFinalResponsePayload(img, request, processingOptions);
        randomPrefetchCache.enqueue(key, payload, ttlMs);

        logger.info('预取完成', {
          type: 'api_prefetch',
          key,
          imageId: img.id,
          size: payload.size,
          ttlMs,
          via: payload.via,
          url: redactTelegramBotTokenInUrl(payload.usedUrl)
        });
      }
    } catch (err) {
      // 失败不影响主流程
      logger.warn('预取失败', {
        type: 'api_prefetch',
        key,
        error: err instanceof Error ? redactTelegramBotTokenInUrl(err.message) : 'unknown',
        status: err instanceof AppError ? err.statusCode : undefined
      });
    } finally {
      randomPrefetchCache.clearInflight(key);
    }
  })();

  randomPrefetchCache.setInflight(key, inflight, ttlMs);
  await inflight;
}

// 测试辅助：重置预取缓存（仅测试调用）
function resetPrefetchCacheForTests() {
  randomPrefetchCache.reset();
}

// 测试辅助：等待指定 key 的预取完成（仅测试调用）
async function waitForPrefetchForTests(key: string, timeoutMs: number = 500): Promise<void> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const state = randomPrefetchCache.getState(key);
    if (state.itemCount > 0 && !state.hasInflight) return;

    const inflight = randomPrefetchCache.getInflight(key);
    if (inflight) {
      try {
        await inflight;
      } catch {
        // ignore
      }
    }

    await new Promise((r) => setTimeout(r, 5));
  }
}

function getPrefetchKeysForTests(): string[] {
  return randomPrefetchCache.keys();
}

function getPrefetchStateForTests(key: string): {
  hasSlot: boolean;
  hasItem: boolean;
  itemCount: number;
  hasInflight: boolean;
  expiresAt?: number;
} {
  return randomPrefetchCache.getState(key);
}

function setPrefetchSlotForTests(key: string, expiresAt: number, hasItem: boolean = true) {
  randomPrefetchCache.setSlotForTests(
    key,
    expiresAt,
    hasItem
      ? {
          buffer: Buffer.from('test'),
          mimeType: 'image/jpeg',
          size: 4,
          imageId: key,
          publicId: key,
          createdAt: Date.now()
        }
      : undefined
  );
}

if (process.env.NODE_ENV === 'test') {
  (globalThis as { __resetPrefetchCacheForTests?: () => void; __waitForPrefetchForTests?: (key: string, timeoutMs?: number) => Promise<void>; __getPrefetchKeysForTests?: () => string[] }).__resetPrefetchCacheForTests = resetPrefetchCacheForTests;
  (globalThis as { __resetPrefetchCacheForTests?: () => void; __waitForPrefetchForTests?: (key: string, timeoutMs?: number) => Promise<void>; __getPrefetchKeysForTests?: () => string[] }).__waitForPrefetchForTests = waitForPrefetchForTests;
  (globalThis as { __resetPrefetchCacheForTests?: () => void; __waitForPrefetchForTests?: (key: string, timeoutMs?: number) => Promise<void>; __getPrefetchKeysForTests?: () => string[]; __getPrefetchStateForTests?: (key: string) => { hasSlot: boolean; hasItem: boolean; itemCount: number; hasInflight: boolean; expiresAt?: number } }).__getPrefetchKeysForTests = getPrefetchKeysForTests;
  (globalThis as { __resetPrefetchCacheForTests?: () => void; __waitForPrefetchForTests?: (key: string, timeoutMs?: number) => Promise<void>; __getPrefetchKeysForTests?: () => string[]; __getPrefetchStateForTests?: (key: string) => { hasSlot: boolean; hasItem: boolean; itemCount: number; hasInflight: boolean; expiresAt?: number } }).__getPrefetchStateForTests = getPrefetchStateForTests;
  (globalThis as { __setPrefetchSlotForTests?: (key: string, expiresAt: number, hasItem?: boolean) => void }).__setPrefetchSlotForTests = setPrefetchSlotForTests;
}


/**
 * 处理直接图片响应请求
 * GET /api/response[?参数]
 */
async function getImageResponse(request: NextRequest): Promise<Response> {
  const startTime = performance.now();

  try {
    // 解析查询参数
    const url = new URL(request.url);
    const queryParams = Object.fromEntries(url.searchParams.entries());
    const redactedParams = { ...queryParams } as Record<string, string>;
    if (typeof redactedParams.key !== 'undefined') {
      redactedParams.key = '***';
    }

    // 解析透明度参数
    const transparencyOptions = parseTransparencyParams(
      queryParams.opacity,
      queryParams.bgColor
    );

    logger.info('收到直接响应图片请求', {
      type: 'api_request',
      method: 'GET',
      path: '/api/response',
      params: redactedParams,
      transparency: transparencyOptions ? 'enabled' : 'disabled',
      ip: getClientIP(request),
      userAgent: request.headers.get('user-agent')
    });

    // 获取API配置
    let apiConfig = await databaseService.getAPIConfig();

    if (!apiConfig) {
      // 如果API配置不存在，尝试初始化数据库
      logger.info('API配置未找到，正在初始化数据库...', { type: 'api_config' });
      await databaseService.initialize();

      // 重新获取配置
      apiConfig = await databaseService.getAPIConfig();

      if (!apiConfig) {
        logger.error('API配置未找到', new Error('API配置错误'), { type: 'api_config' });
        throw new AppError(
          ErrorType.INTERNAL_ERROR,
          'API配置错误',
          500
        );
      }
    }

    // 检查API是否启用
    if (!apiConfig.isEnabled) {
      logger.warn('API访问被拒绝 - API已禁用', {
        type: 'api_access',
        ip: getClientIP(request),
        userAgent: request.headers.get('user-agent')
      });

      throw new AppError(
        ErrorType.FORBIDDEN,
        'API服务暂时不可用',
        403
      );
    }

    // 检查直接响应模式是否启用
    if (!apiConfig.enableDirectResponse) {
      logger.warn('直接响应模式未启用', {
        type: 'api_access',
        ip: getClientIP(request),
        userAgent: request.headers.get('user-agent')
      });

      throw new AppError(
        ErrorType.FORBIDDEN,
        '直接响应模式未启用，请使用 /api/random 端点',
        403
      );
    }

    // 验证 API Key（如果启用）
    if (apiConfig.apiKeyEnabled) {
      const providedKey = queryParams.key;

      if (!providedKey) {
        logger.warn('API访问被拒绝 - 缺少API Key', {
          type: 'api_auth',
          ip: getClientIP(request),
          userAgent: request.headers.get('user-agent')
        });

        throw new AppError(
          ErrorType.UNAUTHORIZED,
          '缺少API Key参数',
          401
        );
      }

      if (providedKey !== apiConfig.apiKey) {
        logger.warn('API访问被拒绝 - API Key无效', {
          type: 'api_auth',
          ip: getClientIP(request),
          userAgent: request.headers.get('user-agent')
        });

        throw new AppError(
          ErrorType.UNAUTHORIZED,
          'API Key无效',
          401
        );
      }

      logger.info('API Key验证通过', {
        type: 'api_auth',
        ip: getClientIP(request)
      });
    }

    const { requestedFormat, requestedQuality } = validateManagedResponseParams(queryParams, apiConfig);
    const selectionParams = parseSelectionParams(queryParams, apiConfig);
    const resizeOptions = parseResizeOptions(queryParams);
    const processingOptions: ResponseProcessingOptions = {
      transparencyOptions,
      requestedFormat,
      requestedQuality,
      resizeOptions
    };
    const outputVariant = buildOutputVariant(processingOptions);

    // 验证和解析参数（复用现有逻辑）
    const { allowedGroupIds, allowedProviders, hasInvalidParams } = await validateAndParseParams(
      queryParams,
      apiConfig
    );

    if (hasInvalidParams) {
      logger.warn('API请求包含无效参数', {
        type: 'api_validation',
        params: redactedParams,
        ip: getClientIP(request)
      });

      throw new AppError(
        ErrorType.VALIDATION_ERROR,
        '请求参数无效',
        400
      );
    }

    // 根据参数筛选图片（复用现有逻辑）
    let targetGroupIds: string[] = [];

    if (allowedGroupIds.length > 0) {
      // 使用参数指定的分组
      targetGroupIds = allowedGroupIds;
    } else if (apiConfig.defaultScope === 'groups' && apiConfig.defaultGroups.length > 0) {
      // 使用默认分组
      targetGroupIds = apiConfig.defaultGroups;
    }
    // 如果targetGroupIds为空，则从所有图片中选择

    // 手动开关 + Cloudinary 用量阈值合并后的有效排除列表
    const excludeNodeProviders = buildEffectiveExcludedNodeProviders(apiConfig);
    const nodeProviderAvailabilityKey = buildExcludedNodeProvidersCacheKey(excludeNodeProviders);

    // 预取命中优先：队列项已经完成输出处理，命中后直接消费并异步补齐
    const cacheKey = buildRandomPrefetchCacheKey({
      groupIds: targetGroupIds,
      providers: allowedProviders,
      timeWeighting: selectionParams.timeWeighting,
      output: outputVariant,
      nodeProviderAvailabilityKey
    });
    const prefetched = randomPrefetchCache.take(cacheKey);
    if (
      prefetched
      && !isExcludedByNodeProvider(
        {
          ownerNodeId: prefetched.ownerNodeId,
          primaryProvider: prefetched.primaryProvider
        },
        excludeNodeProviders
      )
    ) {
      const ownerProxyResponse = await proxyRemoteOwnerResponse(request, {
        id: prefetched.imageId,
        publicId: prefetched.publicId,
        ownerNodeId: prefetched.ownerNodeId
      });
      if (ownerProxyResponse) {
        ownerProxyResponse.headers.set('X-Prefetch-Owner-Recheck', 'proxied');
        return ownerProxyResponse;
      }

      const duration = Math.round(performance.now() - startTime);

      logger.info('预取命中，直接返回', {
        type: 'api_prefetch',
        key: cacheKey,
        imageId: prefetched.imageId,
        size: prefetched.size,
        outputTransform: hasOutputTransform(processingOptions)
      });

      prefetchNext(
        cacheKey,
        targetGroupIds,
        allowedProviders,
        processingOptions,
        selectionParams.timeWeighting,
        request,
        excludeNodeProviders
      ).catch(() => {});

      return new NextResponse(bufferToZeroCopyStream(prefetched.buffer), {
        status: 200,
        headers: {
          'Content-Type': prefetched.mimeType,
          'Content-Length': prefetched.size.toString(),
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0',
          'X-Image-Id': prefetched.imageId,
          'X-Image-PublicId': prefetched.publicId,
          'X-Image-Size': prefetched.size.toString(),
          'X-Response-Time': `${duration}ms`,
          'X-Transfer-Mode': hasOutputTransform(processingOptions) ? 'prefetch-processed' : 'prefetch',
          'Content-Disposition': `inline; filename="${buildFilename(prefetched.imageId, prefetched.mimeType)}"`
        }
      });
    }


    // 获取随机图片（复用现有逻辑）
    const randomImage = await getRandomImageFromGroupsAndProviders(
      targetGroupIds,
      allowedProviders,
      selectionParams.timeWeighting,
      excludeNodeProviders
    );

    if (!randomImage) {
      logger.warn('没有找到符合条件的图片', {
        type: 'api_response',
        params: queryParams,
        targetGroupIds,
        imageCount: 0
      });

      throw new AppError(
        ErrorType.NOT_FOUND,
        '没有找到符合条件的图片',
        404
      );
    }

    // 记录图片选择
    logger.info('随机图片已选择，准备流式传输', {
      type: 'api_response',
      imageId: randomImage.id,
      publicId: randomImage.publicId,
      groupId: randomImage.groupId,
      params: redactedParams
    });

    const ownerProxyResponse = await proxyRemoteOwnerResponse(request, randomImage);
    if (ownerProxyResponse) {
      return ownerProxyResponse;
    }

    const payload = await buildFinalResponsePayload(randomImage, request, processingOptions);
    const size = payload.size;
    const duration = Math.round(performance.now() - startTime);

    // 记录成功响应
    logger.apiResponse('GET', '/api/response', 200, duration, {
      imageId: randomImage.id,
      imageSize: size,
      mimeType: payload.mimeType,
      mode: 'buffered',
      transparency: transparencyOptions ? 'processed' : 'original',
      outputTransform: hasOutputTransform(processingOptions),
      via: payload.via,
      url: redactTelegramBotTokenInUrl(payload.usedUrl)
    });

    // 异步补齐预取队列（不阻塞响应）
    prefetchNext(
      cacheKey,
      targetGroupIds,
      allowedProviders,
      processingOptions,
      selectionParams.timeWeighting,
      request,
      excludeNodeProviders
    ).catch(() => {});

    // 返回缓冲响应
    return new NextResponse(bufferToZeroCopyStream(payload.buffer), {
      status: 200,
      headers: {
        'Content-Type': payload.mimeType,
        'Content-Length': size.toString(),
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'X-Image-Id': randomImage.id,
        'X-Image-PublicId': randomImage.publicId,
        'X-Response-Time': `${duration}ms`,
        'X-Image-Size': size.toString(),
        'X-Transfer-Mode': hasOutputTransform(processingOptions) ? 'buffered-processed' : 'buffered',
        'Content-Disposition': `inline; filename="${buildFilename(randomImage.id, payload.mimeType)}"`
      }
    });

  } catch (error) {
    // 错误会被withErrorHandler中间件处理
    throw error;
  }
}

/**
 * 获取客户端IP地址
 */
function getClientIP(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const realIP = request.headers.get('x-real-ip');

  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }

  return realIP || 'unknown';
}

function getExtensionFromMime(mimeType: string): string {
  if (!mimeType) return 'jpg';
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg')) return 'jpg';
  if (lower.includes('png')) return 'png';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('svg')) return 'svg';
  if (lower.includes('bmp')) return 'bmp';
  if (lower.includes('tiff')) return 'tif';
  return 'jpg';
}

function buildFilename(imageId: string, mimeType: string): string {
  const ext = getExtensionFromMime(mimeType);
  return `${imageId}.${ext}`;
}

/**
 * 验证和解析查询参数（复用自 /api/random）
 */
async function validateAndParseParams(
  queryParams: Record<string, string>,
  apiConfig: any
): Promise<{ allowedGroupIds: string[]; allowedProviders: string[]; hasInvalidParams: boolean }> {
  const allowedGroupIds: string[] = [];
  const allowedProviders: string[] = [];
  let hasInvalidParams = false;

  // 保留查询参数（不参与业务参数校验）
  const RESERVED_PARAMS = new Set(['opacity', 'bgColor', 'key', 'origin', 'format', 'quality', 'width', 'height', 'fit', 'timeWindow', 'timeWeight', 'timeStart', 'timeEnd', 'timeZone']);
  const filteredEntries = Object.entries(queryParams).filter(([key]) => !RESERVED_PARAMS.has(key));

  // 如果没有配置允许的参数，直接返回
  if (!apiConfig.allowedParameters || apiConfig.allowedParameters.length === 0) {
    // 当存在非保留参数时才判定为无效
    if (filteredEntries.length > 0) {
      hasInvalidParams = true;
    }
    return { allowedGroupIds, allowedProviders, hasInvalidParams };
  }

  // 验证每个查询参数
  for (const [paramName, paramValue] of filteredEntries) {
    const paramConfig = apiConfig.allowedParameters.find(
      (p: any) => p.name === paramName && p.isEnabled
    );

    if (!paramConfig) {
      // 参数未配置或已禁用
      hasInvalidParams = true;
      continue;
    }

    // 检查参数值是否在允许范围内
    if (!paramConfig.allowedValues.includes(paramValue)) {
      hasInvalidParams = true;
      continue;
    }

    // 根据参数类型累积过滤条件
    if (paramConfig.type === 'provider') {
      const providers = Array.isArray(paramConfig.mappedProviders) ? paramConfig.mappedProviders : [];
      if (providers.length > 0) allowedProviders.push(...providers);
    } else {
      const groups = Array.isArray(paramConfig.mappedGroups) ? paramConfig.mappedGroups : [];
      if (groups.length > 0) allowedGroupIds.push(...groups);
    }
  }

  // 去重
  const uniqueGroupIds = [...new Set(allowedGroupIds)];
  const uniqueProviders = [...new Set(allowedProviders)];

  return {
    allowedGroupIds: uniqueGroupIds,
    allowedProviders: uniqueProviders,
    hasInvalidParams
  };
}

/**
 * 从指定分组中获取随机图片（复用自 /api/random）
 */
async function getRandomImageFromGroups(
  groupIds: string[],
  provider?: string,
  timeWeighting?: TimeWeightingOptions
): Promise<Image | null> {
  const selector = (databaseService as any).selectRandomImages;
  if (typeof selector === 'function') {
    const result = await selector.call(databaseService, {
      count: 1,
      groupIds,
      providers: provider ? [provider] : undefined,
      includeTelegram: true,
      timeWeighting
    });
    return result.images[0] || null;
  }

  if (timeWeighting) {
    throw new AppError(
      ErrorType.INTERNAL_ERROR,
      '当前数据库服务不支持时间窗口加权随机',
      500
    );
  }

  if (groupIds.length === 0) {
    const images = await databaseService.getRandomImagesIncludingTelegram(1, undefined, undefined, provider);
    return images[0] || null;
  }

  const randomGroupIndex = Math.floor(Math.random() * groupIds.length);
  const selectedGroupId = groupIds[randomGroupIndex];
  const images = await databaseService.getRandomImagesIncludingTelegram(1, selectedGroupId, undefined, provider);
  const image = images[0] || null;

  if (!image && groupIds.length > 1) {
    for (const groupId of groupIds) {
      if (groupId === selectedGroupId) {
        continue;
      }
      const fallbackImages = await databaseService.getRandomImagesIncludingTelegram(1, groupId, undefined, provider);
      const fallbackImage = fallbackImages[0] || null;
      if (fallbackImage) {
        return fallbackImage;
      }
    }
  }

  return image;
}

async function getRandomImageFromGroupsAndProviders(
  groupIds: string[],
  providers: string[],
  timeWeighting?: TimeWeightingOptions,
  excludeNodeProviders: ExcludedNodeProvider[] = []
): Promise<Image | null> {
  const excludeOwnerNodeIds = await getExplicitlyOfflineNodeIds();
  const selector = (databaseService as any).selectRandomImages;
  if (typeof selector === 'function') {
    const result = await selector.call(databaseService, {
      count: 1,
      groupIds,
      providers,
      includeTelegram: true,
      excludeOwnerNodeIds,
      excludeNodeProviders,
      timeWeighting
    });
    return result.images[0] || null;
  }

  if (timeWeighting) {
    throw new AppError(
      ErrorType.INTERNAL_ERROR,
      '当前数据库服务不支持时间窗口加权随机',
      500
    );
  }

  const uniqueProviders = [...new Set((providers || []).filter(Boolean))];
  if (uniqueProviders.length === 0) {
    const image = await getRandomImageFromGroups(groupIds);
    if (
      image
      && !(image.ownerNodeId && excludeOwnerNodeIds.includes(image.ownerNodeId))
      && !isExcludedByNodeProvider(image, excludeNodeProviders)
    ) {
      return image;
    }
    return null;
  }

  const randomProviderIndex = Math.floor(Math.random() * uniqueProviders.length);
  const selectedProvider = uniqueProviders[randomProviderIndex];
  const tryProviders = [selectedProvider, ...uniqueProviders.filter((provider) => provider !== selectedProvider)];

  for (const provider of tryProviders) {
    const image = await getRandomImageFromGroups(groupIds, provider);
    if (
      image
      && !(image.ownerNodeId && excludeOwnerNodeIds.includes(image.ownerNodeId))
      && !isExcludedByNodeProvider(image, excludeNodeProviders)
    ) {
      return image;
    }
  }

  return null;
}

// 应用安全中间件和错误处理
export const GET = withErrorHandler(
  withSecurity({
    rateLimit: 'public',
    allowedMethods: ['GET'],
    enableAccessLog: true // 启用访问日志记录
  })(getImageResponse)
);
