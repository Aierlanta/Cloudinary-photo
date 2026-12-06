/**
 * @jest-environment node
 */
import sharp from 'sharp';
import {
  FailoverStrategy,
  ImageStorageService,
  StorageError,
  StorageProvider,
  type HealthStatus,
  type StorageResult,
  type StorageStats
} from '@/lib/storage/base';
import { createMultiStorageManager, resetDefaultStorageManager } from '@/lib/storage';
import { MultiStorageManager } from '@/lib/storage/manager';
import { TgStateService } from '@/lib/storage/tgstate';
import { TelegramService } from '@/lib/storage/telegram';
import {
  fetchTelegramImage,
  resetTelegramImageFetchCachesForTests
} from '@/lib/telegram-image-fetch';

class MockStorageService extends ImageStorageService {
  uploadMock: jest.Mock;
  healthMock: jest.Mock;

  constructor(provider: StorageProvider, uploadMock: jest.Mock, healthMock: jest.Mock) {
    super(provider, {});
    this.uploadMock = uploadMock;
    this.healthMock = healthMock;
  }

  async uploadImage(file: File): Promise<StorageResult> {
    return this.uploadMock(file);
  }
  async deleteImage(): Promise<void> {}
  getImageUrl(identifier: string): string {
    return identifier;
  }
  async healthCheck(): Promise<HealthStatus> {
    return this.healthMock();
  }
  async getStats(): Promise<StorageStats> {
    return { totalUploads: 0, successRate: 100, averageResponseTime: 0 };
  }
  async validateConfig(): Promise<boolean> {
    return true;
  }
}

describe('storage providers & multi-storage manager', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    resetDefaultStorageManager();
    resetTelegramImageFetchCachesForTests();
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it('createMultiStorageManager ignores StorageProvider.CUSTOM when only one upload provider is enabled', () => {
    process.env.CLOUDINARY_ENABLE = 'false';
    process.env.TGSTATE_ENABLE = 'false';
    process.env.TELEGRAM_ENABLE = 'true';
    delete process.env.CUSTOM_ENABLE; // CUSTOM defaults to enabled
    process.env.TELEGRAM_BOT_TOKENS = '123456:abcdefghijklmnopqrstuvwxyz';

    const manager = createMultiStorageManager();
    expect(manager.getService(StorageProvider.TELEGRAM)).toBeDefined();
    expect(manager.getService(StorageProvider.CUSTOM)).toBeUndefined();
  });

  it('MultiStorageManager deduplicates concurrent health checks and avoids stacked retries when inner retries exhausted', async () => {
    const primaryError = new StorageError('inner exhausted', StorageProvider.CLOUDINARY, 'UPLOAD_FAILED', {
      retriesExhausted: true,
      retryCount: 3
    });
    const primaryUpload = jest.fn().mockRejectedValue(primaryError);
    const backupResult: StorageResult = {
      id: 'b1',
      publicId: 'b1',
      url: 'https://backup.example.com/b1.jpg',
      filename: 'a.jpg',
      format: 'jpg',
      bytes: 10
    };
    const backupUpload = jest.fn().mockResolvedValue(backupResult);
    const primaryHealth = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { isHealthy: true, lastChecked: new Date() };
    });
    const backupHealth = jest.fn(async () => ({ isHealthy: true, lastChecked: new Date() }));

    const manager = new MultiStorageManager({
      primaryProvider: StorageProvider.CLOUDINARY,
      backupProvider: StorageProvider.TGSTATE,
      failoverStrategy: FailoverStrategy.RETRY_THEN_FAILOVER,
      retryAttempts: 3,
      retryDelay: 5,
      healthCheckInterval: 300,
      enableBackupUpload: false
    });
    manager.registerService(new MockStorageService(StorageProvider.CLOUDINARY, primaryUpload, primaryHealth));
    manager.registerService(new MockStorageService(StorageProvider.TGSTATE, backupUpload, backupHealth));

    const fakeFile = new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' });
    const [r1, r2] = await Promise.all([manager.uploadImage(fakeFile), manager.uploadImage(fakeFile)]);

    expect(primaryHealth).toHaveBeenCalledTimes(1);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r1.failedOver).toBe(true);
    expect(r1.metadata?.retryCount).toBe(3);
    // Primary was called once per upload (no outer 4x stacking on retriesExhausted)
    expect(primaryUpload).toHaveBeenCalledTimes(2);
  });

  it('TgStateService raises structured StorageError on non-OK 4xx HTML response instead of JSON SyntaxError', async () => {
    global.fetch = jest.fn(async () =>
      new Response('<html>403 Forbidden</html>', { status: 403, statusText: 'Forbidden' })
    ) as unknown as typeof fetch;

    const svc = new TgStateService({ baseUrl: 'https://tg.example.com' });
    const fakeFile = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });

    await expect(svc.uploadImage(fakeFile)).rejects.toMatchObject({
      name: 'StorageError',
      code: 'UPLOAD_FAILED_HTTP',
      provider: StorageProvider.TGSTATE
    });
  });

  it('TelegramService preserves all DB metadata fields, skips getMe via token prefix, encodes file_id, and reports 0-100 successRate', async () => {
    const tinyPng = await sharp({
      create: { width: 8, height: 6, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } }
    })
      .png()
      .toBuffer();

    const calledUrls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('/sendDocument')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 1,
              document: {
                file_id: 'FILE+ID/1',
                file_unique_id: 'uniq1',
                file_size: tinyPng.length,
                thumbnail: {
                  file_id: 'THUMB+ID/1',
                  file_unique_id: 'tuniq1',
                  width: 4,
                  height: 3
                }
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('file_id=FILE%2BID%2F1')) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_id: 'FILE+ID/1', file_unique_id: 'uniq1', file_size: tinyPng.length, file_path: 'documents/main.png' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('file_id=THUMB%2BID%2F1')) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_id: 'THUMB+ID/1', file_unique_id: 'tuniq1', file_size: 100, file_path: 'thumbnails/t.jpg' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const token = '999888:abcdefghijklmnopqrstuvwxyz';
    const svc = new TelegramService({ botTokens: [token] });
    const file = new File([new Uint8Array(tinyPng)], 'demo.png', { type: 'image/png' });
    const result = await svc.uploadImage(file);

    expect(calledUrls.some((u) => u.includes('/getMe'))).toBe(false);
    expect(result.url).toBe(`https://api.telegram.org/file/bot${token}/documents/main.png`);
    expect(result.width).toBe(8);
    expect(result.height).toBe(6);
    expect(result.metadata).toEqual(
      expect.objectContaining({
        telegramBotToken: token,
        telegramFileId: 'FILE+ID/1',
        telegramFilePath: 'documents/main.png',
        telegramThumbnailFileId: 'THUMB+ID/1',
        telegramThumbnailPath: 'thumbnails/t.jpg',
        telegramBotId: 999888
      })
    );

    const stats = await svc.getStats();
    expect(stats.successRate).toBe(100);
  });

  it('TelegramService resolves main and thumbnail file paths in parallel and pre-warms telegram-image-fetch cache', async () => {
    const tinyPng = await sharp({
      create: { width: 8, height: 6, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } }
    })
      .png()
      .toBuffer();

    const token = '777666:parallel_prime_token_value';
    process.env.TELEGRAM_BOT_TOKENS = token;

    let mainGetFileStarted = false;
    let thumbGetFileStarted = false;
    let releaseMain!: () => void;
    let releaseThumb!: () => void;
    const mainGate = new Promise<void>((r) => {
      releaseMain = r;
    });
    const thumbGate = new Promise<void>((r) => {
      releaseThumb = r;
    });

    let getFileCallCount = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/sendDocument')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 2,
              document: {
                file_id: 'MAIN_PARALLEL_FID',
                file_unique_id: 'umain',
                file_size: tinyPng.length,
                thumbnail: {
                  file_id: 'THUMB_PARALLEL_FID',
                  file_unique_id: 'uthumb',
                  width: 4,
                  height: 3
                }
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('file_id=MAIN_PARALLEL_FID')) {
        getFileCallCount++;
        mainGetFileStarted = true;
        if (thumbGetFileStarted) {
          releaseMain();
          releaseThumb();
        }
        await mainGate;
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              file_id: 'MAIN_PARALLEL_FID',
              file_unique_id: 'umain',
              file_size: tinyPng.length,
              file_path: 'documents/parallel-main.png'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('file_id=THUMB_PARALLEL_FID')) {
        getFileCallCount++;
        thumbGetFileStarted = true;
        if (mainGetFileStarted) {
          releaseMain();
          releaseThumb();
        }
        await thumbGate;
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              file_id: 'THUMB_PARALLEL_FID',
              file_unique_id: 'uthumb',
              file_size: 50,
              file_path: 'thumbnails/parallel-thumb.jpg'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith(`/file/bot${token}/documents/parallel-main.png`)) {
        return new Response(new Uint8Array(tinyPng), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (url.endsWith(`/file/bot${token}/thumbnails/parallel-thumb.jpg`)) {
        return new Response(new Uint8Array(tinyPng), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const svc = new TelegramService({ botTokens: [token] });
    const file = new File([new Uint8Array(tinyPng)], 'parallel.png', { type: 'image/png' });
    const uploadResult = await svc.uploadImage(file);

    // If sequential, mainGate would never have released because thumbGetFile wouldn't start first
    expect(mainGetFileStarted).toBe(true);
    expect(thumbGetFileStarted).toBe(true);
    expect(getFileCallCount).toBe(2);
    expect(uploadResult.metadata?.telegramFilePath).toBe('documents/parallel-main.png');
    expect(uploadResult.metadata?.telegramThumbnailPath).toBe('thumbnails/parallel-thumb.jpg');

    // First view of both main and thumbnail hits primed memory cache with 0 additional getFile calls
    const mainView = await fetchTelegramImage({ fileId: 'MAIN_PARALLEL_FID', botId: '777666' });
    const thumbView = await fetchTelegramImage({ fileId: 'THUMB_PARALLEL_FID', botId: '777666' });
    expect(mainView.ok).toBe(true);
    expect(thumbView.ok).toBe(true);
    expect(getFileCallCount).toBe(2);
  });
});
