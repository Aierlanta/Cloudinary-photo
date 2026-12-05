/**
 * 公开随机图片API端点
 * 这是唯一的公开API端点，直接返回随机图片文件
 */

import { NextRequest, NextResponse } from 'next/server';
import { databaseService } from '@/lib/database';
import { withSecurity } from '@/lib/security';
import { withErrorHandler } from '@/lib/error-handler';
import { logger } from '@/lib/logger';
import { AppError, ErrorType } from '@/types/errors';
import { convertTgStateToProxyUrl } from '@/lib/image-utils';
import { redactTelegramBotTokenInUrl } from '@/lib/telegram-proxy';
import {
  DEFAULT_IMAGE_FETCH_TIMEOUT_MS,
  createTimeoutSignal,
  downloadImageStreamWithCandidates,
  getMimeTypeFromUrl
} from '@/lib/image-download';
import { validateManagedResponseParams } from '@/lib/response-params';
import { parseSelectionParams, type TimeWeightingOptions } from '@/lib/selection-params';
import { serveRandomResponse } from '@/app/api/random/response/service';
import {
  buildRemoteOwnerResolve,
  createRemoteOwnerRedirect,
  getExplicitlyOfflineNodeIds,
  type DeliveryMode
} from '@/lib/swarm-node';
import {
  isExcludedByNodeProvider,
  type ExcludedNodeProvider
} from '@/lib/node-provider-availability';
import { buildEffectiveExcludedNodeProviders } from '@/lib/swarm-cloudinary-usage';
import { attachPerfHeadersToResponse, createRequestMetrics } from '@/lib/perf';

type OrientationParam = 'landscape' | 'portrait' | 'square';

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

async function proxyRemoteOwnerImageStream(
  request: NextRequest,
  image: any,
  mode: DeliveryMode,
  duration: number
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
    headers.set('X-Owner-Node-Id', remoteResolve.owner.id);
    headers.set('X-Swarm-Proxy', 'owner-node');
    headers.set('X-Response-Time', `${duration}ms`);

    return new NextResponse(ownerResponse.body, {
      status: ownerResponse.status,
      statusText: ownerResponse.statusText,
      headers
    });
  } catch (error) {
    logger.warn('远端 owner 节点随机图片代理失败', {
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

// 强制动态渲染
export const dynamic = 'force-dynamic'

/**
 * 处理随机图片请求
 * GET /api/random[?参数]
 */
async function getRandomImage(request: NextRequest): Promise<Response> {
  const metrics = createRequestMetrics('/api/random');

  try {
    // 解析查询参数
    const searchParams = request.nextUrl.searchParams;
    const queryParams: Record<string, string> = {};

    // 将所有查询参数转换为键值对
    searchParams.forEach((value, key) => {
      queryParams[key] = value;
    });
    const explicitResponseFlow = searchParams.get('response') === 'true';
    const orientation = parseOrientation(searchParams.get('orientation'));

    const requestedWidth = searchParams.get('width');
    const requestedHeight = searchParams.get('height');
    const fit = searchParams.get('fit');

    if ((requestedWidth || requestedHeight || fit) && !explicitResponseFlow) {
      throw new AppError(
        ErrorType.VALIDATION_ERROR,
        '指定裁剪尺寸时请使用 response=true 以便服务器处理变换',
        400,
      );
    }

    // 用于日志的参数脱敏（避免泄露API Key）
    const redactedParams = { ...queryParams };
    if (typeof redactedParams.key !== 'undefined') {
      redactedParams.key = '***';
    }

    // 记录API请求
    logger.apiRequest('GET', '/api/random', {
      params: redactedParams,
      ip: getClientIP(request),
      userAgent: request.headers.get('user-agent')
    });

    // 获取API配置
    const apiConfig = await metrics.time('db.api_config', async () => databaseService.getAPIConfig(metrics));

    if (!apiConfig) {
      throw new AppError(
        ErrorType.INTERNAL_ERROR,
        'API配置未初始化',
        500
      );
    }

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

    const managedResponseParams = validateManagedResponseParams(queryParams, apiConfig, 'random');
    const autoManagedResponseFlow = managedResponseParams.hasManagedResponseParams && !explicitResponseFlow;
    const selectionParams = parseSelectionParams(queryParams, apiConfig);

    // 验证和解析参数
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

    // 根据参数筛选图片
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

    const selection = await metrics.time('db.random_select', async () => (
      selectRandomImageForRequest({
        count: 1,
        groupIds: targetGroupIds,
        orientation,
        providers: allowedProviders,
        timeWeighting: selectionParams.timeWeighting,
        includeTelegram: true,
        excludeNodeProviders,
        metrics
      })
    ));
    metrics.setMeta('candidate_pool', selection.candidateCount);
    const randomImage = selection.images[0] || null;
    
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
    logger.info('随机图片已选择', {
      type: 'api_response',
      imageId: randomImage.id,
      publicId: randomImage.publicId,
      groupId: randomImage.groupId,
      params: redactedParams
    });

    const handoffMode = explicitResponseFlow || autoManagedResponseFlow ? 'random-response' : 'random-redirect';

    // 确保图片URL使用HTTPS协议
    let secureImageUrl = randomImage.url.replace(/^http:/, 'https:');
    
    // 应用代理URL转换（如果配置了 tgState 代理）
    secureImageUrl = convertTgStateToProxyUrl(secureImageUrl);

    // 如果是 Telegram 代理 URL，且我们已持有 file_path，则附加上以提高成功率（跳过 getFile 调用）
    try {
      const urlObj = new URL(secureImageUrl, request.url); // 基于当前请求构建绝对URL
      if (urlObj.pathname.startsWith('/api/telegram/image')) {
        if (randomImage.telegramFilePath && !urlObj.searchParams.get('file_path')) {
          urlObj.searchParams.set('file_path', randomImage.telegramFilePath);
        }
        secureImageUrl = urlObj.toString();
      }
    } catch {
      // 忽略解析失败，保持原始URL
    }

    const isTelegramSelectedImage = isTelegramImage(randomImage, secureImageUrl);
    if (isTelegramSelectedImage) {
      const ownerProxyResponse = await proxyRemoteOwnerImageStream(
        request,
        randomImage,
        handoffMode,
        Math.round(metrics.finish().totalMs)
      );
      if (ownerProxyResponse) {
        metrics.setMeta('mode', 'owner_proxy');
        return attachPerfHeadersToResponse(ownerProxyResponse, metrics);
      }
    }

    const ownerRedirect = createRemoteOwnerRedirect(request, randomImage, handoffMode);
    if (ownerRedirect) {
      ownerRedirect.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      ownerRedirect.headers.set('Pragma', 'no-cache');
      ownerRedirect.headers.set('Expires', '0');
      ownerRedirect.headers.set('X-Image-Id', randomImage.id);
      ownerRedirect.headers.set('X-Image-PublicId', randomImage.publicId);
      metrics.setMeta('mode', 'owner_handoff');
      return attachPerfHeadersToResponse(ownerRedirect, metrics);
    }

    if (explicitResponseFlow) {
      const forwardedParams = new URLSearchParams();
      searchParams.forEach((value, key) => {
        if (key === 'response') return;
        forwardedParams.append(key, value);
      });

      const responseUrl = new URL('/api/random/response', request.url);
      responseUrl.searchParams.set('imageId', randomImage.id);
      forwardedParams.forEach((value, key) => {
        responseUrl.searchParams.append(key, value);
      });

      logger.apiResponse('GET', '/api/random', 302, Math.round(metrics.finish().totalMs), {
        imageId: randomImage.id,
        redirectUrl: responseUrl.toString(),
        mode: 'response-proxy'
      });

      const redirectResponse = NextResponse.redirect(responseUrl.toString(), 302);
      redirectResponse.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      redirectResponse.headers.set('Pragma', 'no-cache');
      redirectResponse.headers.set('Expires', '0');
      redirectResponse.headers.set('Referrer-Policy', 'no-referrer');
      redirectResponse.headers.set('X-Image-Id', randomImage.id);
      redirectResponse.headers.set('X-Image-PublicId', randomImage.publicId);
      redirectResponse.headers.set('X-Image-Mode', 'direct-response');
      metrics.setMeta('mode', 'redirect');
      return attachPerfHeadersToResponse(redirectResponse, metrics);
    }

    if (autoManagedResponseFlow) {
      return serveRandomResponse(request, {
        imageId: randomImage.id,
        image: randomImage,
        requireDirectResponseEnabled: false,
        requestPath: '/api/random',
        metrics
      });
    }

    // 如果是 Telegram 直连图床，则直接流式回传图片，避免 302 暴露 token 且不整图占内存
    if (isTelegramSelectedImage) {
      const mimeType = getMimeTypeFromUrl(randomImage.url);
      const downloaded = await metrics.time('origin.telegram_download', async () => (
        downloadImageStreamWithCandidates(randomImage, {
          request,
          baseMimeType: mimeType,
          logType: 'api_random_download',
          logPrefix: '随机端点图片下载'
        })
      ));

      logger.apiResponse('GET', '/api/random', 200, Math.round(metrics.finish().totalMs), {
        imageId: randomImage.id,
        imageSize: downloaded.contentLength,
        mimeType: downloaded.mimeType,
        mode: 'stream',
        via: downloaded.reason,
        url: redactTelegramBotTokenInUrl(downloaded.usedUrl)
      });

      const streamHeaders: Record<string, string> = {
        'Content-Type': downloaded.mimeType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'X-Image-Id': randomImage.id,
        'X-Image-PublicId': randomImage.publicId,
        'X-Transfer-Mode': 'stream'
      };
      if (typeof downloaded.contentLength === 'number' && downloaded.contentLength > 0) {
        streamHeaders['Content-Length'] = downloaded.contentLength.toString();
      }

      metrics.setMeta('mode', 'stream');
      return attachPerfHeadersToResponse(new NextResponse(downloaded.stream, {
        status: 200,
        headers: streamHeaders
      }), metrics);
    }

    // 重定向到图片URL（正确方式：第二个参数为状态码，额外头部手动设置）
    // 如果是站内相对路径，转换为绝对URL
    const finalRedirectUrl = secureImageUrl.startsWith('http')
      ? secureImageUrl
      : new URL(secureImageUrl, request.url).toString();

    // 记录成功响应（此处一定是 302 跳转路径）
    logger.apiResponse('GET', '/api/random', 302, Math.round(metrics.finish().totalMs), {
      imageId: randomImage.id,
      redirectUrl: redactTelegramBotTokenInUrl(finalRedirectUrl)
    });

    const redirectResponse = NextResponse.redirect(finalRedirectUrl, 302);
    redirectResponse.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    redirectResponse.headers.set('Pragma', 'no-cache');
    redirectResponse.headers.set('Expires', '0');
    redirectResponse.headers.set('Referrer-Policy', 'no-referrer');
    redirectResponse.headers.set('X-Image-Id', randomImage.id);
    redirectResponse.headers.set('X-Image-PublicId', randomImage.publicId);
    metrics.setMeta('mode', 'redirect_fast');
    return attachPerfHeadersToResponse(redirectResponse, metrics);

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

/**
 * 验证和解析请求参数
 */
async function validateAndParseParams(
  queryParams: Record<string, string>,
  apiConfig: any
): Promise<{ allowedGroupIds: string[]; allowedProviders: string[]; hasInvalidParams: boolean }> {
  const allowedGroupIds: string[] = [];
  const allowedProviders: string[] = [];
  let hasInvalidParams = false;

  // 保留查询参数（不参与业务参数校验）
  const RESERVED_PARAMS = new Set(['key', 'response', 'origin', 'format', 'quality', 't', 'orientation', 'width', 'height', 'fit', 'opacity', 'bgColor', 'timeWindow', 'timeWeight', 'timeStart', 'timeEnd', 'timeZone']);

  // 如果没有配置允许的参数，则允许所有请求
  if (!apiConfig.allowedParameters || apiConfig.allowedParameters.length === 0) {
    return { allowedGroupIds: [], allowedProviders: [], hasInvalidParams: false };
  }

  // 检查每个查询参数
  for (const [paramName, paramValue] of Object.entries(queryParams)) {
    // 跳过保留参数
    if (RESERVED_PARAMS.has(paramName)) {
      continue;
    }
    // 查找对应的参数配置
    const paramConfig = apiConfig.allowedParameters.find(
      (p: any) => p.name === paramName && p.isEnabled
    );

    if (!paramConfig) {
      // 参数未配置或已禁用，标记为无效
      logger.warn('未配置的参数', {
        type: 'api_validation',
        param: paramName,
        value: paramValue
      });
      hasInvalidParams = true;
      continue;
    }

    // 检查参数值是否在允许范围内
    if (!paramConfig.allowedValues.includes(paramValue)) {
      logger.warn('参数值不在允许范围内', {
        type: 'api_validation',
        param: paramName,
        value: paramValue,
        allowedValues: paramConfig.allowedValues
      });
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

async function legacyGetRandomImageFromGroups(
  groupIds: string[],
  orientation?: OrientationParam,
  provider?: string
) {
  const randomOptions = orientation ? { orientation } : undefined;
  if (groupIds.length === 0) {
    const images = await databaseService.getRandomImagesIncludingTelegram(1, undefined, randomOptions, provider);
    return images[0] || null;
  }

  const randomGroupIndex = Math.floor(Math.random() * groupIds.length);
  const selectedGroupId = groupIds[randomGroupIndex];
  const images = await databaseService.getRandomImagesIncludingTelegram(1, selectedGroupId, randomOptions, provider);
  const image = images[0] || null;

  if (!image && groupIds.length > 1) {
    for (const groupId of groupIds) {
      if (groupId === selectedGroupId) {
        continue;
      }
      const fallbackImages = await databaseService.getRandomImagesIncludingTelegram(1, groupId, randomOptions, provider);
      const fallbackImage = fallbackImages[0] || null;
      if (fallbackImage) {
        return fallbackImage;
      }
    }
  }

  return image;
}

async function legacyGetRandomImageFromGroupsAndProviders(
  groupIds: string[],
  providers: string[],
  orientation?: OrientationParam
) {
  const uniqueProviders = [...new Set((providers || []).filter(Boolean))];
  if (uniqueProviders.length === 0) {
    return legacyGetRandomImageFromGroups(groupIds, orientation);
  }

  const randomProviderIndex = Math.floor(Math.random() * uniqueProviders.length);
  const selectedProvider = uniqueProviders[randomProviderIndex];
  const tryProviders = [selectedProvider, ...uniqueProviders.filter((provider) => provider !== selectedProvider)];

  for (const provider of tryProviders) {
    const image = await legacyGetRandomImageFromGroups(groupIds, orientation, provider);
    if (image) {
      return image;
    }
  }

  return null;
}

async function selectRandomImageForRequest(params: {
  count?: number;
  groupIds?: string[];
  orientation?: OrientationParam;
  providers?: string[];
  includeTelegram?: boolean;
  excludeNodeProviders?: ExcludedNodeProvider[];
  timeWeighting?: TimeWeightingOptions;
  metrics?: { addDbQueries: (count?: number) => void };
}) {
  const excludeOwnerNodeIds = await getExplicitlyOfflineNodeIds();
  const excludeNodeProviders = params.excludeNodeProviders || [];
  const selector = (databaseService as any).selectRandomImages;
  if (typeof selector === 'function') {
    return selector.call(databaseService, {
      ...params,
      excludeOwnerNodeIds,
      excludeNodeProviders
    });
  }

  if (params.timeWeighting) {
    throw new AppError(
      ErrorType.INTERNAL_ERROR,
      '当前数据库服务不支持时间窗口加权随机',
      500
    );
  }

  const image = await legacyGetRandomImageFromGroupsAndProviders(
    params.groupIds || [],
    params.providers || [],
    params.orientation
  );
  const filteredImage = image
    && !(image.ownerNodeId && excludeOwnerNodeIds.includes(image.ownerNodeId))
    && !isExcludedByNodeProvider(image, excludeNodeProviders)
    ? image
    : null;

  return {
    images: filteredImage ? [filteredImage] : [],
    queryCount: 0,
    candidateCount: filteredImage ? 1 : 0
  };
}

function parseOrientation(raw: string | null): OrientationParam | undefined {
  if (!raw) return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === 'landscape' || normalized === 'portrait' || normalized === 'square') {
    return normalized;
  }
  throw new AppError(
    ErrorType.VALIDATION_ERROR,
    'orientation 仅支持 landscape/portrait/square',
    400,
  );
}

// 应用安全中间件和错误处理
export const GET = withErrorHandler(
  withSecurity({
    rateLimit: 'public',
    allowedMethods: ['GET'],
    enableAccessLog: true // 启用访问日志记录
  })(getRandomImage)
);

function isTelegramImage(image: any, secureUrl: string): boolean {
  if (image?.primaryProvider === 'telegram') return true;
  if (secureUrl.includes('api.telegram.org/file/bot')) return true;
  if (secureUrl.includes('/api/telegram/image')) return true;
  return false;
}
