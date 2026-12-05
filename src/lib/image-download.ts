/**
 * 共享的图片源拉取与候选回退模块
 * 统一 /api/random、/api/response、/api/random/response 的下载候选构建、超时控制、去重与流式拉取逻辑。
 */

import type { NextRequest } from 'next/server';
import { CloudinaryService } from '@/lib/cloudinary';
import { logger } from '@/lib/logger';
import { AppError, ErrorType } from '@/types/errors';
import { convertTgStateToProxyUrl, getFileExtensionFromUrl } from '@/lib/image-utils';
import { buildFetchInitFor, redactTelegramBotTokenInUrl } from '@/lib/telegram-proxy';
import {
  buildTelegramProxyPath,
  fetchTelegramImage,
  fetchTelegramImageStream,
  parseTelegramProxyUrl,
  toZeroCopyUint8Array
} from '@/lib/telegram-image-fetch';

export const DEFAULT_IMAGE_FETCH_TIMEOUT_MS = 15_000;

/**
 * 创建带超时的 AbortSignal（在 Node 18+/20+ 使用原生 AbortSignal.timeout，在 jsdom 等环境回退到 unref AbortController）
 */
export function createTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    return controller.signal;
  }
  return undefined;
}

export class HttpStatusError extends Error {
  status: number;
  statusText: string;
  url: string;

  constructor(status: number, statusText: string, url: string) {
    super(`HTTP ${status}: ${statusText}`);
    this.status = status;
    this.statusText = statusText;
    this.url = url;
  }
}

export interface DownloadCandidate {
  url: string;
  reason: string;
  preferCloudinary?: boolean;
}

export interface DownloadableImage {
  id?: string;
  publicId: string;
  url: string;
  primaryProvider?: string | null;
  telegramFileId?: string | null;
  telegramFilePath?: string | null;
  telegramBotToken?: string | null;
  storageMetadata?: string | null;
}

function safeRedactUrl(url: string): string {
  if (typeof redactTelegramBotTokenInUrl === 'function') {
    return redactTelegramBotTokenInUrl(url);
  }
  return url
    .replace(/(api\.telegram\.org\/file\/bot)[^/]+/ig, '$1***')
    .replace(/(api\.telegram\.org\/bot)[^/]+/ig, '$1***');
}

function getConfiguredTelegramTokens(): string[] {
  const raw = process.env.TELEGRAM_BOT_TOKENS || process.env.TELEGRAM_BOT_TOKEN || '';
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * 判断是否 Cloudinary 资源 URL
 */
export function isCloudinaryUrl(urlStr: string): boolean {
  try {
    const { hostname } = new URL(urlStr);
    if (hostname === 'res.cloudinary.com') {
      return true;
    }
    if (/^res-[1-5]\.cloudinary\.com$/i.test(hostname)) {
      return true;
    }
    const customHosts = (process.env.CLOUDINARY_ALLOWED_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    return customHosts.includes(hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 从 URL 准确推断 MIME 类型（通过 pathname 提取扩展名，避免被 query/hash 干扰）
 */
export function getMimeTypeFromUrl(url: string): string {
  const extension = getFileExtensionFromUrl(url);
  switch (extension) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'avif':
      return 'image/avif';
    case 'svg':
      return 'image/svg+xml';
    case 'bmp':
      return 'image/bmp';
    case 'ico':
      return 'image/x-icon';
    case 'tiff':
    case 'tif':
      return 'image/tiff';
    default:
      return 'image/jpeg';
  }
}

export function normalizeMimeType(mimeType: string | null | undefined, fallback: string): string {
  if (mimeType && mimeType.toLowerCase().startsWith('image/')) {
    return mimeType;
  }
  return fallback;
}

/**
 * 零拷贝将 Node Buffer 转为 Web ReadableStream（不复制底层字节）
 */
export function bufferToZeroCopyStream(buffer: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(toZeroCopyUint8Array(buffer));
      controller.close();
    }
  });
}

export function parseTelegramBotId(image: Pick<DownloadableImage, 'storageMetadata' | 'telegramBotToken'>): string | undefined {
  if (image.storageMetadata) {
    try {
      const meta = JSON.parse(image.storageMetadata);
      if (meta?.telegramBotId) {
        return String(meta.telegramBotId);
      }
    } catch {
      // ignore
    }
  }

  if (image.telegramBotToken) {
    const prefix = image.telegramBotToken.split(':')[0];
    if (/^\d+$/.test(prefix)) {
      return prefix;
    }
  }

  return undefined;
}

/**
 * 对站内代理路径做规范化去重 key，避免相对路径 /api/telegram/image?... 与绝对路径 https://host/api/telegram/image?... 重复拉取
 */
function buildCandidateDedupKey(url: string): string {
  const tgParams = parseTelegramProxyUrl(url);
  if (tgParams) {
    return `tg-proxy:${tgParams.fileId || ''}|${tgParams.botId || ''}|${tgParams.filePath || ''}`;
  }
  return url;
}

export function buildImageDownloadCandidates(
  image: DownloadableImage,
  options?: {
    request?: NextRequest;
    resolvedUrl?: string;
    includeCloudinaryPreference?: boolean;
  }
): DownloadCandidate[] {
  const candidates: DownloadCandidate[] = [];
  const botId = parseTelegramBotId(image);
  const envTokens = getConfiguredTelegramTokens();

  if (image.telegramFileId) {
    // 站内代理路径，下载时直接调用 fetchTelegramImage / fetchTelegramImageStream，不走 HTTP 自调用
    candidates.push({
      url: buildTelegramProxyPath({
        fileId: image.telegramFileId,
        botId,
        filePath: image.telegramFilePath
      }),
      reason: 'telegram-file-id'
    });
  }

  // 当库里保存了历史/已退出的 telegramBotToken（不在当前 env 中）或无 telegramFileId 时，保留直连回退
  if (image.telegramFilePath && image.telegramBotToken) {
    const tokenAlreadyInEnv = Boolean(image.telegramFileId) && envTokens.includes(image.telegramBotToken);
    if (!tokenAlreadyInEnv) {
      candidates.push({
        url: `https://api.telegram.org/file/bot${image.telegramBotToken}/${image.telegramFilePath}`,
        reason: 'telegram-direct-path'
      });
    }
  }

  let fallbackUrl = options?.resolvedUrl;
  if (!fallbackUrl && image.url) {
    let secureUrl = image.url.replace(/^http:/, 'https:');
    secureUrl = convertTgStateToProxyUrl(secureUrl);
    try {
      const urlObj = new URL(secureUrl, options?.request?.url ?? 'http://localhost');
      if (urlObj.pathname.startsWith('/api/telegram/image')) {
        if (image.telegramFilePath && !urlObj.searchParams.get('file_path')) {
          urlObj.searchParams.set('file_path', image.telegramFilePath);
        }
        if (botId && !urlObj.searchParams.get('bot_id')) {
          urlObj.searchParams.set('bot_id', botId);
        }
      }
      secureUrl = urlObj.toString();
    } catch {
      // ignore
    }
    fallbackUrl = secureUrl;
  }

  if (fallbackUrl) {
    candidates.push({
      url: fallbackUrl,
      reason: options?.resolvedUrl ? 'resolved-url' : 'stored-url',
      preferCloudinary: options?.includeCloudinaryPreference ? isCloudinaryUrl(fallbackUrl) : false
    });
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = buildCandidateDedupKey(candidate.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function downloadBufferedFromCandidate(
  candidate: DownloadCandidate,
  image: DownloadableImage,
  baseMimeType: string,
  options: {
    allowCloudinaryDirect?: boolean;
    timeoutMs: number;
  }
): Promise<{ buffer: Buffer; mimeType: string; usedUrl: string; reason: string }> {
  const telegramParams = parseTelegramProxyUrl(candidate.url);
  if (telegramParams) {
    const result = await fetchTelegramImage(telegramParams);
    if (!result.ok) {
      throw new HttpStatusError(result.status, String(result.body.error ?? ''), candidate.url);
    }
    return {
      buffer: Buffer.from(result.buffer),
      mimeType: normalizeMimeType(result.contentType, baseMimeType),
      usedUrl: candidate.url,
      reason: candidate.reason
    };
  }

  if (options.allowCloudinaryDirect && (candidate.preferCloudinary || isCloudinaryUrl(candidate.url))) {
    try {
      const buf = await CloudinaryService.getInstance().downloadImage(image.publicId);
      return { buffer: buf, mimeType: baseMimeType, usedUrl: candidate.url, reason: candidate.reason };
    } catch (err) {
      logger.warn('Cloudinary下载失败，使用URL回退获取', {
        type: 'api_download_fallback',
        error: err instanceof Error ? safeRedactUrl(err.message) : 'unknown',
        url: safeRedactUrl(candidate.url)
      });
    }
  }

  const resp = await fetch(
    candidate.url,
    buildFetchInitFor(candidate.url, {
      cache: 'no-store',
      signal: createTimeoutSignal(options.timeoutMs)
    } as RequestInit)
  );
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    throw new HttpStatusError(resp.status, resp.statusText, candidate.url);
  }
  const ab = await resp.arrayBuffer();
  const buffer = Buffer.from(ab);
  const mimeType = normalizeMimeType(resp.headers.get('content-type'), baseMimeType);
  return { buffer, mimeType, usedUrl: candidate.url, reason: candidate.reason };
}

function throwDownloadFailureError(
  lastStatus: number | undefined,
  lastUrl: string | undefined,
  lastError: unknown,
  notFoundIncludesStatus = false
): never {
  if (lastStatus === 404 || lastStatus === 410) {
    const safeUrl = lastUrl ? safeRedactUrl(lastUrl) : 'unknown';
    const message = notFoundIncludesStatus
      ? `源图返回 ${lastStatus} (${safeUrl})`
      : `源图返回 404 (${safeUrl})`;
    throw new AppError(ErrorType.NOT_FOUND, message, 404, {
      url: lastUrl ? safeRedactUrl(lastUrl) : lastUrl,
      status: lastStatus
    });
  }

  if (lastStatus && lastStatus >= 500) {
    throw new AppError(ErrorType.EXTERNAL_SERVICE_ERROR, `源图服务错误 (${lastStatus})`, 502, {
      url: lastUrl ? safeRedactUrl(lastUrl) : lastUrl,
      status: lastStatus
    });
  }

  throw new AppError(ErrorType.INTERNAL_ERROR, '下载图片失败', 500, {
    url: lastUrl ? safeRedactUrl(lastUrl) : lastUrl,
    status: lastStatus,
    error: safeRedactUrl(lastError instanceof Error ? lastError.message : String(lastError ?? ''))
  });
}

/**
 * 缓冲式下载图片（适用于需要缓存或 Sharp 变换的端点）
 */
export async function downloadImageWithCandidates(
  image: DownloadableImage,
  options: {
    request?: NextRequest;
    resolvedUrl?: string;
    baseMimeType: string;
    allowCloudinaryDirect?: boolean;
    logType?: string;
    logPrefix?: string;
    notFoundIncludesStatus?: boolean;
    timeoutMs?: number;
  }
): Promise<{ buffer: Buffer; mimeType: string; usedUrl: string; reason: string }> {
  const candidates = buildImageDownloadCandidates(image, {
    request: options.request,
    resolvedUrl: options.resolvedUrl,
    includeCloudinaryPreference: options.allowCloudinaryDirect
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
  const logType = options.logType ?? 'api_download';
  const logPrefix = options.logPrefix ?? '图片下载';

  let lastStatus: number | undefined;
  let lastUrl: string | undefined;
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      return await downloadBufferedFromCandidate(candidate, image, options.baseMimeType, {
        allowCloudinaryDirect: options.allowCloudinaryDirect,
        timeoutMs
      });
    } catch (err) {
      lastError = err;
      if (err instanceof HttpStatusError) {
        lastStatus = err.status;
        lastUrl = err.url;
        logger.warn(`${logPrefix}失败`, {
          type: logType,
          status: err.status,
          statusText: err.statusText,
          url: safeRedactUrl(err.url),
          reason: candidate.reason
        });
      } else {
        logger.warn(`${logPrefix}异常`, {
          type: logType,
          error: safeRedactUrl(err instanceof Error ? err.message : String(err)),
          url: safeRedactUrl(candidate.url),
          reason: candidate.reason
        });
      }
    }
  }

  throwDownloadFailureError(lastStatus, lastUrl, lastError, options.notFoundIncludesStatus);
}

/**
 * 流式下载图片（用于 /api/random 的 Telegram 直出透传，避免整图缓冲占用 RAM）
 */
export async function downloadImageStreamWithCandidates(
  image: DownloadableImage,
  options: {
    request?: NextRequest;
    baseMimeType: string;
    logType?: string;
    logPrefix?: string;
    timeoutMs?: number;
  }
): Promise<{
  stream: ReadableStream<Uint8Array>;
  mimeType: string;
  contentLength?: number;
  usedUrl: string;
  reason: string;
}> {
  const candidates = buildImageDownloadCandidates(image, { request: options.request });
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
  const logType = options.logType ?? 'api_random_download';
  const logPrefix = options.logPrefix ?? '随机端点图片下载';

  let lastStatus: number | undefined;
  let lastUrl: string | undefined;
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      const telegramParams = parseTelegramProxyUrl(candidate.url);
      if (telegramParams) {
        const result = await fetchTelegramImageStream(telegramParams);
        if (!result.ok) {
          throw new HttpStatusError(result.status, String(result.body.error ?? ''), candidate.url);
        }
        return {
          stream: result.stream,
          mimeType: normalizeMimeType(result.contentType, options.baseMimeType),
          contentLength: result.contentLength,
          usedUrl: candidate.url,
          reason: candidate.reason
        };
      }

      const resp = await fetch(
        candidate.url,
        buildFetchInitFor(candidate.url, {
          cache: 'no-store',
          signal: createTimeoutSignal(timeoutMs)
        } as RequestInit)
      );
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        throw new HttpStatusError(resp.status, resp.statusText, candidate.url);
      }

      const mimeType = normalizeMimeType(resp.headers.get('content-type'), options.baseMimeType);
      const rawLength = resp.headers.get('content-length');
      const parsedLength = rawLength ? Number.parseInt(rawLength, 10) : NaN;
      const contentLength = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;

      if (resp.body && typeof resp.body.getReader === 'function') {
        return {
          stream: resp.body as ReadableStream<Uint8Array>,
          mimeType,
          contentLength,
          usedUrl: candidate.url,
          reason: candidate.reason
        };
      }

      const ab = await resp.arrayBuffer();
      const buffer = Buffer.from(ab);
      return {
        stream: bufferToZeroCopyStream(buffer),
        mimeType,
        contentLength: contentLength ?? buffer.length,
        usedUrl: candidate.url,
        reason: candidate.reason
      };
    } catch (err) {
      lastError = err;
      if (err instanceof HttpStatusError) {
        lastStatus = err.status;
        lastUrl = err.url;
        logger.warn(`${logPrefix}失败`, {
          type: logType,
          status: err.status,
          statusText: err.statusText,
          url: safeRedactUrl(err.url),
          reason: candidate.reason
        });
      } else {
        logger.warn(`${logPrefix}异常`, {
          type: logType,
          error: safeRedactUrl(err instanceof Error ? err.message : String(err)),
          url: safeRedactUrl(candidate.url),
          reason: candidate.reason
        });
      }
    }
  }

  throwDownloadFailureError(lastStatus, lastUrl, lastError, false);
}
