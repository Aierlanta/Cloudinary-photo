import React, { useCallback, useEffect } from 'react';
import { render, waitFor } from '@testing-library/react';
import { AdminApiProvider, useAdminApi, type BackendNode } from '../admin-api-client';

describe('AdminApiProvider hydration stability', () => {
  const originalBackendNodes = process.env.NEXT_PUBLIC_BACKEND_NODES;
  const originalPublicApiBaseUrl = process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL;
  const originalNodeId = process.env.NEXT_PUBLIC_NODE_ID;
  const originalNodeName = process.env.NEXT_PUBLIC_NODE_NAME;
  const originalFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
    delete process.env.NEXT_PUBLIC_BACKEND_NODES;
    delete process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL;
    delete process.env.NEXT_PUBLIC_NODE_ID;
    delete process.env.NEXT_PUBLIC_NODE_NAME;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ success: true, data: {} })
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    if (originalBackendNodes === undefined) delete process.env.NEXT_PUBLIC_BACKEND_NODES;
    else process.env.NEXT_PUBLIC_BACKEND_NODES = originalBackendNodes;

    if (originalPublicApiBaseUrl === undefined) delete process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL;
    else process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL = originalPublicApiBaseUrl;

    if (originalNodeId === undefined) delete process.env.NEXT_PUBLIC_NODE_ID;
    else process.env.NEXT_PUBLIC_NODE_ID = originalNodeId;

    if (originalNodeName === undefined) delete process.env.NEXT_PUBLIC_NODE_NAME;
    else process.env.NEXT_PUBLIC_NODE_NAME = originalNodeName;

    global.fetch = originalFetch;
    jest.clearAllMocks();
  });

  it('keeps nodes and fetchAllNodes references stable across hydration when NEXT_PUBLIC_BACKEND_NODES is set', async () => {
    process.env.NEXT_PUBLIC_BACKEND_NODES = JSON.stringify([
      { id: 'node-a', name: 'Node A', baseUrl: 'http://127.0.0.1:3099' },
      { id: 'node-b', name: 'Node B', baseUrl: 'http://127.0.0.1:3100' }
    ]);
    process.env.NEXT_PUBLIC_NODE_ID = 'node-a';

    const seenNodesRefs: BackendNode[][] = [];
    const seenFetchAllNodesRefs: Array<ReturnType<typeof useAdminApi>['fetchAllNodes']> = [];
    const seenAdminFetchRefs: Array<ReturnType<typeof useAdminApi>['adminFetch']> = [];
    const seenRefreshStatusesRefs: Array<ReturnType<typeof useAdminApi>['refreshNodeStatuses']> = [];
    const configEffectRuns = jest.fn();
    const cloudinaryEffectRuns = jest.fn();

    function Consumer() {
      const { nodes, fetchAllNodes, adminFetch, refreshNodeStatuses } = useAdminApi();
      seenNodesRefs.push(nodes);
      seenFetchAllNodesRefs.push(fetchAllNodes);
      seenAdminFetchRefs.push(adminFetch);
      seenRefreshStatusesRefs.push(refreshNodeStatuses);

      const loadConfig = useCallback(() => {
        configEffectRuns();
        void adminFetch('/api/admin/config');
      }, [adminFetch]);

      const loadCloudinary = useCallback(() => {
        if (nodes.length === 0) return;
        cloudinaryEffectRuns();
        void fetchAllNodes('/api/status?mode=cloudinary');
      }, [fetchAllNodes, nodes]);

      useEffect(() => {
        loadConfig();
      }, [loadConfig]);

      useEffect(() => {
        loadCloudinary();
      }, [loadCloudinary]);

      return <div data-testid="node-count">{nodes.length}</div>;
    }

    render(
      <AdminApiProvider>
        <Consumer />
      </AdminApiProvider>
    );

    await waitFor(() => {
      expect(seenNodesRefs.length).toBeGreaterThanOrEqual(2);
    });

    const firstNodes = seenNodesRefs[0];
    const firstFetchAll = seenFetchAllNodesRefs[0];
    const firstAdminFetch = seenAdminFetchRefs[0];
    const firstRefreshStatuses = seenRefreshStatusesRefs[0];

    expect(firstNodes).toHaveLength(2);
    for (const ref of seenNodesRefs) {
      expect(ref).toBe(firstNodes);
    }
    for (const ref of seenFetchAllNodesRefs) {
      expect(ref).toBe(firstFetchAll);
    }
    for (const ref of seenAdminFetchRefs) {
      expect(ref).toBe(firstAdminFetch);
    }
    for (const ref of seenRefreshStatusesRefs) {
      expect(ref).toBe(firstRefreshStatuses);
    }

    expect(configEffectRuns).toHaveBeenCalledTimes(1);
    expect(cloudinaryEffectRuns).toHaveBeenCalledTimes(1);
  });

  it('keeps nodes and fetchAllNodes stable when NEXT_PUBLIC_PUBLIC_API_BASE_URL is set without NEXT_PUBLIC_BACKEND_NODES', async () => {
    process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL = 'https://img.example.com';

    const seenNodesRefs: BackendNode[][] = [];
    const seenFetchAllNodesRefs: Array<ReturnType<typeof useAdminApi>['fetchAllNodes']> = [];

    function Consumer() {
      const { nodes, fetchAllNodes } = useAdminApi();
      seenNodesRefs.push(nodes);
      seenFetchAllNodesRefs.push(fetchAllNodes);
      return null;
    }

    render(
      <AdminApiProvider>
        <Consumer />
      </AdminApiProvider>
    );

    await waitFor(() => {
      expect(seenNodesRefs.length).toBeGreaterThanOrEqual(2);
    });

    expect(seenNodesRefs[0]).toEqual([
      expect.objectContaining({ id: 'local', baseUrl: 'https://img.example.com' })
    ]);
    for (const ref of seenNodesRefs) {
      expect(ref).toBe(seenNodesRefs[0]);
    }
    for (const ref of seenFetchAllNodesRefs) {
      expect(ref).toBe(seenFetchAllNodesRefs[0]);
    }
  });

  it('fires split mount effects only once when NEXT_PUBLIC_BACKEND_NODES is unset and origin hydrates', async () => {
    const configFetchCalls = jest.fn();
    const cloudinaryFetchCalls = jest.fn();
    const summaryFetchCalls = jest.fn();
    const seenFetchAllNodesRefs: Array<ReturnType<typeof useAdminApi>['fetchAllNodes']> = [];

    function Consumer() {
      const { nodes, adminFetch, fetchAllNodes, refreshNodeStatuses } = useAdminApi();
      seenFetchAllNodesRefs.push(fetchAllNodes);

      const loadConfig = useCallback(() => {
        configFetchCalls();
        void adminFetch('/api/admin/config');
      }, [adminFetch]);

      const loadNodeViews = useCallback(() => {
        if (nodes.length === 0) return;
        summaryFetchCalls();
        cloudinaryFetchCalls();
        void refreshNodeStatuses();
        void fetchAllNodes('/api/status?mode=cloudinary');
      }, [fetchAllNodes, nodes, refreshNodeStatuses]);

      useEffect(() => {
        loadConfig();
      }, [loadConfig]);

      useEffect(() => {
        loadNodeViews();
      }, [loadNodeViews]);

      return null;
    }

    render(
      <AdminApiProvider>
        <Consumer />
      </AdminApiProvider>
    );

    await waitFor(() => {
      expect(cloudinaryFetchCalls).toHaveBeenCalledTimes(1);
    });

    expect(configFetchCalls).toHaveBeenCalledTimes(1);
    expect(summaryFetchCalls).toHaveBeenCalledTimes(1);
    expect(cloudinaryFetchCalls).toHaveBeenCalledTimes(1);
    for (const ref of seenFetchAllNodesRefs) {
      expect(ref).toBe(seenFetchAllNodesRefs[0]);
    }
  });
});
