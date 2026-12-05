/**
 * Next.js 中间件
 * 处理全局安全头和请求预处理
 */

import { NextRequest, NextResponse } from 'next/server';
import { setSecurityHeaders } from '@/lib/security-headers';

const EXPOSED_CORS_HEADERS =
  'Retry-After, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-ID, X-Transfer-Mode, Content-Disposition';
const ALLOWED_CORS_HEADERS =
  'Content-Type, Authorization, X-Requested-With, X-Admin-Password';

let cachedCorsOriginsRaw: string | undefined;
let cachedCorsOrigins: string[] = [];

function getConfiguredCorsOrigins(): string[] {
  const raw = process.env.CORS_ALLOWED_ORIGINS || '';
  if (raw !== cachedCorsOriginsRaw) {
    cachedCorsOriginsRaw = raw;
    cachedCorsOrigins = raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return cachedCorsOrigins;
}

function resolveAllowedOrigin(request: NextRequest): string | null {
  const origin = request.headers.get('origin');
  const configuredOrigins = getConfiguredCorsOrigins();

  // 无 Origin（如同源导航、curl）：公共 API 放行
  if (!origin) {
    return '*';
  }
  if (configuredOrigins.includes('*')) {
    return '*';
  }
  if (configuredOrigins.includes(origin)) {
    return origin;
  }
  if (configuredOrigins.length === 0) {
    // 未配置白名单时按公共只读 API 处理。
    // 注意：绝不能直接反射任意 Origin，否则任何站点都能跨域读取响应。
    return '*';
  }
  // 已配置白名单但 Origin 不在其中：不下发 ACAO 头，浏览器将拦截跨域读取
  return null;
}

export function middleware(request: NextRequest) {
  // 创建响应
  const response = NextResponse.next();

  // 设置安全头（内部已缓存 CSP 字符串，避免重复解析环境变量）
  const secureResponse = setSecurityHeaders(response);

  // 添加CORS头（仅对API路由）
  if (request.nextUrl.pathname.startsWith('/api/')) {
    const allowedOrigin = resolveAllowedOrigin(request);
    if (allowedOrigin) {
      secureResponse.headers.set('Access-Control-Allow-Origin', allowedOrigin);
    }
    secureResponse.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    secureResponse.headers.set('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
    secureResponse.headers.set('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
    secureResponse.headers.set('Access-Control-Max-Age', '86400');
    secureResponse.headers.set('Vary', 'Origin');

    // 处理预检请求
    if (request.method === 'OPTIONS') {
      return new NextResponse(null, { status: 200, headers: secureResponse.headers });
    }
  }

  // 添加请求ID用于日志追踪
  const requestId = crypto.randomUUID();
  secureResponse.headers.set('X-Request-ID', requestId);

  return secureResponse;
}

// 配置中间件匹配路径
export const config = {
  matcher: [
    /*
     * 匹配所有请求路径，除了:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};