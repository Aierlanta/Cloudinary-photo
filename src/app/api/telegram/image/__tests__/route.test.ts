/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { GET, HEAD } from '../route';
import { resetTelegramImageFetchCachesForTests } from '@/lib/telegram-image-fetch';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const TOKEN = '222333:super_secret_bot_token_value';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeRequest(url: string, headers?: Record<string, string>, method = 'GET'): NextRequest {
  return new NextRequest(url, { method, headers });
}

describe('/api/telegram/image route', () => {
  const originalFetch = global.fetch;
  const originalTokens = process.env.TELEGRAM_BOT_TOKENS;

  beforeEach(() => {
    resetTelegramImageFetchCachesForTests();
    process.env.TELEGRAM_BOT_TOKENS = TOKEN;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.TELEGRAM_BOT_TOKENS = originalTokens;
  });

  it('returns 200 with Cloudflare CDN cache headers, deterministic ETag, magic-byte Content-Type, and no token leaks', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/bot${TOKEN}/getFile`)) {
        return jsonResponse({
          ok: true,
          result: {
            file_id: 'AgACAgIAAxkBAAIB',
            file_unique_id: 'u1',
            file_size: PNG_BYTES.length,
            file_path: 'documents/photo.bin'
          }
        });
      }
      if (url.endsWith(`/file/bot${TOKEN}/documents/photo.bin`)) {
        return new Response(PNG_BYTES, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(PNG_BYTES.length)
          }
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const req = makeRequest('https://example.com/api/telegram/image?file_id=AgACAgIAAxkBAAIB&bot_id=222333');
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('Cloudflare-CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Disposition')).toContain('inline; filename="photo.bin"');
    expect(res.headers.get('Content-Length')).toBe(String(PNG_BYTES.length));
    expect(res.headers.get('ETag')).toBe('"tg-AgACAgIAAxkBAAIB"');

    // Never expose bot token in any response header
    res.headers.forEach((value) => {
      expect(value).not.toContain(TOKEN);
      expect(value).not.toContain('super_secret_bot_token_value');
    });

    const body = new Uint8Array(await res.arrayBuffer());
    expect(body).toEqual(PNG_BYTES);
  });

  it('hashes file_id containing special characters into a deterministic strong ETag', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/getFile')) {
        return jsonResponse({
          ok: true,
          result: { file_id: 'FILE+ID/1==', file_unique_id: 'u2', file_size: PNG_BYTES.length, file_path: 'documents/a.png' }
        });
      }
      if (url.endsWith('/documents/a.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const url = 'https://example.com/api/telegram/image?file_id=' + encodeURIComponent('FILE+ID/1==');
    const res1 = await GET(makeRequest(url));
    const res2 = await GET(makeRequest(url));

    const etag1 = res1.headers.get('ETag');
    const etag2 = res2.headers.get('ETag');
    expect(etag1).toMatch(/^"tg-[a-f0-9]{32}"$/);
    expect(etag1).toBe(etag2);
  });

  it('returns 304 Not Modified with 0 Telegram API calls when If-None-Match matches file_id ETag', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const req = makeRequest('https://example.com/api/telegram/image?file_id=AgACAgIAAxkBAAIB', {
      'if-none-match': '"other", W/"tg-AgACAgIAAxkBAAIB"'
    });
    const res = await GET(req);

    expect(res.status).toBe(304);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.headers.get('ETag')).toBe('"tg-AgACAgIAAxkBAAIB"');
    expect(res.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('Cloudflare-CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it('uses weak ETag for file_path-only requests and preserves 410 when expired', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/documents/legacy.png')) {
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const okRes = await GET(makeRequest('https://example.com/api/telegram/image?file_path=documents/legacy.png'));
    expect(okRes.status).toBe(200);
    const weakEtag = okRes.headers.get('ETag');
    expect(weakEtag).toMatch(/^W\/"tg-path-[a-f0-9]{32}"$/);

    // Matching If-None-Match hits 304 with 0 additional Telegram calls
    const callCountBefore304 = fetchMock.mock.calls.length;
    const notModRes = await GET(
      makeRequest('https://example.com/api/telegram/image?file_path=documents/legacy.png', {
        'if-none-match': weakEtag!
      })
    );
    expect(notModRes.status).toBe(304);
    expect(fetchMock.mock.calls.length).toBe(callCountBefore304);

    // Expired file_path-only returns 410
    const expiredRes = await GET(makeRequest('https://example.com/api/telegram/image?file_path=documents/expired.png'));
    expect(expiredRes.status).toBe(410);
  });

  it('preserves 400 validation errors before 304 and 502 upstream errors', async () => {
    const fetchSpy = jest.fn(async () => new Response('Bad Request', { status: 400 }));
    global.fetch = fetchSpy as unknown as typeof fetch;

    const missingRes = await GET(makeRequest('https://example.com/api/telegram/image', { 'if-none-match': '*' }));
    expect(missingRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const traversalRes = await GET(
      makeRequest('https://example.com/api/telegram/image?file_path=../secret.png', { 'if-none-match': '*' })
    );
    expect(traversalRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const failRes = await GET(makeRequest('https://example.com/api/telegram/image?file_id=BAD_FILE_ID'));
    expect(failRes.status).toBe(502);
  });

  it('supports HEAD with valid headers, stream cancellation, empty body, and If-None-Match 304', async () => {
    const cancelSpy = jest.fn();
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/bot${TOKEN}/getFile`)) {
        return jsonResponse({
          ok: true,
          result: { file_id: 'HEAD_FID', file_unique_id: 'uh', file_size: PNG_BYTES.length, file_path: 'documents/head.bin' }
        });
      }
      if (url.endsWith(`/file/bot${TOKEN}/documents/head.bin`)) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(PNG_BYTES);
            } else {
              // Additional trailing bytes that HEAD should never need after sniff
              controller.enqueue(new Uint8Array(1024));
            }
          },
          cancel() {
            cancelSpy();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(PNG_BYTES.length + 1024)
          }
        });
      }
      return new Response('Not Found', { status: 404 });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const headRes = await HEAD(
      makeRequest('https://example.com/api/telegram/image?file_id=HEAD_FID&bot_id=222333', undefined, 'HEAD')
    );

    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Content-Type')).toBe('image/png');
    expect(headRes.headers.get('CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(headRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(headRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headRes.headers.get('ETag')).toBe('"tg-HEAD_FID"');
    expect(headRes.headers.get('Content-Length')).toBe(String(PNG_BYTES.length + 1024));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    headRes.headers.forEach((value) => {
      expect(value).not.toContain(TOKEN);
    });

    // HEAD with matching If-None-Match -> 304 and 0 Telegram API calls
    const callsBefore304 = fetchMock.mock.calls.length;
    const head304 = await HEAD(
      makeRequest(
        'https://example.com/api/telegram/image?file_id=HEAD_FID',
        { 'if-none-match': '"tg-HEAD_FID"' },
        'HEAD'
      )
    );
    expect(head304.status).toBe(304);
    expect(fetchMock.mock.calls.length).toBe(callsBefore304);
    expect(head304.headers.get('ETag')).toBe('"tg-HEAD_FID"');
    expect(head304.headers.get('CDN-Cache-Control')).toBe(IMMUTABLE_CACHE);
    expect(head304.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect((await head304.arrayBuffer()).byteLength).toBe(0);
  });
});
