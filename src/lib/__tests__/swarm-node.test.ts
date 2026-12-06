jest.mock('next/server', () => {
  class NextRequest {}
  class NextResponse {}
  return { NextRequest, NextResponse };
});

describe('swarm-node offline filtering', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  function loadModule() {
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../swarm-node') as typeof import('../swarm-node');
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it('没有远端节点时不返回离线 owner 节点', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    delete process.env.NEXT_PUBLIC_BACKEND_NODES;
    global.fetch = jest.fn() as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds } = loadModule();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('冷启动应 fail-open 不阻塞首包并在后台探测完成后排除 offline 远端节点', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    process.env.NEXT_PUBLIC_BACKEND_NODES = 'node-2|Node 2|http://node2.example.com';
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: jest.fn()
    }) as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds, waitForNodeStatusRefresh } = loadModule();
    // 冷启动立即放行，不阻塞首个公开请求
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
    await waitForNodeStatusRefresh();
    // 后台探测完成后，后续请求立即命中缓存排除离线节点
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual(['node-2']);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://node2.example.com/api/status?mode=summary',
      expect.objectContaining({
        cache: 'no-store',
        redirect: 'follow'
      })
    );
  });

  it('degraded 节点不会被当作 offline 排除', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    process.env.NEXT_PUBLIC_BACKEND_NODES = 'node-2|Node 2|http://node2.example.com';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        data: { status: 'degraded' }
      })
    }) as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds } = loadModule();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
  });

  it('探测间隔为 0 时不请求远端节点', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    process.env.NEXT_PUBLIC_BACKEND_NODES = 'node-2|Node 2|http://node2.example.com';
    process.env.SWARM_PEER_PROBE_INTERVAL_MS = '0';
    global.fetch = jest.fn() as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds } = loadModule();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('探测间隔内不重复请求远端节点', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    process.env.NEXT_PUBLIC_BACKEND_NODES = 'node-2|Node 2|http://node2.example.com';
    process.env.SWARM_PEER_PROBE_INTERVAL_MS = '3600000';
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: jest.fn()
    }) as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds, waitForNodeStatusRefresh } = loadModule();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
    await waitForNodeStatusRefresh();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual(['node-2']);
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual(['node-2']);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('探测超时会降级为 unknown，不会误排除慢节点', async () => {
    process.env.NODE_ID = 'local';
    process.env.PUBLIC_API_BASE_URL = 'http://localhost:3000';
    process.env.NEXT_PUBLIC_BACKEND_NODES = 'node-2|Node 2|http://node2.example.com';
    global.fetch = jest.fn().mockRejectedValue(Object.assign(new Error('timeout'), {
      name: 'AbortError'
    })) as unknown as typeof fetch;

    const { getExplicitlyOfflineNodeIds } = loadModule();
    await expect(getExplicitlyOfflineNodeIds()).resolves.toEqual([]);
  });

  it('图片 owner 优先通过节点 ID 从运行时配置解析域名', () => {
    process.env.NODE_ID = '0';
    process.env.PUBLIC_API_BASE_URL = 'https://img.aierlanta.net';
    process.env.NEXT_PUBLIC_BACKEND_NODES = JSON.stringify([
      { id: '0', name: 'NODE 0', baseUrl: 'https://img.aierlanta.net' },
      { id: '1', name: 'NODE 1', baseUrl: 'https://image.aliceeee.com' }
    ]);

    const { getImageOwner } = loadModule();
    const owner = getImageOwner({
      ownerNodeId: '1'
    });

    expect(owner).toMatchObject({
      id: '1',
      baseUrl: 'https://image.aliceeee.com'
    });
  });
});
