/**
 * @jest-environment node
 */
import {
  buildTelegramProxyPath,
  fetchTelegramImage,
  fetchTelegramImageStream,
  isSafeTelegramFilePath,
  parseTelegramProxyUrl,
  primeTelegramFilePathCache,
  resetTelegramImageFetchCachesForTests,
  toZeroCopyUint8Array
} from '@/lib/telegram-image-fetch';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('telegram-image-fetch', () => {
  const originalFetch = global.fetch;
  const originalTokens = process.env.TELEGRAM_BOT_TOKENS;

  beforeEach(() => {
    resetTelegramImageFetchCachesForTests();
    process.env.TELEGRAM_BOT_TOKENS = '111:aaa,222:bbb';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.TELEGRAM_BOT_TOKENS = originalTokens;
  });

  it('builds a relative proxy path and parses relative/absolute proxy urls', () => {
    const path = buildTelegramProxyPath({ fileId: 'FID', botId: '222', filePath: 'documents/a.png' });
    expect(path).toBe('/api/telegram/image?file_id=FID&bot_id=222&file_path=documents%2Fa.png');

    expect(parseTelegramProxyUrl(path)).toEqual({ fileId: 'FID', botId: '222', filePath: 'documents/a.png' });
    // 线上 request.url 会变成 https://localhost:3000，这类绝对地址也要识别为站内代理
    expect(parseTelegramProxyUrl(`https://localhost:3000${path}`)).toEqual({
      fileId: 'FID',
      botId: '222',
      filePath: 'documents/a.png'
    });
    expect(parseTelegramProxyUrl('https://res.cloudinary.com/demo/image/upload/a.png')).toBeNull();
    expect(parseTelegramProxyUrl('/api/telegram/image')).toBeNull();
  });

  it('refreshes an expired file_path via file_id', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bot111:aaa/getMe')) return jsonResponse({ ok: true, result: { id: 111 } });
      if (url.endsWith('/bot222:bbb/getMe')) return jsonResponse({ ok: true, result: { id: 222 } });
      if (url.includes('/bot222:bbb/getFile')) {
        return jsonResponse({ ok: true, result: { file_id: 'FID-REFRESH', file_unique_id: 'u', file_size: 12, file_path: 'documents/new.png' } });
      }
      if (url.includes('/getFile')) return jsonResponse({ ok: false, description: 'Bad Request: wrong file_id' }, 400);
      if (url.endsWith('/file/bot222:bbb/documents/new.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await fetchTelegramImage({ fileId: 'FID-REFRESH', botId: '222', filePath: 'documents/old.png' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filePath).toBe('documents/new.png');
    expect(result.contentType).toBe('image/png');
    expect(new Uint8Array(result.buffer)).toEqual(PNG_BYTES);
  });

  it('returns 410 when only an expired file_path is given', async () => {
    global.fetch = jest.fn(async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch;

    const result = await fetchTelegramImage({ filePath: 'documents/expired.png' });

    expect(result).toEqual(expect.objectContaining({ ok: false, status: 410 }));
    if (result.ok) return;
    expect(result.body.error).toBe('FILE_PATH_EXPIRED');
  });

  it('caches file_id -> file_path across requests and avoids getMe when token prefix matches bot_id', async () => {
    let getFileCalls = 0;
    let getMeCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/getMe')) {
        getMeCalls++;
        return jsonResponse({ ok: true, result: { id: 222 } });
      }
      if (url.includes('/bot222:bbb/getFile')) {
        getFileCalls++;
        return jsonResponse({
          ok: true,
          result: { file_id: 'FID-CACHE', file_unique_id: 'u', file_size: 12, file_path: 'documents/cached.png' }
        });
      }
      if (url.endsWith('/file/bot222:bbb/documents/cached.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const first = await fetchTelegramImage({ fileId: 'FID-CACHE', botId: '222' });
    const second = await fetchTelegramImage({ fileId: 'FID-CACHE', botId: '222' });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(getMeCalls).toBe(0);
    expect(getFileCalls).toBe(1);
  });

  it('invalidates cached file_path immediately on 404 and refreshes via getFile', async () => {
    let getFileCount = 0;
    let oldPathServed = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bot222:bbb/getFile')) {
        getFileCount++;
        const path = getFileCount === 1 ? 'documents/v1.png' : 'documents/v2.png';
        return jsonResponse({
          ok: true,
          result: { file_id: 'FID-INV', file_unique_id: 'u', file_size: 12, file_path: path }
        });
      }
      if (url.endsWith('/file/bot222:bbb/documents/v1.png')) {
        oldPathServed++;
        if (oldPathServed === 1) {
          return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Response('Gone', { status: 404 });
      }
      if (url.endsWith('/file/bot222:bbb/documents/v2.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const first = await fetchTelegramImage({ fileId: 'FID-INV', botId: '222' });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.filePath).toBe('documents/v1.png');

    const second = await fetchTelegramImage({ fileId: 'FID-INV', botId: '222' });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.filePath).toBe('documents/v2.png');
    expect(getFileCount).toBe(2);
  });

  it('coalesces concurrent getFile calls for the same file_id', async () => {
    let getFileCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bot222:bbb/getFile')) {
        getFileCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({
          ok: true,
          result: { file_id: 'FID-COALESCE', file_unique_id: 'u', file_size: 12, file_path: 'documents/shared.png' }
        });
      }
      if (url.endsWith('/file/bot222:bbb/documents/shared.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const [a, b] = await Promise.all([
      fetchTelegramImage({ fileId: 'FID-COALESCE', botId: '222' }),
      fetchTelegramImage({ fileId: 'FID-COALESCE', botId: '222' })
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(getFileCalls).toBe(1);
  });

  it('rejects path traversal and unsafe file_path inputs with 400', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    expect(isSafeTelegramFilePath('documents/file_1.png')).toBe(true);
    expect(isSafeTelegramFilePath('../secret')).toBe(false);
    expect(isSafeTelegramFilePath('/leading/slash.png')).toBe(false);
    expect(isSafeTelegramFilePath('documents/a\r\nb.png')).toBe(false);

    const res = await fetchTelegramImage({ filePath: '../../bot111:aaa/getMe' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('streams via fetchTelegramImageStream with magic-byte sniffing and preserves exact bytes', async () => {
    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES.slice(0, 4));
        controller.enqueue(PNG_BYTES.slice(4));
        controller.close();
      }
    });
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bot222:bbb/getFile')) {
        return jsonResponse({
          ok: true,
          result: { file_id: 'FID-STREAM', file_unique_id: 'u', file_size: 12, file_path: 'documents/stream.bin' }
        });
      }
      if (url.endsWith('/file/bot222:bbb/documents/stream.bin')) {
        return new Response(bodyStream, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(PNG_BYTES.length) }
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchTelegramImageStream({ fileId: 'FID-STREAM', botId: '222' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.contentType).toBe('image/png');
    expect(result.contentLength).toBe(PNG_BYTES.length);

    const reader = result.stream.getReader();
    const parts: Uint8Array[] = [];
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) parts.push(value);
    }
    const combined = Buffer.concat(parts.map((p) => Buffer.from(p)));
    expect(new Uint8Array(combined)).toEqual(PNG_BYTES);
  });

  it('creates zero-copy Uint8Array views over Buffer without duplicating memory', () => {
    const buf = Buffer.from([1, 2, 3, 4]);
    const view = toZeroCopyUint8Array(buf);
    expect(view.buffer).toBe(buf.buffer);
    expect(view.byteOffset).toBe(buf.byteOffset);
    expect(view.byteLength).toBe(buf.byteLength);
  });

  it('primeTelegramFilePathCache pre-warms file_path and token caches for 0 getFile calls on first view', async () => {
    let getFileCalls = 0;
    let downloadCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/getFile')) {
        getFileCalls++;
        return jsonResponse({ ok: false, description: 'Should not call getFile' }, 500);
      }
      if (url.endsWith('/file/bot222:bbb/documents/primed.png')) {
        downloadCalls++;
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    primeTelegramFilePathCache('FID-PRIMED', '222:bbb', 'documents/primed.png');

    const result = await fetchTelegramImage({ fileId: 'FID-PRIMED', botId: '222' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.filePath).toBe('documents/primed.png');
      expect(result.contentType).toBe('image/png');
    }
    expect(getFileCalls).toBe(0);
    expect(downloadCalls).toBe(1);
  });

  it('primeTelegramFilePathCache ignores empty or unsafe file_path inputs', async () => {
    let getFileCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bot222:bbb/getFile')) {
        getFileCalls++;
        return jsonResponse({
          ok: true,
          result: { file_id: 'FID-SAFE', file_unique_id: 'u', file_size: 12, file_path: 'documents/real.png' }
        });
      }
      if (url.endsWith('/file/bot222:bbb/documents/real.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    primeTelegramFilePathCache('', '222:bbb', 'documents/x.png');
    primeTelegramFilePathCache('FID-SAFE', '', 'documents/x.png');
    primeTelegramFilePathCache('FID-SAFE', '222:bbb', '../traversal.png');
    primeTelegramFilePathCache('FID-SAFE', '222:bbb', '/leading/slash.png');

    const result = await fetchTelegramImage({ fileId: 'FID-SAFE', botId: '222' });
    expect(result.ok).toBe(true);
    expect(getFileCalls).toBe(1);
  });
});
