/**
 * @jest-environment node
 */
// Next.js 中间件 CORS 与安全头测试

jest.mock('next/server', () => {
  class MockResponse {
    status: number;
    headers: Map<string, string>;
    body: any;
    constructor(body?: any, init?: { status?: number; headers?: Map<string, string> | Record<string, string> }) {
      this.body = body;
      this.status = init?.status ?? 200;
      this.headers = init?.headers instanceof Map
        ? new Map(init.headers)
        : new Map(Object.entries(init?.headers || {}));
    }
  }

  return {
    NextRequest: jest.fn(),
    NextResponse: Object.assign(MockResponse, {
      next: jest.fn(() => new MockResponse(null, { status: 200 }))
    })
  };
});

import { middleware } from '@/middleware';

describe('middleware CORS & security headers', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CORS_ALLOWED_ORIGINS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('API 响应应暴露 Retry-After / X-RateLimit-* / X-Request-ID / X-Transfer-Mode / Content-Disposition 并允许 X-Admin-Password', () => {
    const request = {
      method: 'POST',
      nextUrl: { pathname: '/api/admin/images' },
      headers: new Map([['origin', 'https://admin.example.com']])
    } as any;

    const response = middleware(request);

    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('X-RateLimit-Remaining');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('X-RateLimit-Reset');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('X-Request-ID');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('X-Transfer-Mode');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Content-Disposition');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('X-Admin-Password');
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('PATCH');
  });

  it('OPTIONS 预检请求应直接返回 200 并携带暴露头与允许头', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://console.example.com';
    const request = {
      method: 'OPTIONS',
      nextUrl: { pathname: '/api/admin/images' },
      headers: new Map([['origin', 'https://console.example.com']])
    } as any;

    const response = middleware(request);

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://console.example.com');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('X-Admin-Password');
  });

  it('应保持 Edge Runtime 安全，不依赖 process.on 或 Node 侧安全模块', () => {
    const originalProcessOn = process.on;
    try {
      (process as any).on = undefined;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { middleware: isolatedMiddleware } = require('@/middleware');
        const request = {
          method: 'GET',
          nextUrl: { pathname: '/api/health' },
          headers: new Map()
        } as any;
        const response = isolatedMiddleware(request);
        expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      });
    } finally {
      process.on = originalProcessOn;
    }
  });
});
