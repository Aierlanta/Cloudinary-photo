/**
 * 安全响应头工具（Edge Runtime 安全，零 Node.js/数据库依赖）
 */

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
      worker-src 'self' blob:;
      style-src 'self' 'unsafe-inline';
      font-src 'self' data:;
    `.replace(/\n/g, '');
  cachedCspEnvFingerprint = fingerprint;
  return cachedCspHeaderValue;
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
