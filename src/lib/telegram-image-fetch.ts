/**
 * Telegram 图片获取（服务端直接调用）
 *
 * 原先 /api/response、/api/random 等通过 HTTP 自调用 /api/telegram/image 取图，
 * 但部署在反向代理后 request.url 会变成 https://localhost:PORT，自调用必然失败。
 * 这里把取图逻辑抽成普通函数，路由与各出图链路都直接调用。
 */

import { buildFetchInitFor, maskTelegramBotToken, redactTelegramBotTokenInUrl } from '@/lib/telegram-proxy';

export const TELEGRAM_PROXY_PATH = '/api/telegram/image';

export interface TelegramImageParams {
  fileId?: string | null;
  botId?: string | null;
  filePath?: string | null;
}

export type TelegramImageResult =
  | { ok: true; buffer: ArrayBuffer; contentType: string; filePath: string }
  | { ok: false; status: number; body: Record<string, string | undefined> };

export type TelegramImageStreamResult =
  | {
      ok: true;
      stream: ReadableStream<Uint8Array>;
      contentType: string;
      filePath: string;
      contentLength?: number;
    }
  | { ok: false; status: number; body: Record<string, string | undefined> };

interface TelegramFileResponse {
  ok: boolean;
  result?: {
    file_id: string;
    file_unique_id: string;
    file_size: number;
    file_path: string;
  };
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

interface CachedFilePathEntry {
  filePath: string;
  token: string;
  expiresAt: number;
}

interface GetFileResult {
  success: boolean;
  filePath?: string;
  error?: string;
  status?: number;
  description?: string;
}

// Telegram Bot API 保证 file_path 至少有效 1 小时，本地缓存 45 分钟并在 404/410 时立即失效
const FILE_PATH_CACHE_TTL_MS = 45 * 60 * 1000;
const MAX_CACHE_SIZE = 1000;
const MIN_SNIFF_BYTES = 16;

function getTokenList(): string[] {
  const tokens = process.env.TELEGRAM_BOT_TOKENS || process.env.TELEGRAM_BOT_TOKEN || '';
  return tokens
    .split(',')
    .map(t => t.trim())
    .filter(t => t.length > 0);
}

// 轮询索引（进程内），用于分摊负载
let currentTokenIndex = 0;

// 缓存：token -> botId，以及 botId -> token
const tokenToBotId = new Map<string, string>();
const botIdToToken = new Map<string, string>();
const inflightBotIdLookups = new Map<string, Promise<string | null>>();

// 缓存：file_id -> token（LRU），命中后可避免轮询造成的 400 抖动
const fileIdToToken = new Map<string, string>();

// 缓存：file_id -> { filePath, token, expiresAt }（LRU + TTL），避免重复调用 getFile
const fileIdToFilePath = new Map<string, CachedFilePathEntry>();

// 并发合并：同一 (token, fileId) 的 getFile 请求共享同一个 Promise
const inflightGetFile = new Map<string, Promise<GetFileResult>>();

/**
 * 重置模块内部缓存（仅用于单元测试）
 */
export function resetTelegramImageFetchCachesForTests(): void {
  currentTokenIndex = 0;
  tokenToBotId.clear();
  botIdToToken.clear();
  inflightBotIdLookups.clear();
  fileIdToToken.clear();
  fileIdToFilePath.clear();
  inflightGetFile.clear();
}

/**
 * 零拷贝将 Node Buffer 转为 Uint8Array 视图（避免 new Uint8Array(buffer) 全量拷贝）
 */
export function toZeroCopyUint8Array(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * 校验 Telegram file_path 合法性，防止路径遍历（..）、前导斜杠、反斜杠或控制字符注入
 */
export function isSafeTelegramFilePath(filePath: string): boolean {
  if (!filePath || filePath.length > 512) return false;
  if (/[\u0000-\u001F\u007F]/.test(filePath)) return false;
  if (filePath.startsWith('/') || filePath.includes('\\')) return false;
  if (filePath.includes('?') || filePath.includes('#')) return false;
  const segments = filePath.split('/');
  if (segments.some(seg => seg.length === 0 || seg === '.' || seg === '..')) {
    return false;
  }
  return true;
}

/**
 * 生成站内代理路径 /api/telegram/image?file_id=...（相对路径，不依赖 request.url）
 */
export function buildTelegramProxyPath(params: TelegramImageParams): string {
  const sp = new URLSearchParams();
  if (params.fileId) sp.set('file_id', params.fileId);
  if (params.botId) sp.set('bot_id', params.botId);
  if (params.filePath) sp.set('file_path', params.filePath);
  return `${TELEGRAM_PROXY_PATH}?${sp.toString()}`;
}

/**
 * 如果 URL（相对或绝对）指向站内 /api/telegram/image，解析出参数；否则返回 null
 */
export function parseTelegramProxyUrl(url: string): TelegramImageParams | null {
  try {
    const parsed = new URL(url, 'http://localhost');
    if (parsed.pathname !== TELEGRAM_PROXY_PATH) return null;
    const params = {
      fileId: parsed.searchParams.get('file_id'),
      botId: parsed.searchParams.get('bot_id'),
      filePath: parsed.searchParams.get('file_path')
    };
    return params.fileId || params.filePath ? params : null;
  } catch {
    return null;
  }
}

/**
 * 当上游返回 application/octet-stream 时，根据文件头（magic bytes）猜测真实图片类型。
 * 仅识别常见光栅格式；无法识别则返回 null，保持 octet-stream（避免潜在 XSS 风险）。
 */
export function sniffImageContentType(input: ArrayBuffer | Uint8Array): string | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // GIF: "GIF87a" / "GIF89a"
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // AVIF: ISO BMFF, "ftyp" + brand "avif"/"avis"
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }

  // BMP: "BM"
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }

  // ICO: 00 00 01 00
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon';
  }

  // TIFF: "II*\0" or "MM\0*"
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return 'image/tiff';
  }

  return null;
}

function normalizeDownloadedContentType(rawHeader: string | null, headBytes: ArrayBuffer | Uint8Array): string {
  let contentType = rawHeader || 'application/octet-stream';
  // 安全检查：如果不是图片且不是 octet-stream，强制设为 octet-stream 以避免浏览器渲染 HTML/JS
  if (!contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
    contentType = 'application/octet-stream';
  }
  // Telegram 有时会返回 octet-stream，但实际上是图片；这里按 magic-bytes 纠正类型
  if (contentType === 'application/octet-stream') {
    const sniffed = sniffImageContentType(headBytes);
    if (sniffed) contentType = sniffed;
  }
  return contentType;
}

function getCachedTokenForFileId(fileId: string): string | undefined {
  const token = fileIdToToken.get(fileId);
  if (!token) return undefined;
  // LRU touch
  fileIdToToken.delete(fileId);
  fileIdToToken.set(fileId, token);
  return token;
}

function cacheFileIdToken(fileId: string, token: string): void {
  if (fileIdToToken.has(fileId)) {
    fileIdToToken.delete(fileId);
  } else if (fileIdToToken.size >= MAX_CACHE_SIZE) {
    const firstKey = fileIdToToken.keys().next().value;
    if (firstKey) fileIdToToken.delete(firstKey);
  }
  fileIdToToken.set(fileId, token);
}

function getCachedFilePath(fileId: string): CachedFilePathEntry | undefined {
  const entry = fileIdToFilePath.get(fileId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    fileIdToFilePath.delete(fileId);
    return undefined;
  }
  // LRU touch
  fileIdToFilePath.delete(fileId);
  fileIdToFilePath.set(fileId, entry);
  return entry;
}

function cacheFilePath(fileId: string, filePath: string, token: string): void {
  if (fileIdToFilePath.has(fileId)) {
    fileIdToFilePath.delete(fileId);
  } else if (fileIdToFilePath.size >= MAX_CACHE_SIZE) {
    const firstKey = fileIdToFilePath.keys().next().value;
    if (firstKey) fileIdToFilePath.delete(firstKey);
  }
  fileIdToFilePath.set(fileId, {
    filePath,
    token,
    expiresAt: Date.now() + FILE_PATH_CACHE_TTL_MS
  });
}

function invalidateCachedFilePath(fileId: string): void {
  fileIdToFilePath.delete(fileId);
}

/**
 * 预热 Telegram file_id -> (token, file_path) 内存缓存（45 分钟 LRU+TTL）
 * 上传完成解析出 file_path 后立即写入，使首次访问/缩略图加载跳过 getFile 调用
 */
export function primeTelegramFilePathCache(fileId: string, token: string, filePath: string): void {
  if (
    typeof fileId !== 'string' ||
    fileId.trim().length === 0 ||
    typeof token !== 'string' ||
    token.trim().length === 0 ||
    typeof filePath !== 'string' ||
    !isSafeTelegramFilePath(filePath)
  ) {
    return;
  }
  cacheFileIdToken(fileId, token);
  cacheFilePath(fileId, filePath, token);
}

function extractBotIdFromTokenPrefix(token: string): string | null {
  const colonIdx = token.indexOf(':');
  if (colonIdx <= 0) return null;
  const prefix = token.slice(0, colonIdx);
  return /^\d+$/.test(prefix) ? prefix : null;
}

async function fetchBotIdForToken(token: string): Promise<string | null> {
  const inflight = inflightBotIdLookups.get(token);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const url = `https://api.telegram.org/bot${token}/getMe`;
      const resp = await fetch(
        url,
        buildFetchInitFor(url, { signal: AbortSignal.timeout(5000), cache: 'no-store' } as RequestInit)
      );
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        return null;
      }
      const data = await resp.json();
      if (!data?.ok || !data?.result?.id) return null;
      return String(data.result.id);
    } catch {
      return null;
    } finally {
      inflightBotIdLookups.delete(token);
    }
  })();

  inflightBotIdLookups.set(token, task);
  return task;
}

async function ensureBotIdMappingForToken(token: string): Promise<void> {
  if (tokenToBotId.has(token)) return;
  const prefixBotId = extractBotIdFromTokenPrefix(token);
  if (prefixBotId) {
    tokenToBotId.set(token, prefixBotId);
    botIdToToken.set(prefixBotId, token);
    return;
  }
  const botId = await fetchBotIdForToken(token);
  if (botId) {
    tokenToBotId.set(token, botId);
    botIdToToken.set(botId, token);
  }
}

async function resolveTokenByBotId(botId: string, tokens: string[]): Promise<string | null> {
  const cached = botIdToToken.get(botId);
  if (cached && tokens.includes(cached)) {
    return cached;
  }

  // 优先从 token 前缀 (<botId>:<secret>) 本地解析，零网络开销
  for (const token of tokens) {
    const prefixBotId = extractBotIdFromTokenPrefix(token);
    if (prefixBotId) {
      tokenToBotId.set(token, prefixBotId);
      botIdToToken.set(prefixBotId, token);
      if (prefixBotId === botId) {
        return token;
      }
    }
  }

  // 若仍有无法从前缀解析的 token，才回退到 getMe
  const unresolved = tokens.filter(t => !tokenToBotId.has(t));
  if (unresolved.length > 0) {
    await Promise.all(unresolved.map(t => ensureBotIdMappingForToken(t)));
  }
  const resolved = botIdToToken.get(botId);
  return resolved && tokens.includes(resolved) ? resolved : null;
}

/**
 * 构建去重的轮询 Token 顺序（跳过已尝试过的 token）
 */
function getRoundRobinTokens(tokens: string[], skipTokens: Set<string>): string[] {
  if (tokens.length === 0) return [];
  const start = currentTokenIndex % tokens.length;
  currentTokenIndex = (currentTokenIndex + 1) % tokens.length;
  const ordered: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[(start + i) % tokens.length];
    if (!skipTokens.has(token)) {
      ordered.push(token);
    }
  }
  return ordered;
}

/**
 * 尝试获取 Telegram 文件路径，包含重试逻辑与同 (token, fileId) 并发合并
 * 针对 "temporarily unavailable"、429 或网络错误进行重试
 */
async function fetchTelegramFilePathUncached(token: string, fileId: string, maxRetries = 3): Promise<GetFileResult> {
  let lastError: unknown;
  let lastStatus: number | undefined;
  let lastDesc: string | undefined;

  for (let i = 0; i < maxRetries; i++) {
    try {
      const getFileUrl = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`;
      const resp = await fetch(
        getFileUrl,
        buildFetchInitFor(getFileUrl, { signal: AbortSignal.timeout(10000), cache: 'no-store' } as RequestInit)
      );

      lastStatus = resp.status;

      if (resp.ok) {
        const data: TelegramFileResponse = await resp.json();
        if (data.ok && data.result) {
          return { success: true, filePath: data.result.file_path };
        }
        lastDesc = data.description;
        // 检查是否为临时不可用
        if (lastDesc && lastDesc.includes('temporarily unavailable')) {
          console.warn(`[Telegram Image Proxy] Token ${maskTelegramBotToken(token, { prefixLen: 5, suffixLen: 0 })} 遇到临时不可用 (Retry ${i + 1}/${maxRetries}): ${lastDesc}`);
          if (i + 1 < maxRetries) {
            await new Promise(r => setTimeout(r, 1000 * (i + 1)));
          }
          continue;
        }
        // 其他业务错误（如 wrong file_id），不重试直接返回
        return { success: false, error: lastDesc || 'Unknown Telegram API error', status: 200, description: lastDesc };
      }

      // 处理 HTTP 错误
      const text = await resp.text();
      let retryAfterSec: number | undefined;
      try {
        const jsonErr = JSON.parse(text);
        lastDesc = jsonErr.description || text;
        if (typeof jsonErr?.parameters?.retry_after === 'number' && jsonErr.parameters.retry_after > 0) {
          retryAfterSec = jsonErr.parameters.retry_after;
        }
      } catch {
        lastDesc = text;
      }

      // 400 错误且包含 temporarily unavailable 则重试
      if (resp.status === 400 && (lastDesc?.includes('temporarily unavailable') || text.includes('temporarily unavailable'))) {
        console.warn(`[Telegram Image Proxy] Token ${maskTelegramBotToken(token, { prefixLen: 5, suffixLen: 0 })} 遇到 400 临时不可用 (Retry ${i + 1}/${maxRetries}): ${lastDesc}`);
        if (i + 1 < maxRetries) {
          await new Promise(r => setTimeout(r, 1000 * (i + 1)));
        }
        continue;
      }

      // 5xx 或 429 错误重试
      if (resp.status >= 500 || resp.status === 429) {
        const headerRetryAfter = resp.headers?.get?.('retry-after');
        const parsedHeader = headerRetryAfter ? Number(headerRetryAfter) : NaN;
        const waitMs = retryAfterSec
          ? Math.min(retryAfterSec * 1000, 10_000)
          : (Number.isFinite(parsedHeader) && parsedHeader > 0
            ? Math.min(parsedHeader * 1000, 10_000)
            : 1000 * (i + 1));
        console.warn(`[Telegram Image Proxy] Token ${maskTelegramBotToken(token, { prefixLen: 5, suffixLen: 0 })} 遇到 HTTP ${resp.status} (Retry ${i + 1}/${maxRetries})`);
        if (i + 1 < maxRetries) {
          await new Promise(r => setTimeout(r, waitMs));
        }
        continue;
      }

      // 其他 4xx 错误（如 401 Unauthorized, 403 Forbidden, 404 Not Found）不重试
      return { success: false, error: lastDesc || `HTTP ${resp.status}`, status: resp.status, description: lastDesc };

    } catch (e) {
      lastError = e;
      const safeError = redactTelegramBotTokenInUrl(e instanceof Error ? e.message : String(e));
      console.warn(
        `[Telegram Image Proxy] Token ${maskTelegramBotToken(token, { prefixLen: 5, suffixLen: 0 })} 网络请求异常 (Retry ${i + 1}/${maxRetries}): ${safeError}`
      );
      if (i + 1 < maxRetries) {
        await new Promise(r => setTimeout(r, 1000 * (i + 1)));
      }
    }
  }

  return {
    success: false,
    error: lastDesc || (lastError ? String(lastError) : 'Max retries exceeded'),
    status: lastStatus,
    description: lastDesc
  };
}

async function fetchTelegramFilePath(token: string, fileId: string, maxRetries = 3): Promise<GetFileResult> {
  const inflightKey = `${token}:${fileId}`;
  const existing = inflightGetFile.get(inflightKey);
  if (existing) {
    return existing;
  }

  const task = fetchTelegramFilePathUncached(token, fileId, maxRetries).finally(() => {
    inflightGetFile.delete(inflightKey);
  });
  inflightGetFile.set(inflightKey, task);
  return task;
}

function concatHeadBytes(chunks: Uint8Array[], limit: number): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const size = Math.min(total, limit);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    if (offset >= size) break;
    const take = Math.min(c.length, size - offset);
    out.set(c.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

/**
 * 读取流头部用于 magic-bytes 嗅探，并构建零缓冲回放流
 */
async function buildRewindStreamForSniff(
  body: ReadableStream<Uint8Array>
): Promise<{ stream: ReadableStream<Uint8Array>; head: Uint8Array }> {
  const reader = body.getReader();
  const initialChunks: Uint8Array[] = [];
  let headLen = 0;

  while (headLen < MIN_SNIFF_BYTES) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || value.length === 0) continue;
    initialChunks.push(value);
    headLen += value.length;
    if (initialChunks.length >= 8) break;
  }

  const head = concatHeadBytes(initialChunks, MIN_SNIFF_BYTES);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of initialChunks) {
        controller.enqueue(chunk);
      }
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (value && value.length > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // ignore
      }
    }
  });

  return { stream, head };
}

/**
 * 用指定 token 下载 file_path 对应的文件（缓冲版，适用于需要完整 Buffer 的调用方）
 */
async function downloadTelegramFileBuffered(
  token: string,
  filePath: string
): Promise<{ buffer: ArrayBuffer; contentType: string } | { status: number }> {
  const downloadUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const resp = await fetch(
    downloadUrl,
    buildFetchInitFor(downloadUrl, { signal: AbortSignal.timeout(30000), cache: 'no-store' } as RequestInit)
  );
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    return { status: resp.status };
  }

  const buffer = await resp.arrayBuffer();
  const contentType = normalizeDownloadedContentType(resp.headers.get('content-type'), buffer);
  return { buffer, contentType };
}

/**
 * 用指定 token 流式下载 file_path 对应的文件（仅预读 16 字节做类型嗅探，避免大文件 RAM 峰值）
 */
async function downloadTelegramFileStream(
  token: string,
  filePath: string
): Promise<
  | { stream: ReadableStream<Uint8Array>; contentType: string; contentLength?: number }
  | { status: number }
> {
  const downloadUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const resp = await fetch(
    downloadUrl,
    buildFetchInitFor(downloadUrl, { signal: AbortSignal.timeout(30000), cache: 'no-store' } as RequestInit)
  );
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    return { status: resp.status };
  }

  const rawContentLength = resp.headers.get('content-length');
  const parsedLength = rawContentLength ? Number.parseInt(rawContentLength, 10) : NaN;
  const contentLength = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;

  if (resp.body && typeof resp.body.getReader === 'function') {
    const { stream, head } = await buildRewindStreamForSniff(resp.body as ReadableStream<Uint8Array>);
    const contentType = normalizeDownloadedContentType(resp.headers.get('content-type'), head);
    return { stream, contentType, contentLength };
  }

  // 兼容 mock Response 无 body 流的情况
  const buffer = await resp.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const contentType = normalizeDownloadedContentType(resp.headers.get('content-type'), bytes);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    }
  });
  return { stream, contentType, contentLength: contentLength ?? bytes.length };
}

type DownloadSuccess<T> = T & { ok: true; filePath: string };
type DownloadFailure = { ok: false; status: number; body: Record<string, string | undefined> };

/**
 * 统一的 Telegram 图片解析与下载流程（支持缓冲或流式下载器）
 */
async function resolveAndDownloadTelegram<T extends { contentType: string }>(
  params: TelegramImageParams,
  downloader: (token: string, filePath: string) => Promise<T | { status: number }>
): Promise<DownloadSuccess<T> | DownloadFailure> {
  const { fileId, botId, filePath: filePathParam } = params;

  // 至少需要 file_id 或 file_path 其中一个
  if (!fileId && !filePathParam) {
    return { ok: false, status: 400, body: { error: 'Missing file_id or file_path parameter' } };
  }

  // 防路径遍历校验
  if (filePathParam && !isSafeTelegramFilePath(filePathParam)) {
    return { ok: false, status: 400, body: { error: 'Invalid file_path parameter' } };
  }

  const tokens = getTokenList();
  if (tokens.length === 0) {
    return { ok: false, status: 500, body: { error: 'Telegram bot token not configured' } };
  }

  const resolvedBotToken = botId ? await resolveTokenByBotId(botId, tokens) : null;
  const cachedToken = fileId ? getCachedTokenForFileId(fileId) : undefined;
  const validCachedToken = cachedToken && tokens.includes(cachedToken) ? cachedToken : undefined;

  // 0. 优先命中内存 LRU+TTL file_path 缓存（零 getFile 开销）
  if (fileId) {
    const cachedPathEntry = getCachedFilePath(fileId);
    if (
      cachedPathEntry &&
      tokens.includes(cachedPathEntry.token) &&
      (!resolvedBotToken || cachedPathEntry.token === resolvedBotToken)
    ) {
      try {
        const downloaded = await downloader(cachedPathEntry.token, cachedPathEntry.filePath);
        if (!('status' in downloaded)) {
          cacheFileIdToken(fileId, cachedPathEntry.token);
          return { ok: true, ...downloaded, filePath: cachedPathEntry.filePath };
        }
        // 404/410 说明 file_path 已提前失效，立即删除缓存
        if (downloaded.status === 404 || downloaded.status === 410) {
          invalidateCachedFilePath(fileId);
        }
      } catch {
        // 网络异常时继续下方流程
      }
    }
  }

  // 1. 快速路径：如果调用方提供了 file_path，则直接尝试下载（省一次 getFile）
  if (filePathParam) {
    // 有 file_id 时仅用最可能命中的 1 个 token 试探，避免陈旧 DB file_path 触发 N 次 404 瀑布
    // 无 file_id（仅 file_path 的旧数据）时保留全量 token 回退
    const candidateTokens: string[] = [];
    if (resolvedBotToken) candidateTokens.push(resolvedBotToken);
    if (validCachedToken && !candidateTokens.includes(validCachedToken)) {
      candidateTokens.push(validCachedToken);
    }
    if (fileId) {
      if (candidateTokens.length === 0 && tokens.length > 0) {
        candidateTokens.push(tokens[0]);
      }
    } else {
      for (const t of tokens) {
        if (!candidateTokens.includes(t)) candidateTokens.push(t);
      }
    }

    for (const token of candidateTokens) {
      try {
        const downloaded = await downloader(token, filePathParam);
        if (!('status' in downloaded)) {
          if (fileId) {
            cacheFileIdToken(fileId, token);
            cacheFilePath(fileId, filePathParam, token);
          }
          return { ok: true, ...downloaded, filePath: filePathParam };
        }
      } catch {
        // 忽略，继续回退
      }
    }

    // 快速路径失败，且只有 file_path 没有 file_id，无法继续（file_path 已过期）
    if (!fileId) {
      return {
        ok: false,
        status: 410,
        body: {
          error: 'FILE_PATH_EXPIRED',
          message: 'Telegram file path has expired and no file_id is available for refresh',
          hint: 'This image was uploaded without storing file_id. Consider re-uploading or running a migration script.'
        }
      };
    }
  }

  if (!fileId) {
    return { ok: false, status: 400, body: { error: 'Missing file_id parameter' } };
  }

  const triedGetFileTokens = new Set<string>();
  let lastErrorStatus: number | undefined;
  let lastErrorDesc: string | undefined;

  // 2. 优先用缓存的 token（当未指定 bot_id 时）
  if (!botId && validCachedToken) {
    triedGetFileTokens.add(validCachedToken);
    const result = await fetchTelegramFilePath(validCachedToken, fileId, 3);
    if (result.success && result.filePath) {
      try {
        const downloaded = await downloader(validCachedToken, result.filePath);
        if (!('status' in downloaded)) {
          cacheFilePath(fileId, result.filePath, validCachedToken);
          return { ok: true, ...downloaded, filePath: result.filePath };
        }
        lastErrorStatus = downloaded.status;
      } catch {
        // 下载失败，继续回退流程
      }
    } else {
      lastErrorStatus = result.status;
      lastErrorDesc = result.description || result.error;
      fileIdToToken.delete(fileId);
      invalidateCachedFilePath(fileId);
      console.warn(`[Telegram Image Proxy] file_id 缓存 token 失效 (${result.error})，删除缓存并回退流程`);
    }
  }

  // 3. 如果提供了 bot_id，用对应 token
  if (botId) {
    if (resolvedBotToken && !triedGetFileTokens.has(resolvedBotToken)) {
      triedGetFileTokens.add(resolvedBotToken);
      const result = await fetchTelegramFilePath(resolvedBotToken, fileId, 3);
      if (result.success && result.filePath) {
        try {
          const downloaded = await downloader(resolvedBotToken, result.filePath);
          if (!('status' in downloaded)) {
            cacheFileIdToken(fileId, resolvedBotToken);
            cacheFilePath(fileId, result.filePath, resolvedBotToken);
            return { ok: true, ...downloaded, filePath: result.filePath };
          }
          lastErrorStatus = downloaded.status;
        } catch (e) {
          console.warn(
            `[Telegram Image Proxy] 指定 bot_id=${botId} 下载异常，回退到轮询`,
            redactTelegramBotTokenInUrl(e instanceof Error ? e.message : String(e))
          );
        }
      } else {
        lastErrorStatus = result.status;
        lastErrorDesc = result.description || result.error;
        console.warn(`[Telegram Image Proxy] 指定 bot_id=${botId} 获取路径失败: ${result.error}，回退到轮询`);
      }
    } else if (!resolvedBotToken) {
      console.warn(`[Telegram Image Proxy] 未能为 bot_id=${botId} 解析到 token，回退到轮询`);
    }
  }

  // 4. 轮询剩余尚未尝试过的 token（跳过已失败 token，避免重复无用请求）
  const fallbackTokens = getRoundRobinTokens(tokens, triedGetFileTokens);
  for (const token of fallbackTokens) {
    triedGetFileTokens.add(token);

    // 轮询模式下 getFile 仅尝试 1 次以避免超时
    const result = await fetchTelegramFilePath(token, fileId, 1);
    if (!result.success || !result.filePath) {
      lastErrorStatus = result.status;
      lastErrorDesc = result.description || result.error;
      continue;
    }

    try {
      const downloaded = await downloader(token, result.filePath);
      if ('status' in downloaded) {
        lastErrorStatus = downloaded.status;
        console.warn(`[Telegram Image Proxy] 下载失败 (HTTP ${downloaded.status})，尝试下一个 token`);
        continue;
      }
      cacheFileIdToken(fileId, token);
      cacheFilePath(fileId, result.filePath, token);
      return { ok: true, ...downloaded, filePath: result.filePath };
    } catch (err) {
      const safeError = redactTelegramBotTokenInUrl(err instanceof Error ? err.message : String(err));
      console.warn('[Telegram Image Proxy] 使用当前 token 下载失败，尝试下一个', safeError);
    }
  }

  console.error(
    `[Telegram Image Proxy] 所有 Bot Token 均尝试失败。lastStatus=${lastErrorStatus}, lastDesc=${lastErrorDesc}`
  );
  return {
    ok: false,
    status: 502,
    body: { error: 'Failed to fetch image from Telegram with all tokens', details: lastErrorDesc }
  };
}

/**
 * 通过 file_id / file_path 获取 Telegram 图片（缓冲模式，返回 ArrayBuffer）。
 */
export async function fetchTelegramImage(params: TelegramImageParams): Promise<TelegramImageResult> {
  return resolveAndDownloadTelegram(params, downloadTelegramFileBuffered);
}

/**
 * 通过 file_id / file_path 流式获取 Telegram 图片（低内存模式，仅预读 16 字节嗅探 MIME）。
 */
export async function fetchTelegramImageStream(params: TelegramImageParams): Promise<TelegramImageStreamResult> {
  return resolveAndDownloadTelegram(params, downloadTelegramFileStream);
}
