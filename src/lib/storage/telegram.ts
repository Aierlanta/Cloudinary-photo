/**
 * Telegram Bot API 图床服务适配器
 * 直接使用 Telegram Bot API 进行文件存储
 * 支持多 Bot Token 轮询和 Thumbnail 优化
 */

import {
  ImageStorageService,
  StorageProvider,
  StorageResult,
  UploadOptions,
  HealthStatus,
  StorageStats,
  StorageError
} from './base';
import { buildFetchInitFor, maskTelegramBotToken } from '@/lib/telegram-proxy';
import { primeTelegramFilePathCache } from '@/lib/telegram-image-fetch';
import sharp from 'sharp';

export interface TelegramConfig {
  botTokens: string[]; // 支持多个 Bot Token
  timeout?: number;
  chatId?: string; // 可选的目标 chat_id,默认使用 bot 自己的存储
}

export interface TelegramFileThumb {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  width?: number;
  height?: number;
}

export interface TelegramFileLike {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  width?: number;
  height?: number;
  thumbnail?: TelegramFileThumb;
  thumb?: TelegramFileThumb;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  width: number;
  height: number;
}

export interface TelegramUploadResponse {
  ok: boolean;
  result?: {
    message_id: number;
    document?: TelegramFileLike;
    sticker?: TelegramFileLike;
    photo?: TelegramPhotoSize[];
    animation?: TelegramFileLike;
    video?: TelegramFileLike;
    voice?: TelegramFileLike;
    audio?: TelegramFileLike;
  };
  description?: string;
}

type TelegramUploadFile = {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  width?: number;
  height?: number;
  thumbnail?: TelegramFileThumb;
};

export interface TelegramFileResponse {
  ok: boolean;
  result?: {
    file_id: string;
    file_unique_id: string;
    file_size: number;
    file_path: string;
  };
  description?: string;
}

/**
 * Bot Token 管理器
 * 实现轮询和健康检查
 */
class TelegramTokenManager {
  private tokens: string[];
  private currentIndex: number = 0;
  private healthStatus: Map<string, { healthy: boolean; lastCheck: Date }> = new Map();

  constructor(tokens: string[]) {
    if (!tokens || tokens.length === 0) {
      throw new Error('至少需要提供一个 Bot Token');
    }
    this.tokens = tokens;
    // 初始化健康状态
    tokens.forEach(token => {
      this.healthStatus.set(token, { healthy: true, lastCheck: new Date() });
    });
  }

  /**
   * 获取下一个可用的 Token (Round-robin)
   */
  getNextToken(): string {
    const startIndex = this.currentIndex;

    // 尝试找到一个健康的 token
    do {
      const token = this.tokens[this.currentIndex];
      const status = this.healthStatus.get(token);

      // 移动到下一个索引
      this.currentIndex = (this.currentIndex + 1) % this.tokens.length;

      // 如果 token 健康,返回它
      if (status?.healthy) {
        return token;
      }
    } while (this.currentIndex !== startIndex);

    // 如果所有 token 都不健康,返回第一个并重置健康状态
    console.warn('所有 Bot Token 都不健康,重置健康状态');
    this.tokens.forEach(token => {
      this.healthStatus.set(token, { healthy: true, lastCheck: new Date() });
    });

    return this.tokens[0];
  }

  /**
   * 标记 Token 为不健康
   */
  markUnhealthy(token: string): void {
    this.healthStatus.set(token, { healthy: false, lastCheck: new Date() });
  }

  /**
   * 标记 Token 为健康
   */
  markHealthy(token: string): void {
    this.healthStatus.set(token, { healthy: true, lastCheck: new Date() });
  }

  /**
   * 获取所有 Token 的健康状态
   */
  getHealthStatus(): Map<string, { healthy: boolean; lastCheck: Date }> {
    return new Map(this.healthStatus);
  }

  /**
   * 获取 Token 数量
   */
  getTokenCount(): number {
    return this.tokens.length;
  }
}

export class TelegramService extends ImageStorageService {
  private tokenManager: TelegramTokenManager;
  private timeout: number;
  private chatId?: string;
  private readonly botInfoCacheTtl = 5 * 60 * 1000;
  private readonly filePathRetryLimit = 3;
  private readonly retryDelayBase = 800;
  private botInfoCache: Map<string, { expiresAt: number; info: { id: number; username: string } }> = new Map();
  private inflightBotInfo: Map<string, Promise<{ id: number; username: string }>> = new Map();
  private stats: {
    totalUploads: number;
    successCount: number;
    totalResponseTime: number;
    lastFailure?: Date;
  };

  constructor(config: TelegramConfig) {
    super(StorageProvider.TELEGRAM, config);
    this.tokenManager = new TelegramTokenManager(config.botTokens);
    this.timeout = config.timeout || 30000; // 30秒超时
    this.chatId = config.chatId;
    this.stats = {
      totalUploads: 0,
      successCount: 0,
      totalResponseTime: 0
    };
  }

  /**
   * 上传图片到 Telegram
   */
  async uploadImage(file: File, options?: UploadOptions): Promise<StorageResult> {
    const startTime = Date.now();
    this.stats.totalUploads++;

    const token = this.tokenManager.getNextToken();
    let botInfo: { id: number; username: string } | undefined;

    try {
      // 获取 chat_id（优先本地解析 token 前缀中的 botId，避免每次冷启动额外调用 getMe）
      let chatId = this.chatId;
      if (!chatId) {
        const localBotId = this.extractBotIdFromToken(token);
        if (localBotId) {
          chatId = localBotId.toString();
        } else {
          botInfo = await this.getBotInfo(token);
          chatId = botInfo.id.toString();
        }
      }

      // 构建上传 URL
      const uploadUrl = `https://api.telegram.org/bot${token}/sendDocument`;

      // 读取图片尺寸（仅读取一次 ArrayBuffer 用于 sharp 元数据；FormData 直接复用原始 File/Blob，避免第三次拷贝）
      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      let width: number | undefined;
      let height: number | undefined;
      try {
        const meta = await sharp(buffer).metadata();
        width = meta.width || undefined;
        height = meta.height || undefined;
      } catch (err) {
        console.warn('[Telegram 上传] 读取图片尺寸失败，将尝试使用缩略图尺寸回退', err);
      }

      // 创建 FormData (直接复用 File/Blob，避免 new Blob([buffer]) 再次拷贝整个文件)
      const formData = new FormData();
      const uploadBlob =
        typeof Blob !== 'undefined' && file instanceof Blob
          ? file
          : new Blob([buffer], { type: file.type || 'application/octet-stream' });
      formData.append('document', uploadBlob, file.name);
      formData.append('chat_id', chatId);

      // 发送上传请求
      const response = await fetch(
        uploadUrl,
        buildFetchInitFor(uploadUrl, {
          method: 'POST',
          body: formData,
          signal: AbortSignal.timeout(this.timeout)
        } as RequestInit)
      );

      // HTTP 非 2xx 时，分类处理
      if (!response.ok) {
        const status = response.status;
        const bodyText = await response.text().catch(() => '');
        if (status === 401 || status === 403) {
          throw new StorageError(
            `Telegram 上传未授权/被禁止 (HTTP ${status})`,
            StorageProvider.TELEGRAM,
            status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            { status, body: bodyText }
          );
        }
        throw new StorageError(
          `Telegram 上传失败 (HTTP ${status})`,
          StorageProvider.TELEGRAM,
          'UPLOAD_FAILED_HTTP',
          { status, body: bodyText }
        );
      }

      const result: TelegramUploadResponse = await response.json();

      if (!result.ok || !result.result) {
        const desc = result.description || '未知错误';
        const lower = desc.toLowerCase();
        const isAuth =
          lower.includes('unauthorized') ||
          lower.includes('forbidden') ||
          lower.includes('invalid token');
        if (isAuth) {
          throw new StorageError(
            `Telegram 上传鉴权失败: ${desc}`,
            StorageProvider.TELEGRAM,
            'UNAUTHORIZED',
            { description: desc }
          );
        }
        throw new StorageError(
          `Telegram 上传失败: ${desc}`,
          StorageProvider.TELEGRAM,
          'UPLOAD_FAILED',
          result
        );
      }

      // 标记 token 为健康
      this.tokenManager.markHealthy(token);

      // 记录成功统计
      const responseTime = Date.now() - startTime;
      this.stats.successCount++;
      this.stats.totalResponseTime += responseTime;

      const telegramDoc = this.pickUploadFile(result.result);
      if (!telegramDoc) {
        throw new StorageError(
          'Telegram 上传成功但响应中未找到文件信息 (document/sticker/photo/animation 等)',
          StorageProvider.TELEGRAM,
          'UPLOAD_NO_FILE',
          result
        );
      }
      if ((!width || !height) && telegramDoc.thumbnail) {
        width = width ?? telegramDoc.thumbnail.width;
        height = height ?? telegramDoc.thumbnail.height;
      }
      const { filePath, thumbnailPath } = await this.resolveFilePaths(token, telegramDoc);
      const guessedBotId = botInfo?.id ?? this.extractBotIdFromToken(token);
      const finalUrl = filePath
        ? this.buildFileUrl(token, filePath)
        : this.buildProxyUrl(telegramDoc.file_id, guessedBotId);

      // 构建返回结果
      const storageResult: StorageResult = {
        id: telegramDoc.file_id,
        publicId: telegramDoc.file_id,
        // 使用 Telegram 原始 URL (包含 bot token)
        // 这个 URL 只能通过 /api/response 访问,不会通过 /api/random 暴露
        url: finalUrl,
        filename: file.name,
        format: this.extractFormat(file.name),
        width,
        height,
        bytes: file.size,
        metadata: {
          provider: StorageProvider.TELEGRAM,
          uploadTime: new Date().toISOString(),
          responseTime,
          // 存储 bot token 用于后续访问
          telegramBotToken: token,
          telegramFileId: telegramDoc.file_id,
          telegramFilePath: filePath,
          telegramThumbnailFileId: telegramDoc.thumbnail?.file_id,
          telegramThumbnailPath: thumbnailPath,
          telegramBotId: guessedBotId,
          downloadStrategy: filePath ? 'direct' : 'proxy',
          originalResponse: result
        }
      };

      console.log(`Telegram 上传成功: ${storageResult.publicId}`);
      return storageResult;

    } catch (error) {
      this.stats.lastFailure = new Date();
      // 仅在鉴权类错误时标记为不健康，提升可用性
      let shouldMarkUnhealthy = false;
      if (error instanceof StorageError) {
        const status = error.details?.status;
        if (
          error.code === 'UNAUTHORIZED' ||
          error.code === 'FORBIDDEN' ||
          status === 401 ||
          status === 403
        ) {
          shouldMarkUnhealthy = true;
        }
      }
      if (shouldMarkUnhealthy) {
        this.tokenManager.markUnhealthy(token);
      }

      if (error instanceof StorageError) {
        throw error;
      }

      throw new StorageError(
        `Telegram 上传过程中发生错误: ${error instanceof Error ? error.message : '未知错误'}`,
        StorageProvider.TELEGRAM,
        'UPLOAD_ERROR',
        { error, filename: file.name }
      );
    }
  }

  /**
   * 获取 Bot 信息（带缓存与并发去重）
   */
  private async getBotInfo(token: string): Promise<{ id: number; username: string }> {
    const cached = this.botInfoCache.get(token);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.info;
    }

    const inflight = this.inflightBotInfo.get(token);
    if (inflight) {
      return inflight;
    }

    const task = (async () => {
      const url = `https://api.telegram.org/bot${token}/getMe`;
      const response = await fetch(
        url,
        buildFetchInitFor(url, {
          signal: AbortSignal.timeout(this.timeout)
        } as RequestInit)
      );
      if (!response.ok) {
        const status = response.status;
        const body = await response.text().catch(() => '');
        if (status === 401 || status === 403) {
          throw new StorageError(
            `获取 Bot 信息未授权/被禁止 (HTTP ${status})`,
            StorageProvider.TELEGRAM,
            status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            { status, body }
          );
        }
        throw new StorageError(
          `获取 Bot 信息失败 (HTTP ${status})`,
          StorageProvider.TELEGRAM,
          'TELEGRAM_HTTP_ERROR',
          { status, body }
        );
      }
      const result = await response.json();
      if (!result.ok) {
        const desc: string = result.description || '';
        const lower = desc.toLowerCase?.() || '';
        if (lower.includes('unauthorized') || lower.includes('forbidden')) {
          throw new StorageError(
            `获取 Bot 信息鉴权失败: ${desc}`,
            StorageProvider.TELEGRAM,
            'UNAUTHORIZED',
            { description: desc }
          );
        }
        throw new StorageError(
          `获取 Bot 信息失败: ${desc}`,
          StorageProvider.TELEGRAM,
          'TELEGRAM_API_ERROR',
          { description: desc }
        );
      }
      const info = result.result;
      this.botInfoCache.set(token, { expiresAt: Date.now() + this.botInfoCacheTtl, info });
      return info;
    })().finally(() => {
      this.inflightBotInfo.delete(token);
    });

    this.inflightBotInfo.set(token, task);
    return task;
  }

  /**
   * 获取文件路径（带重试与 429 retry_after 支持）
   */
  private async getFilePath(token: string, fileId: string, attempt = 0): Promise<string> {
    const url = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`;
    try {
      const response = await fetch(
        url,
        buildFetchInitFor(url, { signal: AbortSignal.timeout(this.timeout) } as RequestInit)
      );
      if (!response.ok) {
        const status = response.status;
        const body = await response.text().catch(() => '');
        let retryAfterMs: number | undefined;
        let description: string | undefined;
        try {
          const parsed = JSON.parse(body);
          description = parsed?.description;
          if (typeof parsed?.parameters?.retry_after === 'number' && parsed.parameters.retry_after > 0) {
            retryAfterMs = Math.min(parsed.parameters.retry_after * 1000, 15_000);
          }
        } catch {
          // non-JSON body
        }
        if (!retryAfterMs) {
          const headerVal = response.headers?.get?.('retry-after');
          const headerSec = headerVal ? Number(headerVal) : NaN;
          if (Number.isFinite(headerSec) && headerSec > 0) {
            retryAfterMs = Math.min(headerSec * 1000, 15_000);
          }
        }
        if (status === 401 || status === 403) {
          throw new StorageError(
            `获取文件路径未授权/被禁止 (HTTP ${status})`,
            StorageProvider.TELEGRAM,
            status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            { status, body }
          );
        }
        throw new StorageError(
          `获取文件路径失败 (HTTP ${status})`,
          StorageProvider.TELEGRAM,
          'TELEGRAM_HTTP_ERROR',
          { status, body, description, retryAfterMs }
        );
      }
      const result: TelegramFileResponse = await response.json();
      if (!result.ok || !result.result) {
        const desc: string = result.description || '';
        const lower = desc.toLowerCase?.() || '';
        if (lower.includes('unauthorized') || lower.includes('forbidden')) {
          throw new StorageError(
            `获取文件路径鉴权失败: ${desc}`,
            StorageProvider.TELEGRAM,
            'UNAUTHORIZED',
            { description: desc }
          );
        }
        throw new StorageError(
          `获取文件路径失败: ${desc}`,
          StorageProvider.TELEGRAM,
          'TELEGRAM_API_ERROR',
          { description: desc }
        );
      }
      return result.result.file_path;
    } catch (err) {
      const error = err instanceof StorageError
        ? err
        : new StorageError(
            `获取文件路径网络异常: ${err instanceof Error ? err.message : '未知错误'}`,
            StorageProvider.TELEGRAM,
            'TELEGRAM_NETWORK_ERROR',
            { error: err }
          );

      if (this.shouldRetry(error) && attempt + 1 < this.filePathRetryLimit) {
        const waitMs =
          typeof error.details?.retryAfterMs === 'number'
            ? error.details.retryAfterMs
            : (attempt + 1) * this.retryDelayBase;
        await this.delay(waitMs);
        return this.getFilePath(token, fileId, attempt + 1);
      }

      throw error;
    }
  }

  private shouldRetry(error: StorageError): boolean {
    const status = error.details?.status;
    if (status === 429 || (typeof status === 'number' && status >= 500)) {
      return true;
    }
    const desc = String(error.details?.description || error.details?.body || error.message || '').toLowerCase();
    if (desc.includes('temporarily unavailable')) {
      return true;
    }
    return error.code === 'TELEGRAM_NETWORK_ERROR' || desc.includes('timeout') || desc.includes('aborted');
  }

  private async resolveFilePaths(
    token: string,
    document: TelegramUploadFile
  ): Promise<{ filePath?: string; thumbnailPath?: string }> {
    const mainPromise = this.getFilePath(token, document.file_id).catch(error => {
      console.warn(`[Telegram 上传] 主文件路径获取失败, 将使用代理 URL 回退: ${document.file_id}`, error);
      return undefined;
    });
    const thumbPromise = document.thumbnail
      ? this.getFilePath(token, document.thumbnail.file_id).catch(error => {
          console.warn(`[Telegram 上传] 缩略图路径获取失败: ${document.thumbnail?.file_id}`, error);
          return undefined;
        })
      : Promise.resolve<string | undefined>(undefined);

    const [filePath, thumbnailPath] = await Promise.all([mainPromise, thumbPromise]);

    if (filePath) {
      primeTelegramFilePathCache(document.file_id, token, filePath);
    }
    if (thumbnailPath && document.thumbnail?.file_id) {
      primeTelegramFilePathCache(document.thumbnail.file_id, token, thumbnailPath);
    }

    return { filePath, thumbnailPath };
  }

  /**
   * 构建文件访问 URL
   */
  private buildFileUrl(token: string, filePath: string): string {
    return `https://api.telegram.org/file/bot${token}/${filePath}`;
  }

  private buildProxyUrl(fileId: string, botId?: number): string {
    const params = new URLSearchParams({ file_id: fileId });
    if (botId) {
      params.set('bot_id', botId.toString());
    }
    return `/api/telegram/image?${params.toString()}`;
  }

  private extractBotIdFromToken(token: string): number | undefined {
    const prefix = token.split(':')[0];
    if (/^\d+$/.test(prefix)) {
      return Number(prefix);
    }
    return undefined;
  }

  private delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 从文件名提取格式
   */
  private extractFormat(filename: string): string {
    const parts = filename.split('.');
    return parts.length > 1 ? parts[parts.length - 1] : 'unknown';
  }

  /**
   * 选择并标准化上传返回的文件对象，避免 document 缺失导致报错
   */
  private pickUploadFile(result?: TelegramUploadResponse['result']): TelegramUploadFile | undefined {
    if (!result) return undefined;

    const normalizedCandidates: Array<TelegramUploadFile | undefined> = [
      this.normalizeFileLike(result.document),
      this.normalizeFileLike(result.sticker),
      this.normalizeFileLike(this.pickBestPhoto(result.photo)),
      this.normalizeFileLike(result.animation),
      this.normalizeFileLike(result.video),
      this.normalizeFileLike(result.voice),
      this.normalizeFileLike(result.audio)
    ];

    return normalizedCandidates.find(item => Boolean(item));
  }

  private pickBestPhoto(photoSizes?: TelegramPhotoSize[]): TelegramPhotoSize | undefined {
    if (!photoSizes || photoSizes.length === 0) return undefined;
    return photoSizes.reduce((best, current) => {
      const bestSize = best.file_size ?? 0;
      const currentSize = current.file_size ?? 0;
      return currentSize > bestSize ? current : best;
    }, photoSizes[photoSizes.length - 1]);
  }

  private normalizeFileLike(file?: TelegramFileLike | TelegramPhotoSize): TelegramUploadFile | undefined {
    if (!file) return undefined;
    const maybeThumb = (file as TelegramFileLike).thumbnail || (file as TelegramFileLike).thumb;
    const thumbnail = maybeThumb
      ? {
          file_id: maybeThumb.file_id,
          file_unique_id: maybeThumb.file_unique_id,
          file_size: maybeThumb.file_size,
          width: maybeThumb.width,
          height: maybeThumb.height
        }
      : undefined;

    return {
      file_id: file.file_id,
      file_unique_id: file.file_unique_id,
      file_size: file.file_size,
      width: (file as TelegramFileLike).width,
      height: (file as TelegramFileLike).height,
      thumbnail
    };
  }

  /**
   * 删除图片 (Telegram 不支持删除)
   */
  async deleteImage(identifier: string): Promise<void> {
    console.warn(`Telegram 不支持删除操作,图片 ${identifier} 将保留`);
  }

  /**
   * 获取图片 URL
   */
  getImageUrl(identifier: string, transformations?: any[]): string {
    if (transformations && transformations.length > 0) {
      console.warn('Telegram 不支持图片变换,将返回原始图片URL');
    }

    // identifier 应该是完整的 URL
    return identifier;
  }

  /**
   * 健康检查
   */
  async healthCheck(): Promise<HealthStatus> {
    const startTime = Date.now();

    try {
      const token = this.tokenManager.getNextToken();
      const url = `https://api.telegram.org/bot${token}/getMe`;
      const response = await fetch(
        url,
        buildFetchInitFor(url, { signal: AbortSignal.timeout(this.timeout) } as RequestInit)
      );

      const result = await response.json();
      const responseTime = Date.now() - startTime;
      const isHealthy = result.ok;

      if (isHealthy) {
        this.tokenManager.markHealthy(token);
      } else {
        this.tokenManager.markUnhealthy(token);
      }

      return {
        isHealthy,
        responseTime,
        lastChecked: new Date(),
        error: isHealthy ? undefined : result.description
      };

    } catch (error) {
      return {
        isHealthy: false,
        responseTime: Date.now() - startTime,
        lastChecked: new Date(),
        error: error instanceof Error ? error.message : '未知错误'
      };
    }
  }

  /**
   * 获取统计信息
   */
  async getStats(): Promise<StorageStats> {
    return {
      totalUploads: this.stats.totalUploads,
      successRate: this.stats.totalUploads > 0
        ? (this.stats.successCount / this.stats.totalUploads) * 100
        : 0,
      averageResponseTime: this.stats.successCount > 0
        ? this.stats.totalResponseTime / this.stats.successCount
        : 0,
      lastFailure: this.stats.lastFailure
    };
  }

  /**
   * 验证配置
   */
  async validateConfig(): Promise<boolean> {
    try {
      const token = this.tokenManager.getNextToken();
      const url = `https://api.telegram.org/bot${token}/getMe`;
      const response = await fetch(
        url,
        buildFetchInitFor(url, { signal: AbortSignal.timeout(this.timeout) } as RequestInit)
      );
      const result = await response.json();
      return result.ok;
    } catch {
      return false;
    }
  }

  /**
   * 获取 Token 管理器状态
   */
  getTokenManagerStatus() {
    return {
      tokenCount: this.tokenManager.getTokenCount(),
      healthStatus: Array.from(this.tokenManager.getHealthStatus().entries()).map(
        ([token, status]) => ({
          token: maskTelegramBotToken(token),
          healthy: status.healthy,
          lastCheck: status.lastCheck
        })
      )
    };
  }
}
