/**
 * Telegram 请求代理工具
 * 为发往 https://api.telegram.org 的请求按需附加 undici ProxyAgent（进程级单例复用）
 * 只在服务端环境（Node.js Runtime）下使用
 */

let cachedProxyUrl: string | null = null;
let cachedProxyAgent: unknown | null = null;

function getOrCreateProxyAgent(proxyUrl: string): unknown | null {
  if (cachedProxyAgent && cachedProxyUrl === proxyUrl) {
    return cachedProxyAgent;
  }

  try {
    // 动态引入，避免类型依赖，并且只在服务端执行
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const undici = require('undici');
    if (undici?.ProxyAgent) {
      const previousAgent = cachedProxyAgent as { close?: () => Promise<void> | void } | null;
      const agent = new undici.ProxyAgent(proxyUrl);
      cachedProxyUrl = proxyUrl;
      cachedProxyAgent = agent;
      // 仅在 proxyUrl 变更时尝试温和关闭旧实例，避免泄露连接池
      if (previousAgent && typeof previousAgent.close === 'function') {
        try {
          const maybePromise = previousAgent.close();
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
            (maybePromise as Promise<void>).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
      return agent;
    }
  } catch {
    // 代理不可用时静默回退为直连
  }

  return null;
}

/**
 * 重置缓存的 ProxyAgent（仅用于测试）
 */
export function resetTelegramProxyAgentForTests(): void {
  cachedProxyUrl = null;
  cachedProxyAgent = null;
}

/**
 * 对 Telegram Bot 直连 URL 做脱敏（bot<TOKEN> -> bot***）
 * 仅用于日志/错误信息；不影响实际请求
 */
export function redactTelegramBotTokenInUrl(url: string): string {
  if (!url) return url;
  // https://api.telegram.org/file/bot<TOKEN>/...
  // https://api.telegram.org/bot<TOKEN>/...
  return url
    .replace(/(api\.telegram\.org\/file\/bot)[^/]+/ig, '$1***')
    .replace(/(api\.telegram\.org\/bot)[^/]+/ig, '$1***');
}

/**
 * 脱敏 Telegram Bot Token（默认保留前后各4位；可通过 options 调整）
 */
export function maskTelegramBotToken(
  token: string,
  options: { prefixLen?: number; suffixLen?: number } = {}
): string {
  const prefixLen = options.prefixLen ?? 4;
  const suffixLen = options.suffixLen ?? 4;

  if (!token) return '****';
  if (prefixLen < 0 || suffixLen < 0) return '****';

  // 过短时直接整体脱敏
  if (token.length <= prefixLen + suffixLen) return '****';

  const head = prefixLen > 0 ? token.substring(0, prefixLen) : '';
  const tail = suffixLen > 0 ? token.substring(token.length - suffixLen) : '';
  return suffixLen > 0 ? `${head}...${tail}` : `${head}...`;
}

/**
 * 为指定 URL 构造带 Telegram 代理的 RequestInit
 * - 仅当启用 TELEGRAM_PROXY_ENABLED 且 TELEGRAM_PROXY_URL 有值时生效
 * - 仅匹配 api.telegram.org 域名
 * - 复用进程级单例 ProxyAgent，避免每次请求泄漏连接池与重复握手
 * - 失败时静默回退为直连，请求方逻辑不受影响
 */
export function buildFetchInitFor(url: string, extra: RequestInit = {}): RequestInit {
  const proxyEnabled = process.env.TELEGRAM_PROXY_ENABLED === 'true';
  const proxyUrl = process.env.TELEGRAM_PROXY_URL || '';

  if (
    proxyEnabled &&
    proxyUrl &&
    /^https?:\/\/api\.telegram\.org\//i.test(url)
  ) {
    const dispatcher = getOrCreateProxyAgent(proxyUrl);
    if (dispatcher) {
      return { dispatcher, ...extra } as RequestInit;
    }
  }

  return { ...extra } as RequestInit;
}


