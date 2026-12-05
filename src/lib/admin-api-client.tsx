'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

export interface BackendNode {
  id: string;
  name: string;
  baseUrl: string;
}

const CURRENT_FRONTEND_NODE_NAME = '__current_frontend_node__';

export function getNodeDisplayName(node: BackendNode, currentNodeLabel: string): string {
  return node.name === CURRENT_FRONTEND_NODE_NAME ? currentNodeLabel : node.name;
}

export interface NodeHealthStatus {
  nodeId: string;
  status: 'unknown' | 'online' | 'offline' | 'degraded';
  latencyMs?: number;
  version?: string;
  message?: string;
  checkedAt?: string;
}

export interface NodeFetchResult<T = unknown> {
  node: BackendNode;
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

interface AdminApiContextValue {
  nodes: BackendNode[];
  selectedNode: BackendNode;
  selectedNodeId: string;
  setSelectedNodeId: (nodeId: string) => void;
  nodeStatuses: Record<string, NodeHealthStatus>;
  refreshNodeStatuses: () => Promise<void>;
  authToken: string | null;
  setAuthToken: (token: string | null) => void;
  clearAuthToken: () => void;
  adminFetch: (path: string, init?: RequestInit) => Promise<Response>;
  buildAdminUrl: (path: string) => string;
  buildNodeUrl: (nodeId: string, path: string) => string;
  fetchNode: (nodeId: string, path: string, init?: RequestInit) => Promise<Response>;
  fetchAllNodes: <T = unknown>(path: string, init?: RequestInit) => Promise<NodeFetchResult<T>[]>;
}

const AUTH_TOKEN_KEY = 'adminToken';
const SELECTED_NODE_KEY = 'admin-selected-node-id';
const NODE_PROBE_TIMEOUT_MS = 10_000;

function fetchWithOptionalTimeout(
  url: string,
  init: RequestInit,
  timeoutMs?: number
): Promise<Response> {
  if (!timeoutMs || timeoutMs <= 0) {
    return fetch(url, init);
  }

  const controller = new AbortController();
  const externalSignal = init.signal;
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
      return fetch(url, { ...init, signal: controller.signal });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);

  return fetch(url, { ...init, signal: controller.signal })
    .catch((error) => {
      if (timedOut && error instanceof Error && error.name === 'AbortError') {
        throw new DOMException('Request timed out', 'TimeoutError');
      }
      throw error;
    })
    .finally(() => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    });
}

const AdminApiContext = createContext<AdminApiContextValue | null>(null);

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function getCurrentOrigin(): string {
  if (typeof window === 'undefined') return '';
  return window.location.origin;
}

function getCurrentFrontendNodeId(): string {
  return process.env.NEXT_PUBLIC_NODE_ID || 'local';
}

function getSelectedNodeStorageKey(): string {
  return `${SELECTED_NODE_KEY}:${getCurrentFrontendNodeId()}:${getCurrentOrigin()}`;
}

function normalizeNode(input: Partial<BackendNode>, fallbackIndex: number): BackendNode | null {
  const baseUrl = typeof input.baseUrl === 'string' ? normalizeBaseUrl(input.baseUrl) : '';
  if (!baseUrl) return null;
  const id = input.id || `node-${fallbackIndex + 1}`;
  return {
    id,
    name: input.name || id,
    baseUrl
  };
}

function parseBackendNodes(currentOrigin: string): BackendNode[] {
  const raw = process.env.NEXT_PUBLIC_BACKEND_NODES;
  const currentNode = normalizeNode({
    id: process.env.NEXT_PUBLIC_NODE_ID || 'local',
    name: process.env.NEXT_PUBLIC_NODE_NAME || CURRENT_FRONTEND_NODE_NAME,
    baseUrl: process.env.NEXT_PUBLIC_PUBLIC_API_BASE_URL || currentOrigin
  }, 0);

  if (!raw) {
    return currentNode ? [currentNode] : [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const nodes = parsed
        .map((item, index) => normalizeNode(item, index))
        .filter((node): node is BackendNode => !!node);
      return nodes.length > 0 ? nodes : (currentNode ? [currentNode] : []);
    }
  } catch {
    // 支持简易格式：id|name|url,id2|name2|url2
  }

  const nodes = raw
    .split(',')
    .map((part, index) => {
      const [id, name, baseUrl] = part.split('|').map((value) => value?.trim());
      return normalizeNode({ id, name, baseUrl: baseUrl || name || id }, index);
    })
    .filter((node): node is BackendNode => !!node);

  return nodes.length > 0 ? nodes : (currentNode ? [currentNode] : []);
}

function getPreferredDefaultNode(nodes: BackendNode[], currentOrigin: string): BackendNode {
  const currentNodeId = getCurrentFrontendNodeId();
  const normalizedCurrentOrigin = normalizeBaseUrl(currentOrigin);
  return nodes.find((node) => node.id === currentNodeId)
    || nodes.find((node) => normalizeBaseUrl(node.baseUrl) === normalizedCurrentOrigin)
    || nodes[0]
    || { id: 'local', name: CURRENT_FRONTEND_NODE_NAME, baseUrl: currentOrigin };
}

function mergeHeaders(initHeaders: HeadersInit | undefined, authToken: string | null): Headers {
  const headers = new Headers(initHeaders);
  if (authToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  return headers;
}

function createUnknownNodeStatuses(nodes: BackendNode[]): Record<string, NodeHealthStatus> {
  return Object.fromEntries(nodes.map((node) => [
    node.id,
    {
      nodeId: node.id,
      status: 'unknown' as const
    }
  ]));
}

function areNodesEqual(a: BackendNode[], b: BackendNode[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].name !== b[i].name ||
      a[i].baseUrl !== b[i].baseUrl
    ) {
      return false;
    }
  }
  return true;
}

export function AdminApiProvider({ children }: { children: React.ReactNode }) {
  const [clientOrigin, setClientOrigin] = useState('');
  const stableNodesRef = useRef<BackendNode[] | null>(null);
  const nodes = useMemo(() => {
    const nextNodes = parseBackendNodes(clientOrigin);
    if (stableNodesRef.current && areNodesEqual(stableNodesRef.current, nextNodes)) {
      return stableNodesRef.current;
    }
    stableNodesRef.current = nextNodes;
    return nextNodes;
  }, [clientOrigin]);
  const fallbackNode = useMemo(() => (
    getPreferredDefaultNode(nodes, clientOrigin)
  ), [clientOrigin, nodes]);
  const [selectedNodeId, setSelectedNodeIdState] = useState(fallbackNode.id);
  const [authToken, setAuthTokenState] = useState<string | null>(null);
  const [nodeStatuses, setNodeStatuses] = useState<Record<string, NodeHealthStatus>>(() => createUnknownNodeStatuses(nodes));

  // Keep refs synced synchronously so fetchNode / adminFetch do not change
  // identity during initial clientOrigin/authToken hydration (prevents 2-4x
  // duplicate fetches on mount).
  const authTokenRef = useRef<string | null>(
    typeof window !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null
  );
  const hydratedRef = useRef(false);

  useEffect(() => {
    const origin = getCurrentOrigin();
    const resolvedNodes = parseBackendNodes(origin);
    const resolvedFallback = getPreferredDefaultNode(resolvedNodes, origin);
    const storedNodeId = localStorage.getItem(getSelectedNodeStorageKey());
    const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);

    authTokenRef.current = storedToken;
    hydratedRef.current = true;

    setClientOrigin((prev) => (prev === origin ? prev : origin));
    setSelectedNodeIdState((prev) => {
      const next = storedNodeId && resolvedNodes.some((node) => node.id === storedNodeId)
        ? storedNodeId
        : resolvedFallback.id;
      return prev === next ? prev : next;
    });
    setAuthTokenState((prev) => (prev === storedToken ? prev : storedToken));
  }, []);

  const selectedNode = nodes.find((node) => node.id === selectedNodeId) || fallbackNode;
  const nodeById = useMemo(() => {
    return new Map(nodes.map((node) => [node.id, node]));
  }, [nodes]);

  const nodesRef = useRef(nodes);
  const nodeByIdRef = useRef(nodeById);
  const selectedNodeRef = useRef(selectedNode);
  const fallbackNodeRef = useRef(fallbackNode);
  nodesRef.current = nodes;
  nodeByIdRef.current = nodeById;
  selectedNodeRef.current = selectedNode;
  fallbackNodeRef.current = fallbackNode;
  if (hydratedRef.current) {
    authTokenRef.current = authToken;
  }

  const setSelectedNodeId = useCallback((nodeId: string) => {
    setSelectedNodeIdState(nodeId);
    localStorage.setItem(getSelectedNodeStorageKey(), nodeId);
  }, []);

  const setAuthToken = useCallback((token: string | null) => {
    authTokenRef.current = token;
    hydratedRef.current = true;
    setAuthTokenState(token);
    if (token) {
      localStorage.setItem(AUTH_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  }, []);

  const clearAuthToken = useCallback(() => setAuthToken(null), [setAuthToken]);

  const buildNodeUrl = useCallback((nodeId: string, path: string) => {
    if (/^https?:\/\//i.test(path)) return path;
    const node = nodeByIdRef.current.get(nodeId) || selectedNodeRef.current || fallbackNodeRef.current;
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const base = normalizeBaseUrl(node.baseUrl || getCurrentOrigin());
    return base ? `${base}${normalizedPath}` : normalizedPath;
  }, []);

  const fetchNode = useCallback((nodeId: string, path: string, init: RequestInit = {}) => {
    const token = authTokenRef.current ?? (typeof window !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null);
    return fetch(buildNodeUrl(nodeId, path), {
      ...init,
      headers: mergeHeaders(init.headers, token),
      credentials: 'same-origin'
    });
  }, [buildNodeUrl]);

  const buildAdminUrl = useCallback((path: string) => {
    return buildNodeUrl(selectedNodeId, path);
  }, [buildNodeUrl, selectedNodeId]);

  const adminFetch = useCallback((path: string, init: RequestInit = {}) => {
    return fetchNode(selectedNodeId, path, init);
  }, [fetchNode, selectedNodeId]);

  const fetchAllNodes = useCallback(async <T = unknown,>(path: string, init: RequestInit = {}) => {
    const currentNodes = nodesRef.current;
    const token = authTokenRef.current ?? (typeof window !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null);
    return Promise.all(currentNodes.map(async (node) => {
      try {
        const response = await fetchWithOptionalTimeout(
          buildNodeUrl(node.id, path),
          {
            ...init,
            headers: mergeHeaders(init.headers, token),
            credentials: 'same-origin'
          },
          NODE_PROBE_TIMEOUT_MS
        );
        let data: T | undefined;
        try {
          data = await response.json() as T;
        } catch {
          data = undefined;
        }
        return {
          node,
          ok: response.ok,
          status: response.status,
          data,
          error: response.ok ? undefined : response.statusText
        };
      } catch (error) {
        return {
          node,
          ok: false,
          status: 0,
          error: error instanceof Error ? error.message : '网络错误'
        };
      }
    }));
  }, [buildNodeUrl]);

  const refreshNodeStatuses = useCallback(async () => {
    const currentNodes = nodesRef.current;
    const token = authTokenRef.current ?? (typeof window !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null);
    const results = await Promise.all(currentNodes.map(async (node) => {
      const startedAt = performance.now();
      try {
        const response = await fetchWithOptionalTimeout(
          buildNodeUrl(node.id, '/api/status?mode=summary'),
          {
            headers: mergeHeaders(undefined, token),
            credentials: 'same-origin'
          },
          NODE_PROBE_TIMEOUT_MS
        );
        const latencyMs = Math.round(performance.now() - startedAt);
        const data = await response.json().catch(() => null);
        const reportedStatus = data?.data?.status;
        return [
          node.id,
          {
            nodeId: node.id,
            status: response.ok && reportedStatus === 'healthy'
              ? 'online'
              : response.ok
                ? 'degraded'
                : 'offline',
            latencyMs,
            version: data?.data?.version,
            message: response.ok ? reportedStatus : response.statusText,
            checkedAt: new Date().toISOString()
          } satisfies NodeHealthStatus
        ] as const;
      } catch (error) {
        return [
          node.id,
          {
            nodeId: node.id,
            status: 'offline',
            message: error instanceof Error ? error.message : '网络错误',
            checkedAt: new Date().toISOString()
          } satisfies NodeHealthStatus
        ] as const;
      }
    }));

    setNodeStatuses(Object.fromEntries(results));
  }, [buildNodeUrl]);

  useEffect(() => {
    setNodeStatuses((previous) => ({
      ...createUnknownNodeStatuses(nodes),
      ...previous
    }));
  }, [nodes]);

  const value = useMemo<AdminApiContextValue>(() => ({
    nodes,
    selectedNode,
    selectedNodeId,
    setSelectedNodeId,
    nodeStatuses,
    refreshNodeStatuses,
    authToken,
    setAuthToken,
    clearAuthToken,
    adminFetch,
    buildAdminUrl,
    buildNodeUrl,
    fetchNode,
    fetchAllNodes
  }), [
    nodes,
    selectedNode,
    selectedNodeId,
    setSelectedNodeId,
    nodeStatuses,
    refreshNodeStatuses,
    authToken,
    setAuthToken,
    clearAuthToken,
    adminFetch,
    buildAdminUrl,
    buildNodeUrl,
    fetchNode,
    fetchAllNodes
  ]);

  return <AdminApiContext.Provider value={value}>{children}</AdminApiContext.Provider>;
}

const FALLBACK_NODE: BackendNode = {
  id: 'local',
  name: CURRENT_FRONTEND_NODE_NAME,
  baseUrl: ''
};

const FALLBACK_NODES: BackendNode[] = [FALLBACK_NODE];

const FALLBACK_NODE_STATUSES: Record<string, NodeHealthStatus> = {
  [FALLBACK_NODE.id]: { nodeId: FALLBACK_NODE.id, status: 'unknown' }
};

const fallbackNoop = () => {};
const fallbackAsyncNoop = async () => {};
const fallbackBuildAdminUrl = (path: string) => path;
const fallbackBuildNodeUrl = (_nodeId: string, path: string) => path;
const fallbackAdminFetch = (path: string, init?: RequestInit) => fetch(path, init);
const fallbackFetchNode = (_nodeId: string, path: string, init?: RequestInit) => fetch(path, init);
const fallbackFetchAllNodes = async <T = unknown,>(path: string, init?: RequestInit) => {
  try {
    const response = await fetch(path, init);
    let data: T | undefined;
    try {
      data = await response.json() as T;
    } catch {
      data = undefined;
    }
    return [{ node: FALLBACK_NODE, ok: response.ok, status: response.status, data, error: response.ok ? undefined : response.statusText }];
  } catch (error) {
    return [{ node: FALLBACK_NODE, ok: false, status: 0, error: error instanceof Error ? error.message : '网络错误' }];
  }
};

export function useAdminApi(): AdminApiContextValue {
  const value = useContext(AdminApiContext);
  if (value) {
    return value;
  }

  return {
    nodes: FALLBACK_NODES,
    selectedNode: FALLBACK_NODE,
    selectedNodeId: FALLBACK_NODE.id,
    setSelectedNodeId: fallbackNoop,
    nodeStatuses: FALLBACK_NODE_STATUSES,
    refreshNodeStatuses: fallbackAsyncNoop,
    authToken: typeof window !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null,
    setAuthToken: fallbackNoop,
    clearAuthToken: fallbackNoop,
    buildAdminUrl: fallbackBuildAdminUrl,
    buildNodeUrl: fallbackBuildNodeUrl,
    adminFetch: fallbackAdminFetch,
    fetchNode: fallbackFetchNode,
    fetchAllNodes: fallbackFetchAllNodes
  };
}
