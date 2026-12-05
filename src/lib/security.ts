/**
 * 安全中间件
 * 提供API限流、安全头设置和请求验证功能
 */

import { NextRequest, NextResponse } from 'next/server';
import { AppError, ErrorType } from '@/types/errors';
import { isIPBanned, getIPRateLimit, checkIPTotalLimit } from './ip-management';
import { logAccess } from './access-tracking';
import { evaluatePublicRiskControl, GUARD_RATE_LIMIT } from './risk-control';

// 限流存储 (内存存储，带上限与均摊清理，生产多实例环境建议使用Redis)
const rateLimitStore = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_MAX_ENTRIES = 50_000;
const RATE_LIMIT_CLEANUP_INTERVAL_MS = 30_000;
const RATE_LIMIT_CLEANUP_WRITE_THRESHOLD = 500;
let lastRateLimitCleanupAt = 0;
let rateLimitWritesSinceCleanup = 0;

const DEFAULT_UPLOAD_RATE_LIMIT_MAX = 180;

function parsePositiveIntegerEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getUploadRateLimitMax(): number {
  return parsePositiveIntegerEnv(process.env.UPLOAD_RATE_LIMIT_MAX, DEFAULT_UPLOAD_RATE_LIMIT_MAX);
}

/**
 * 限流配置
 */
interface RateLimitConfig {
  windowMs: number; // 时间窗口（毫秒）
  maxRequests: number; // 最大请求数
  message?: string; // 限流消息
}

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetTime: number;
  reason?: string;
  statusCode?: number;
}

/**
 * 默认限流配置
 */
const DEFAULT_RATE_LIMITS: Record<string, RateLimitConfig> = {
  // 公开API限流 - 每分钟60次请求
  public: {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: 'API请求过于频繁，请稍后再试'
  },
  // 管理API限流 - 每分钟120次请求
  admin: {
    windowMs: 60 * 1000,
    maxRequests: 120,
    message: '管理API请求过于频繁，请稍后再试'
  },
  // 上传API限流 - 默认每分钟180次请求（支持批量上传，可通过 UPLOAD_RATE_LIMIT_MAX 配置）
  upload: {
    windowMs: 60 * 1000,
    maxRequests: DEFAULT_UPLOAD_RATE_LIMIT_MAX,
    message: '上传请求过于频繁，请稍后再试'
  }
};

function resolveRateLimitConfig(
  rateLimitOption: keyof typeof DEFAULT_RATE_LIMITS | RateLimitConfig
): RateLimitConfig {
  if (typeof rateLimitOption !== 'string') {
    return rateLimitOption;
  }
  if (rateLimitOption === 'upload') {
    return {
      ...DEFAULT_RATE_LIMITS.upload,
      maxRequests: getUploadRateLimitMax()
    };
  }
  return DEFAULT_RATE_LIMITS[rateLimitOption] ?? DEFAULT_RATE_LIMITS.public;
}

function collectConfiguredConnectOrigins(): string[] {
  const origins = new Set<string>();

  const addOrigin = (value?: string | null) => {
    if (!value || value === '*') return;
    try {
      origins.add(new URL(value).origin);
    } catch {
      // 忽略非法 URL 配置
    }
  };

  (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .forEach(addOrigin);

  addOrigin(process.env.PUBLIC_API_BASE_URL);
  addOrigin(process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL);

  const rawNodes = process.env.NEXT_PUBLIC_BACKEND_NODES;
  if (rawNodes) {
    try {
      const parsed = JSON.parse(rawNodes);
      if (Array.isArray(parsed)) {
        parsed.forEach((node) => {
          if (node && typeof node.baseUrl === 'string') {
            addOrigin(node.baseUrl);
          }
        });
      }
    } catch {
      rawNodes.split(',').forEach((part) => {
        const [, maybeName, maybeBaseUrl] = part.split('|').map((value) => value?.trim());
        addOrigin(maybeBaseUrl || maybeName);
      });
    }
  }

  return Array.from(origins);
}

let cachedCspEnvFingerprint: string | null = null;
let cachedCspHeaderValue: string = '';

function getCspHeaderValue(): string {
  const tgStateBaseUrl = process.env.TGSTATE_BASE_URL || '';
  const corsOrigins = process.env.CORS_ALLOWED_ORIGINS || '';
  const publicBase = process.env.PUBLIC_API_BASE_URL || '';
  const nextPublicBase = process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL || '';
  const rawNodes = process.env.NEXT_PUBLIC_BACKEND_NODES || '';
  const fingerprint = `${tgStateBaseUrl}\0${corsOrigins}\0${publicBase}\0${nextPublicBase}\0${rawNodes}`;

  if (cachedCspEnvFingerprint === fingerprint) {
    return cachedCspHeaderValue;
  }

  let tgStateDomain = '';
  if (tgStateBaseUrl) {
    try {
      tgStateDomain = new URL(tgStateBaseUrl).origin;
    } catch {
      // 忽略非法 TGSTATE_BASE_URL，避免崩溃
    }
  }
  const configuredConnectOrigins = collectConfiguredConnectOrigins();
  const extraOrigins = configuredConnectOrigins.length ? ` ${configuredConnectOrigins.join(' ')}` : '';

  cachedCspHeaderValue = `
      default-src 'self';
      img-src 'self' https: data: blob:${extraOrigins};
      connect-src 'self' https://api.telegram.org https://res.cloudinary.com${tgStateDomain ? ` ${tgStateDomain}` : ''}${extraOrigins};
      script-src 'self' 'unsafe-inline' 'unsafe-eval';
      style-src 'self' 'unsafe-inline';
      font-src 'self' data:;
    `.replace(/\n/g, '');
  cachedCspEnvFingerprint = fingerprint;
  return cachedCspHeaderValue;
}

/**
 * 获取客户端IP地址
 */
function getClientIP(request: NextRequest): string {
  const headers = request?.headers;
  if (!headers || typeof headers.get !== 'function') {
    return 'unknown';
  }
  // 检查各种可能的IP头
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }

  const realIP = headers.get('x-real-ip');
  if (realIP) {
    return realIP;
  }

  const cfConnectingIP = headers.get('cf-connecting-ip');
  if (cfConnectingIP) {
    return cfConnectingIP;
  }

  // 回退到默认值
  return 'unknown';
}

/**
 * 清理过期的限流记录（均摊周期触发 + 上限 LRU 驱逐）
 */
function maybeCleanupRateLimitStore(now: number): void {
  rateLimitWritesSinceCleanup += 1;
  const shouldSweep =
    rateLimitStore.size >= RATE_LIMIT_MAX_ENTRIES ||
    rateLimitWritesSinceCleanup >= RATE_LIMIT_CLEANUP_WRITE_THRESHOLD ||
    now - lastRateLimitCleanupAt >= RATE_LIMIT_CLEANUP_INTERVAL_MS;

  if (!shouldSweep) {
    return;
  }

  lastRateLimitCleanupAt = now;
  rateLimitWritesSinceCleanup = 0;

  for (const [key, data] of rateLimitStore.entries()) {
    if (now > data.resetTime) {
      rateLimitStore.delete(key);
    }
  }

  while (rateLimitStore.size >= RATE_LIMIT_MAX_ENTRIES) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (oldestKey === undefined) break;
    rateLimitStore.delete(oldestKey);
  }
}

function setRateLimitEntry(key: string, entry: { count: number; resetTime: number }, now: number): void {
  maybeCleanupRateLimitStore(now);
  if (rateLimitStore.has(key)) {
    rateLimitStore.delete(key);
  }
  rateLimitStore.set(key, entry);
}

function chooseStricterRateLimit(base: RateLimitConfig, candidate: RateLimitConfig): RateLimitConfig {
  const baseRate = base.maxRequests / base.windowMs;
  const candidateRate = candidate.maxRequests / candidate.windowMs;
  if (candidateRate < baseRate) {
    return candidate;
  }
  if (candidateRate === baseRate && candidate.maxRequests < base.maxRequests) {
    return candidate;
  }
  return base;
}

/**
 * API限流中间件 (支持自定义IP限制)
 */
export function rateLimit(config: RateLimitConfig, options?: { enableRiskControl?: boolean }) {
  return async (request: NextRequest): Promise<RateLimitResult> => {
    const clientIP = getClientIP(request);

    // 检查IP是否被封禁
    const banned = await isIPBanned(clientIP);
    if (banned) {
      return {
        allowed: false,
        remaining: 0,
        resetTime: Date.now() + 60000,
        reason: 'IP已被封禁'
      };
    }

    // 单次查询自定义限流配置并复用给总量限制检查（避免每请求查库两次）
    const customLimit = await getIPRateLimit(clientIP);

    // 检查IP总访问量限制
    const totalLimit = await checkIPTotalLimit(clientIP, customLimit);
    if (totalLimit.exceeded) {
      return {
        allowed: false,
        remaining: 0,
        resetTime: Date.now() + 60000,
        reason: `已超过总访问量限制 (${totalLimit.limit})`
      };
    }

    const riskControl = options?.enableRiskControl
      ? await evaluatePublicRiskControl(clientIP)
      : null;
    if (riskControl?.whitelistOnlyBlocked) {
      return {
        allowed: false,
        remaining: 0,
        resetTime: Date.now() + 60000,
        reason: riskControl.reason || '当前处于白名单模式，仅白名单 IP 可以访问公开 API',
        statusCode: 403
      };
    }

    let effectiveConfig = customLimit ? {
      windowMs: customLimit.windowMs,
      maxRequests: customLimit.maxRequests,
      message: config.message
    } : config;
    if (riskControl?.guardLimited) {
      effectiveConfig = chooseStricterRateLimit(effectiveConfig, GUARD_RATE_LIMIT);
    }

    const pathname = request?.nextUrl?.pathname || '/';
    const key = `${clientIP}:${pathname}`;
    const now = Date.now();

    const existing = rateLimitStore.get(key);

    if (!existing || now > existing.resetTime) {
      // 新的时间窗口
      const resetTime = now + effectiveConfig.windowMs;
      setRateLimitEntry(key, { count: 1, resetTime }, now);
      return {
        allowed: true,
        remaining: effectiveConfig.maxRequests - 1,
        resetTime
      };
    }

    if (existing.count >= effectiveConfig.maxRequests) {
      // 超出限制
      return {
        allowed: false,
        remaining: 0,
        resetTime: existing.resetTime,
        reason: effectiveConfig.message || '请求过于频繁'
      };
    }

    // 增加计数并刷新 LRU 位置
    existing.count++;
    setRateLimitEntry(key, existing, now);

    return {
      allowed: true,
      remaining: effectiveConfig.maxRequests - existing.count,
      resetTime: existing.resetTime
    };
  };
}

/**
 * 创建限流响应
 */
export function createRateLimitResponse(
  message: string,
  resetTime: number,
  remaining: number = 0
): Response {
  const resetTimeSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
  
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        type: ErrorType.VALIDATION_ERROR,
        message,
        timestamp: new Date()
      }
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'X-RateLimit-Remaining': remaining.toString(),
        'X-RateLimit-Reset': resetTimeSeconds.toString(),
        'Retry-After': resetTimeSeconds.toString(),
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    }
  );
}

/**
 * 设置安全响应头
 */
export function setSecurityHeaders(response: Response): Response {
  // 防止XSS攻击
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-XSS-Protection', '1; mode=block');
  
  // 内容安全策略（缓存构建结果，避免每请求重复解析环境变量与 JSON）
  response.headers.set('Content-Security-Policy', getCspHeaderValue());
  
  // 严格传输安全
  if (process.env.NODE_ENV === 'production') {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }
  
  // 引用策略
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  
  // 权限策略
  response.headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()'
  );
  
  return response;
}

/**
 * 验证请求内容类型
 */
export function validateContentType(
  request: NextRequest,
  allowedTypes: string[]
): void {
  const contentType = request.headers.get('content-type');
  
  if (!contentType) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      '缺少Content-Type头',
      400
    );
  }
  
  const isAllowed = allowedTypes.some(type => 
    contentType.toLowerCase().includes(type.toLowerCase())
  );
  
  if (!isAllowed) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      `不支持的Content-Type: ${contentType}`,
      400
    );
  }
}

/**
 * 验证请求方法
 */
export function validateMethod(
  request: NextRequest,
  allowedMethods: string[]
): void {
  if (!allowedMethods.includes(request.method)) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      `不支持的HTTP方法: ${request.method}`,
      400
    );
  }
}

/**
 * 验证请求大小
 */
export function validateRequestSize(
  request: NextRequest,
  maxSizeBytes: number
): void {
  const contentLength = request.headers.get('content-length');
  
  if (contentLength) {
    const size = parseInt(contentLength, 10);
    if (size > maxSizeBytes) {
      throw new AppError(
        ErrorType.VALIDATION_ERROR,
        `请求体过大，最大允许 ${Math.round(maxSizeBytes / 1024 / 1024)}MB`,
        400
      );
    }
  }
}

/**
 * 安全中间件装饰器 (支持访问统计和IP管理)
 */
export function withSecurity(options: {
  rateLimit?: keyof typeof DEFAULT_RATE_LIMITS | RateLimitConfig;
  allowedMethods?: string[];
  allowedContentTypes?: string[];
  maxRequestSize?: number;
  enableAccessLog?: boolean; // 是否启用访问日志
}) {
  return function<T extends any[]>(
    handler: (...args: T) => Promise<Response>
  ) {
    return async (...args: T): Promise<Response> => {
      const startTime = Date.now();
      const request = args[0] as NextRequest;
      const clientIP = getClientIP(request);
      // 记录访问日志时包含查询参数，便于在风控热门路径中区分不同参数组合
      const pathname = request?.nextUrl?.pathname || '';
      const search = request?.nextUrl?.search || '';
      const pathWithQuery = pathname + search;
      const method = request?.method || 'GET';
      const userAgent = request?.headers?.get?.('user-agent') ?? null;

      try {
        // 验证HTTP方法
        if (options.allowedMethods && request?.method) {
          validateMethod(request, options.allowedMethods);
        }

        // 验证Content-Type
        if (options.allowedContentTypes && method !== 'GET') {
          validateContentType(request, options.allowedContentTypes);
        }

        // 验证请求大小
        if (options.maxRequestSize) {
          validateRequestSize(request, options.maxRequestSize);
        }

        // 应用限流
        if (options.rateLimit) {
          const config = resolveRateLimitConfig(options.rateLimit);
          const enableRiskControl = options.rateLimit === 'public';

          const rateLimitResult = await rateLimit(config, { enableRiskControl })(request);

          if (!rateLimitResult.allowed) {
            // 记录被限流的访问
            if (options.enableAccessLog !== false) {
              const responseTime = Date.now() - startTime;
              logAccess(clientIP, pathWithQuery, method, userAgent, rateLimitResult.statusCode || 429, responseTime).catch(console.error);
            }

            const message = rateLimitResult.reason || config.message || '请求过于频繁';
            if (rateLimitResult.statusCode === 403) {
              return setSecurityHeaders(createSecurityBlockResponse(message, 403));
            }
            const rateLimitResp = createRateLimitResponse(
              message,
              rateLimitResult.resetTime,
              rateLimitResult.remaining
            );
            return setSecurityHeaders(rateLimitResp);
          }

          // 添加限流头到响应
          const response = await handler(...args);
          response.headers.set('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
          response.headers.set('X-RateLimit-Reset', Math.max(1, Math.ceil((rateLimitResult.resetTime - Date.now()) / 1000)).toString());

          // 记录成功的访问
          if (options.enableAccessLog !== false) {
            const responseTime = Date.now() - startTime;
            logAccess(clientIP, pathWithQuery, method, userAgent, response.status, responseTime).catch(console.error);
          }

          // 直接返回响应，不尝试解析为JSON
          return setSecurityHeaders(response);
        }

        // 执行处理器并设置安全头
        const response = await handler(...args);

        // 记录成功的访问
        if (options.enableAccessLog !== false) {
          const responseTime = Date.now() - startTime;
          logAccess(clientIP, pathWithQuery, method, userAgent, response.status, responseTime).catch(console.error);
        }

        return setSecurityHeaders(response);

      } catch (error) {
        // 重要：这里的异常会被“吞掉并转成 500 JSON”，外层 withErrorHandler 无法拿到 error 实例。
        // 为了排查“偶发 500 但终端没有堆栈”的问题，必须在这里打印真实错误。
        try {
          console.error('[withSecurity] Unhandled error', {
            method,
            path: request?.nextUrl?.pathname,
            ip: clientIP,
            userAgent,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        } catch {
          // 忽略日志自身的异常
        }

        // 检查是否是AppError并获取正确的状态码
        const statusCode = error instanceof AppError ? error.statusCode : 500;

        // 记录错误的访问(使用正确的状态码)
        if (options.enableAccessLog !== false) {
          const responseTime = Date.now() - startTime;
          logAccess(clientIP, pathWithQuery, method, userAgent, statusCode, responseTime).catch(console.error);
        }

        // 检查是否是AppError
        if (error instanceof AppError) {
          const response = NextResponse.json(
            {
              success: false,
              error: {
                type: error.type,
                message: error.message,
                timestamp: new Date()
              }
            },
            { status: error.statusCode }
          );
          response.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
          response.headers.set('Pragma', 'no-cache');
          response.headers.set('Expires', '0');
          
          return setSecurityHeaders(response);
        }
        
        // 兼容测试环境的检查
        if (error && typeof error === 'object' && 'type' in error && 'message' in error) {
          const appError = error as AppError;
          const response = NextResponse.json(
            {
              success: false,
              error: {
                type: appError.type,
                message: appError.message,
                timestamp: new Date()
              }
            },
            { status: appError.type === ErrorType.UNAUTHORIZED ? 401 : 400 }
          );
          response.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
          response.headers.set('Pragma', 'no-cache');
          response.headers.set('Expires', '0');
          
          return setSecurityHeaders(response);
        }
        
        // 未知错误
        const response = NextResponse.json(
          {
            success: false,
            error: {
              type: ErrorType.INTERNAL_ERROR,
              message: '服务器内部错误',
              timestamp: new Date()
            }
          },
          { status: 500 }
        );
        response.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        response.headers.set('Pragma', 'no-cache');
        response.headers.set('Expires', '0');
        
        return setSecurityHeaders(response);
      }
    };
  };
}

/**
 * 获取限流统计信息
 */
export function getRateLimitStats(): Array<{
  key: string;
  count: number;
  resetTime: number;
  remaining: number;
}> {
  const stats: Array<{
    key: string;
    count: number;
    resetTime: number;
    remaining: number;
  }> = [];
  
  for (const [key, data] of rateLimitStore.entries()) {
    const [ip, path] = key.split(':');
    stats.push({
      key: `${ip} -> ${path}`,
      count: data.count,
      resetTime: data.resetTime,
      remaining: Math.max(0, DEFAULT_RATE_LIMITS.public.maxRequests - data.count)
    });
  }
  
  return stats;
}

/**
 * 清除所有限流记录
 */
export function clearRateLimitStore(): void {
  rateLimitStore.clear();
  lastRateLimitCleanupAt = 0;
  rateLimitWritesSinceCleanup = 0;
}

export function createSecurityBlockResponse(message: string, statusCode: number = 403): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        type: ErrorType.FORBIDDEN,
        message,
        timestamp: new Date()
      }
    }),
    {
      status: statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    }
  );
}
