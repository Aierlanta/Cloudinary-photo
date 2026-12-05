import { NextRequest, NextResponse } from 'next/server';
import { databaseService } from '@/lib/database';
import { CloudinaryService } from '@/lib/cloudinary';
import { logger } from '@/lib/logger';
import { AppError, ErrorType } from '@/types/errors';
import { convertTgStateToProxyUrl } from '@/lib/image-utils';
import {
  parseTransparencyParams,
  transformImagePipeline,
  ResizeFit
} from '@/lib/image-processor';
import { toZeroCopyUint8Array } from '@/lib/telegram-image-fetch';
import {
  downloadImageWithCandidates as sharedDownloadImageWithCandidates,
  getMimeTypeFromUrl,
  isCloudinaryUrl
} from '@/lib/image-download';
import {
  getCloudinaryManagedFormat,
  type ManagedResponseEndpoint,
  validateManagedResponseParams
} from '@/lib/response-params';
import { createRemoteOwnerRedirect } from '@/lib/swarm-node';
import { isImageAllowedByNodeProviderAvailability } from '@/lib/node-provider-availability';
import { attachPerfHeadersToResponse, createRequestMetrics } from '@/lib/perf';
import type { RequestMetrics } from '@/lib/perf';
import {
  buildFinalResponseCacheKey,
  finalResponseCache,
  type ResponseOutputVariant
} from '@/lib/response-cache';

const MAX_RESIZE_DIMENSION = 3000;

function parseDimension(raw?: string, name?: string): number | undefined {
  if (typeof raw === 'undefined') return undefined;
  if (raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_RESIZE_DIMENSION) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      `${name || 'dimension'} 必须在 1-${MAX_RESIZE_DIMENSION} 之间`,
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

function getClientIP(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const realIP = request.headers.get('x-real-ip');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return realIP || 'unknown';
}

function buildManagedCacheControl(image: any, requestPath: string): string {
  const isDeterministicPath = requestPath !== '/api/random';
  const isTelegramSource = image?.primaryProvider === 'telegram' || !!image?.telegramBotToken;

  if (!isDeterministicPath || isTelegramSource) {
    return 'no-cache, no-store, must-revalidate';
  }

  return 'public, max-age=300, s-maxage=900, stale-while-revalidate=86400';
}

async function downloadImageWithCandidates(
  image: any,
  request: NextRequest,
  imageUrl: string,
  baseMimeType: string
): Promise<{ buffer: Buffer; mimeType: string; usedUrl: string; reason: string }> {
  return sharedDownloadImageWithCandidates(image, {
    request,
    resolvedUrl: imageUrl,
    baseMimeType,
    allowCloudinaryDirect: false,
    logType: 'api_random_response_download',
    logPrefix: '随机响应图片下载',
    notFoundIncludesStatus: true
  });
}

export async function serveRandomResponse(
  request: NextRequest,
  options?: {
    imageId?: string;
    image?: Awaited<ReturnType<typeof databaseService.getImage>> | null;
    requireDirectResponseEnabled?: boolean;
    requestPath?: string;
    skipNodeHandoff?: boolean;
    skipApiKeyAuth?: boolean;
    metrics?: RequestMetrics;
  }
): Promise<Response> {
  const url = new URL(request.url);
  const queryParams = Object.fromEntries(url.searchParams.entries());
  const imageId = options?.imageId ?? queryParams.imageId;
  const targetWidth = parseDimension(queryParams.width, 'width');
  const targetHeight = parseDimension(queryParams.height, 'height');
  const resizeFit = parseFit(queryParams.fit);
  const requestPath = options?.requestPath || '/api/random/response';
  const requireDirectResponseEnabled = options?.requireDirectResponseEnabled ?? true;
  const metrics = options?.metrics ?? createRequestMetrics(requestPath);

  if (resizeFit && !targetWidth && !targetHeight) {
    throw new AppError(ErrorType.VALIDATION_ERROR, '指定 fit 时需提供 width 或 height', 400);
  }

  if (!imageId) {
    throw new AppError(ErrorType.VALIDATION_ERROR, '缺少 imageId 参数', 400);
  }

  const transparencyOptions = parseTransparencyParams(queryParams.opacity, queryParams.bgColor);
  const redactedParams = { ...queryParams };
  if (typeof redactedParams.key !== 'undefined') {
    redactedParams.key = '***';
  }

  logger.info('收到随机响应图片请求', {
    type: 'api_request',
    method: 'GET',
    path: requestPath,
    params: redactedParams,
    ip: getClientIP(request),
    userAgent: request.headers.get('user-agent')
  });

  const apiConfig = await metrics.time('db.api_config', async () => databaseService.getAPIConfig(metrics));
  if (!apiConfig) {
    throw new AppError(ErrorType.INTERNAL_ERROR, 'API配置未初始化', 500);
  }

  if (!apiConfig.isEnabled) {
    throw new AppError(ErrorType.FORBIDDEN, 'API服务暂时不可用', 403);
  }

  if (requireDirectResponseEnabled && !apiConfig.enableDirectResponse) {
    throw new AppError(ErrorType.FORBIDDEN, '直接响应模式未启用，请使用 /api/random', 403);
  }

  if (apiConfig.apiKeyEnabled && !options?.skipApiKeyAuth) {
    const providedKey = queryParams.key;
    if (!providedKey || providedKey !== apiConfig.apiKey) {
      throw new AppError(ErrorType.UNAUTHORIZED, 'API Key无效', 401);
    }
  }

  const endpoint: ManagedResponseEndpoint = requestPath === '/api/random' ? 'random' : 'response';
  const { requestedFormat, requestedQuality } = validateManagedResponseParams(queryParams, apiConfig, endpoint);
  const image = options?.image ?? await metrics.time('db.image_lookup', async () => databaseService.getImage(imageId));
  if (!options?.image) {
    metrics.addDbQueries(1);
  }
  if (!image) {
    throw new AppError(ErrorType.NOT_FOUND, '图片不存在', 404);
  }

  if (!isImageAllowedByNodeProviderAvailability(image, apiConfig.nodeProviderAvailability)) {
    throw new AppError(ErrorType.NOT_FOUND, '没有找到符合条件的图片', 404);
  }

  if (!options?.skipNodeHandoff) {
    const mode = requestPath === '/api/random' ? 'random-response' : 'response';
    const ownerRedirect = createRemoteOwnerRedirect(request, image, mode);
    if (ownerRedirect) {
      metrics.setMeta('mode', 'owner_handoff');
      return attachPerfHeadersToResponse(ownerRedirect, metrics);
    }
  }

  const outputVariant: ResponseOutputVariant = {
    format: requestedFormat,
    quality: requestedQuality,
    transparency: transparencyOptions,
    width: targetWidth,
    height: targetHeight,
    fit: resizeFit
  };
  const finalCacheKey = buildFinalResponseCacheKey(image as any, outputVariant);
  const cacheControl = buildManagedCacheControl(image, requestPath);
  const cached = finalResponseCache.get(finalCacheKey);
  if (cached) {
    metrics.setMeta('mode', 'final-cache');
    logger.apiResponse('GET', requestPath, 200, Math.round(metrics.finish().totalMs), {
      imageId: image.id,
      imageSize: cached.size,
      mimeType: cached.mimeType,
      cache: 'final-hit'
    });

    const response = new NextResponse(toZeroCopyUint8Array(cached.buffer), {
      status: 200,
      headers: {
        'Content-Type': cached.mimeType,
        'Content-Length': cached.size.toString(),
        'Cache-Control': cacheControl,
        ...(cacheControl.includes('no-store')
          ? {
              'Pragma': 'no-cache',
              'Expires': '0'
            }
          : {}),
        'X-Image-Id': image.id,
        'X-Image-PublicId': image.publicId,
        'X-Transfer-Mode': 'final-cache'
      }
    });
    return attachPerfHeadersToResponse(response, metrics);
  }

  let imageUrl = image.url.replace(/^http:/, 'https:');
  imageUrl = convertTgStateToProxyUrl(imageUrl);

  try {
    const urlObj = new URL(imageUrl, request.url);
    if (urlObj.pathname.startsWith('/api/telegram/image')) {
      const telegramFilePath = (image as any).telegramFilePath;
      if (telegramFilePath && !urlObj.searchParams.get('file_path')) {
        urlObj.searchParams.set('file_path', telegramFilePath);
      }
    }
    imageUrl = urlObj.toString();
  } catch {
    // ignore
  }

  const mimeType = getMimeTypeFromUrl(image.url);
  let imageBuffer: Buffer;
  let finalMimeType = mimeType;
  let usedCloudinaryNativeTransform = false;
  const canUseCloudinaryNativeTransform =
    isCloudinaryUrl(imageUrl) &&
    !transparencyOptions &&
    (targetWidth || targetHeight || resizeFit || requestedFormat || typeof requestedQuality !== 'undefined');

  if (canUseCloudinaryNativeTransform) {
    try {
      const transformation: Record<string, string | number> = {};
      if (targetWidth) {
        transformation.width = targetWidth;
      }
      if (targetHeight) {
        transformation.height = targetHeight;
      }
      if (targetWidth || targetHeight) {
        transformation.crop = resizeFit === 'contain' ? 'fit' : 'fill';
      }
      if (typeof requestedQuality !== 'undefined') {
        transformation.quality = requestedQuality;
      }
      if (requestedFormat) {
        transformation.fetch_format = getCloudinaryManagedFormat(requestedFormat);
        finalMimeType = requestedFormat === 'jpeg' ? 'image/jpeg' : 'image/webp';
      }

      imageBuffer = await metrics.time('origin.cloudinary_transform', async () => (
        CloudinaryService.getInstance().downloadImage(image.publicId, [transformation])
      ));
      finalMimeType = requestedFormat
        ? (requestedFormat === 'jpeg' ? 'image/jpeg' : 'image/webp')
        : finalMimeType;
      usedCloudinaryNativeTransform = true;
    } catch (error) {
      logger.warn('Cloudinary原生转换失败，回退到服务端处理', {
        type: 'api_random_response_fallback',
        error: error instanceof Error ? error.message : 'unknown'
      });
      const downloaded = await metrics.time('origin.download_fallback', async () => (
        downloadImageWithCandidates(image, request, imageUrl, mimeType)
      ));
      imageBuffer = downloaded.buffer;
      finalMimeType = downloaded.mimeType;
    }
  } else if (isCloudinaryUrl(imageUrl)) {
    try {
      imageBuffer = await metrics.time('origin.cloudinary_download', async () => (
        CloudinaryService.getInstance().downloadImage(image.publicId)
      ));
    } catch (error) {
      logger.warn('Cloudinary下载失败，使用URL回退获取', {
        type: 'api_random_response_fallback',
        error: error instanceof Error ? error.message : 'unknown'
      });
      const downloaded = await metrics.time('origin.download_fallback', async () => (
        downloadImageWithCandidates(image, request, imageUrl, mimeType)
      ));
      imageBuffer = downloaded.buffer;
      finalMimeType = downloaded.mimeType;
    }
  } else {
    const downloaded = await metrics.time('origin.download', async () => (
      downloadImageWithCandidates(image, request, imageUrl, mimeType)
    ));
    imageBuffer = downloaded.buffer;
    finalMimeType = downloaded.mimeType;
  }

  let finalBuffer = imageBuffer;
  const needsPipeline =
    Boolean(transparencyOptions) ||
    (!usedCloudinaryNativeTransform &&
      Boolean(targetWidth || targetHeight || requestedFormat || typeof requestedQuality !== 'undefined'));

  if (needsPipeline) {
    const processed = await metrics.time('transform.pipeline', async () => (
      transformImagePipeline(imageBuffer, {
        transparency: transparencyOptions,
        width: usedCloudinaryNativeTransform ? undefined : targetWidth,
        height: usedCloudinaryNativeTransform ? undefined : targetHeight,
        fit: usedCloudinaryNativeTransform ? undefined : resizeFit,
        format: usedCloudinaryNativeTransform ? undefined : requestedFormat,
        quality: usedCloudinaryNativeTransform ? undefined : requestedQuality,
        fallbackMimeType: finalMimeType
      })
    ));
    finalBuffer = processed.buffer;
    finalMimeType = processed.mimeType;
  }

  const size = finalBuffer.length;
  const responseMode =
    transparencyOptions || targetWidth || targetHeight || requestedFormat || typeof requestedQuality !== 'undefined'
      ? 'transform'
      : 'buffer';
  metrics.setMeta('mode', responseMode);
  finalResponseCache.set(finalCacheKey, {
    buffer: finalBuffer,
    mimeType: finalMimeType,
    size,
    imageId: image.id,
    publicId: image.publicId,
    ownerNodeId: image.ownerNodeId,
    createdAt: Date.now()
  });

  logger.apiResponse('GET', requestPath, 200, Math.round(metrics.finish().totalMs), {
    imageId: image.id,
    imageSize: size,
    mimeType: finalMimeType,
    transparency: transparencyOptions ? 'processed' : 'original',
    outputFormat: finalMimeType,
    outputQuality: requestedQuality ?? 'original'
  });

  const response = new NextResponse(toZeroCopyUint8Array(finalBuffer), {
    status: 200,
    headers: {
      'Content-Type': finalMimeType,
      'Content-Length': size.toString(),
      'Cache-Control': cacheControl,
      ...(cacheControl.includes('no-store')
        ? {
            'Pragma': 'no-cache',
            'Expires': '0'
          }
        : {}),
      'X-Image-Id': image.id,
      'X-Image-PublicId': image.publicId,
      'X-Transfer-Mode': responseMode
    }
  });
  return attachPerfHeadersToResponse(response, metrics);
}

