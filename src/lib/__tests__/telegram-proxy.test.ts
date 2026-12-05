/**
 * @jest-environment node
 */
const mockClose = jest.fn().mockResolvedValue(undefined);
const mockProxyAgentCtor = jest.fn().mockImplementation((url: string) => ({
  url,
  close: mockClose
}));

jest.mock('undici', () => ({
  ProxyAgent: mockProxyAgentCtor
}));

import {
  buildFetchInitFor,
  maskTelegramBotToken,
  redactTelegramBotTokenInUrl,
  resetTelegramProxyAgentForTests
} from '@/lib/telegram-proxy';

describe('telegram-proxy', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    resetTelegramProxyAgentForTests();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('reuses a singleton ProxyAgent for the same TELEGRAM_PROXY_URL', () => {
    process.env.TELEGRAM_PROXY_ENABLED = 'true';
    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:7890';

    const init1 = buildFetchInitFor('https://api.telegram.org/bot123:abc/getMe', { cache: 'no-store' }) as any;
    const init2 = buildFetchInitFor('https://api.telegram.org/file/bot123:abc/photos/a.jpg') as any;

    expect(mockProxyAgentCtor).toHaveBeenCalledTimes(1);
    expect(init1.dispatcher).toBeDefined();
    expect(init1.dispatcher).toBe(init2.dispatcher);
  });

  it('recreates ProxyAgent and closes the old one when TELEGRAM_PROXY_URL changes', () => {
    process.env.TELEGRAM_PROXY_ENABLED = 'true';
    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:7890';
    const init1 = buildFetchInitFor('https://api.telegram.org/bot123:abc/getMe') as any;

    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:7891';
    const init2 = buildFetchInitFor('https://api.telegram.org/bot123:abc/getMe') as any;

    expect(mockProxyAgentCtor).toHaveBeenCalledTimes(2);
    expect(init1.dispatcher).not.toBe(init2.dispatcher);
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it('does not attach dispatcher for non-Telegram URLs', () => {
    process.env.TELEGRAM_PROXY_ENABLED = 'true';
    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:7890';

    const init = buildFetchInitFor('https://res.cloudinary.com/demo/image/upload/a.jpg', { cache: 'no-store' }) as any;
    expect(init.dispatcher).toBeUndefined();
    expect(mockProxyAgentCtor).not.toHaveBeenCalled();
  });

  it('redacts Telegram bot tokens in URLs and masks raw tokens', () => {
    expect(redactTelegramBotTokenInUrl('https://api.telegram.org/file/bot123456:SECRET_TOKEN/photos/a.jpg'))
      .toBe('https://api.telegram.org/file/bot***/photos/a.jpg');
    expect(redactTelegramBotTokenInUrl('https://api.telegram.org/bot123456:SECRET_TOKEN/getFile?file_id=1'))
      .toBe('https://api.telegram.org/bot***/getFile?file_id=1');
    expect(maskTelegramBotToken('123456:SECRET_TOKEN')).toBe('1234...OKEN');
  });
});
