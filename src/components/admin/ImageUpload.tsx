"use client";

import { UploadSprite } from "@/components/ui/admin-ui-sprites";
import { useState, useRef, useEffect, useMemo } from "react";
import { useToast } from "@/hooks/useToast";
import { ToastContainer } from "@/components/ui/Toast";
import { useLocale } from "@/hooks/useLocale";
import { cn } from "@/lib/utils";
import { useTheme } from "@/hooks/useTheme";
import type {
  ImageUrlImportRequest,
  ImageUrlImportResponse,
} from "@/types/api";
import { getNodeDisplayName, useAdminApi } from "@/lib/admin-api-client";
import {
  convertUploadImage,
  getUploadImageFormat,
  UploadConvertError,
  type UploadConvertFormat,
} from "@/lib/convert-upload-image";

interface Group {
  id: string;
  name: string;
  description?: string;
  createdAt: string | Date;
  imageCount: number;
}

interface Image {
  id: string;
  cloudinaryId: string;
  publicId: string;
  url: string;
  secureUrl: string;
  filename: string;
  format: string;
  width: number;
  height: number;
  bytes: number;
  groupId?: string;
  uploadedAt: string;
  tags: string[];
}

type FileStatus = "pending" | "uploading" | "success" | "failed";

interface FileUploadState {
  id: string;
  file: File;
  status: FileStatus;
  progress?: number;
  error?: string;
  uploadedImage?: Image;
  retryCount: number;
  previewUrl?: string;
}

interface UploadQueueItem {
  fileState: FileUploadState;
  index: number;
}

interface ImageUploadProps {
  groups: Group[];
  onUploadSuccess?: (image?: Image) => void;
  requestTimeoutMs?: number;
}

interface StorageProvider {
  id: string;
  name: string;
  description: string;
  isAvailable: boolean;
  features: string[];
}

type UploadStrategy = "manual" | "round-robin" | "random" | "available-first";
export const UPLOAD_CONCURRENCY_CEILING = 5;
export const UPLOAD_CONCURRENCY_RATE_LIMIT_FLOOR = 2;
export const UPLOAD_CONCURRENCY_RAMP_UP_SUCCESSES = 5;
const DEFAULT_UPLOAD_REQUEST_TIMEOUT_MS = 60_000;
const QUEUE_PAGE_SIZE = 50;

const RETRY_CONFIG = {
  maxRetries: 3,
  maxRateLimitRetries: 6,
  baseDelay: 1000, // 1秒
  maxDelay: 10000, // 10秒
  rateLimitFallbackBaseDelay: 3000,
  rateLimitMaxDelay: 120_000,
  retryableStatusCodes: [429, 500, 502, 503, 504],
};

class UploadCancelledError extends Error {
  constructor() {
    super("Upload cancelled");
    this.name = "UploadCancelledError";
  }
}

export class AdaptiveUploadConcurrencyController {
  readonly ceiling: number;
  readonly rateLimitFloor: number;
  readonly rampUpThreshold: number;
  private currentLimit: number;
  private inFlight = 0;
  private consecutiveSuccesses = 0;
  private rateLimitEpoch = 0;
  private waiters: Array<{
    wake: () => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(
    ceiling: number = UPLOAD_CONCURRENCY_CEILING,
    rateLimitFloor: number = UPLOAD_CONCURRENCY_RATE_LIMIT_FLOOR,
    rampUpThreshold: number = UPLOAD_CONCURRENCY_RAMP_UP_SUCCESSES
  ) {
    this.ceiling = Math.max(1, Math.floor(ceiling));
    this.rateLimitFloor = Math.min(this.ceiling, Math.max(1, Math.floor(rateLimitFloor)));
    this.rampUpThreshold = Math.max(1, Math.floor(rampUpThreshold));
    this.currentLimit = this.ceiling;
  }

  getLimit(): number {
    return this.currentLimit;
  }

  getInFlight(): number {
    return this.inFlight;
  }

  acquire(signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) {
      return Promise.reject(new UploadCancelledError());
    }

    if (this.inFlight < this.currentLimit) {
      this.inFlight += 1;
      return Promise.resolve(this.rateLimitEpoch);
    }

    return new Promise<number>((resolve, reject) => {
      const waiter = {
        wake: () => {
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          this.inFlight += 1;
          resolve(this.rateLimitEpoch);
        },
        reject: (error: Error) => {
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          reject(error);
        },
      };

      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new UploadCancelledError());
      };

      this.waiters.push(waiter);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.drainWaiters();
  }

  onRateLimit(): void {
    this.rateLimitEpoch += 1;
    this.consecutiveSuccesses = 0;
    this.currentLimit = Math.min(this.ceiling, Math.min(this.currentLimit, this.rateLimitFloor));
  }

  onSuccess(acquiredEpoch?: number): void {
    if (acquiredEpoch !== undefined && acquiredEpoch !== this.rateLimitEpoch) {
      return;
    }

    if (this.currentLimit >= this.ceiling) {
      this.consecutiveSuccesses = 0;
      return;
    }

    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.rampUpThreshold) {
      this.consecutiveSuccesses = 0;
      this.currentLimit = Math.min(this.ceiling, this.currentLimit + 1);
      this.drainWaiters();
    }
  }

  private drainWaiters(): void {
    while (this.inFlight < this.currentLimit && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) {
        next.wake();
      }
    }
  }
}

class UploadHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.name = "UploadHttpError";
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

let fallbackFileIdCounter = 0;
function createFileStateId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  fallbackFileIdCounter += 1;
  return `upload-${Date.now()}-${fallbackFileIdCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

function parseRetryAfterMs(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(Math.round(seconds * 1000), 1000), RETRY_CONFIG.rateLimitMaxDelay);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - Date.now();
    return Math.min(Math.max(diff, 1000), RETRY_CONFIG.rateLimitMaxDelay);
  }

  return null;
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(new UploadCancelledError()) : Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(new UploadCancelledError());
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadCancelledError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export default function ImageUpload({
  groups = [],
  onUploadSuccess,
  requestTimeoutMs = DEFAULT_UPLOAD_REQUEST_TIMEOUT_MS,
}: ImageUploadProps) {
  const { t } = useLocale();
  const tRef = useRef(t);
  tRef.current = t;
  const isLight = useTheme();
  const { adminFetch, selectedNodeId, fetchNode, nodes, nodeStatuses } = useAdminApi();

  // 确保 groups 是数组
  const safeGroups = Array.isArray(groups) ? groups : [];
  const [uploading, setUploading] = useState(false);
  const [currentBatchTotal, setCurrentBatchTotal] = useState(0);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [fileStates, setFileStates] = useState<FileUploadState[]>([]);
  const [queuePage, setQueuePage] = useState(1);
  const [groupId, setGroupId] = useState("");
  const [tags, setTags] = useState("");
  const [convertFormat, setConvertFormat] = useState<UploadConvertFormat>("original");
  const [dragActive, setDragActive] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState("cloudinary"); // 新增：图床选择
  const [providers, setProviders] = useState<StorageProvider[]>([]); // 新增：图床提供商列表
  const [loadingProviders, setLoadingProviders] = useState(true); // 新增：加载状态
  const [uploadStrategy, setUploadStrategy] = useState<UploadStrategy>("manual");
  const [manualTargetNodeId, setManualTargetNodeId] = useState(selectedNodeId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importMode, setImportMode] = useState<"txt" | "json">("txt");
  const [importContent, setImportContent] = useState("");
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [lastImportResult, setLastImportResult] =
    useState<ImageUrlImportResponse | null>(null);
  const customFileInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const fileStatesRef = useRef<FileUploadState[]>(fileStates);
  fileStatesRef.current = fileStates;
  const batchAbortControllerRef = useRef<AbortController | null>(null);
  const rateLimitResumeAtRef = useRef<number>(0);

  const { pendingFilesCount, failedFilesCount, hasSuccessFiles, hasUploadingFile } = useMemo(() => {
    let pending = 0;
    let failed = 0;
    let successCount = 0;
    let uploadingCount = 0;
    for (const fs of fileStates) {
      if (fs.status === "pending") pending += 1;
      else if (fs.status === "failed") failed += 1;
      else if (fs.status === "success") successCount += 1;
      else if (fs.status === "uploading") uploadingCount += 1;
    }
    return {
      pendingFilesCount: pending,
      failedFilesCount: failed,
      hasSuccessFiles: successCount > 0,
      hasUploadingFile: uploadingCount > 0,
    };
  }, [fileStates]);

  const isUploading = uploading || hasUploadingFile;
  const totalQueuePages = Math.max(1, Math.ceil(fileStates.length / QUEUE_PAGE_SIZE));
  const safeQueuePage = Math.min(queuePage, totalQueuePages);
  const visibleFileStates = useMemo(() => {
    if (fileStates.length <= QUEUE_PAGE_SIZE) return fileStates;
    const start = (safeQueuePage - 1) * QUEUE_PAGE_SIZE;
    return fileStates.slice(start, start + QUEUE_PAGE_SIZE);
  }, [fileStates, safeQueuePage]);

  useEffect(() => {
    if (queuePage > totalQueuePages) {
      setQueuePage(totalQueuePages);
    }
  }, [queuePage, totalQueuePages]);

  const createFileState = (file: File): FileUploadState => {
    const previewUrl = typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(file)
      : undefined;

    if (previewUrl) {
      previewUrlsRef.current.add(previewUrl);
    }

    return {
      id: createFileStateId(),
      file,
      status: "pending",
      retryCount: 0,
      previewUrl,
    };
  };

  const releasePreview = (previewUrl?: string) => {
    if (!previewUrl || !previewUrlsRef.current.delete(previewUrl)) return;
    URL.revokeObjectURL(previewUrl);
  };

  const getQueueProgress = (fileState: FileUploadState) => {
    if (fileState.status === "success") return 100;
    if (fileState.status === "uploading") return Math.max(8, uploadProgress);
    return 0;
  };

  const getQueueStatusLabel = (fileState: FileUploadState) => {
    if (fileState.status === "success") return t.adminUi.uploadSucceeded;
    if (fileState.status === "failed") return t.adminUi.uploadFailed;
    if (fileState.status === "uploading") return t.adminUi.uploadingStatus;
    return t.adminUi.uploadPending;
  };

  const getFileTypeLabel = (file: File) => {
    const extension = file.name.split(".").pop();
    return extension ? extension.toUpperCase() : file.type.replace("image/", "").toUpperCase();
  };

  useEffect(() => () => {
    batchAbortControllerRef.current?.abort();
    previewUrlsRef.current.forEach((previewUrl) => URL.revokeObjectURL(previewUrl));
    previewUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    setManualTargetNodeId((current) => (
      nodes.some((node) => node.id === current) ? current : selectedNodeId
    ));
  }, [nodes, selectedNodeId]);

  // Toast通知
  const { toasts, success, error: showError, removeToast } = useToast();

  useEffect(() => {
    const loadSwarmConfig = async () => {
      try {
        const response = await adminFetch("/api/admin/swarm/config");
        if (!response.ok) return;
        const data = await response.json();
        const strategy = data.data?.config?.uploadStrategy;
        if (strategy === "manual" || strategy === "round-robin" || strategy === "random" || strategy === "available-first") {
          setUploadStrategy(strategy);
        }
      } catch (error) {
        console.error("加载蜂群上传策略失败", error);
      }
    };

    loadSwarmConfig();
  }, [adminFetch]);

  // 获取图床提供商列表
  useEffect(() => {
    const fetchProviders = async () => {
      try {
        const response = await adminFetch("/api/admin/storage/providers");
        if (response.ok) {
          const data = await response.json();
          setProviders(data.data.providers);
          // 设置默认选择第一个可用的提供商
          const availableProvider = data.data.providers.find(
            (p: StorageProvider) => p.isAvailable
          );
          if (availableProvider) {
            setSelectedProvider(availableProvider.id);
          }
        }
      } catch (error) {
        console.error("获取图床提供商列表失败", error);
        showError(
          tRef.current.adminImages.getProvidersFailed,
          tRef.current.adminImages.getProvidersFailedMessage
        );
      } finally {
        setLoadingProviders(false);
      }
    };

    fetchProviders();
  }, [adminFetch, selectedNodeId, showError]);

  // 确保选中的图床服务是可用的
  useEffect(() => {
    if (providers.length > 0) {
      const currentProvider = providers.find(
        (p) => p.id === selectedProvider
      );
      // 如果当前选中的图床不可用，切换到第一个可用的图床
      if (currentProvider && !currentProvider.isAvailable) {
        const availableProvider = providers.find(
          (p) => p.isAvailable
        );
        if (availableProvider) {
          setSelectedProvider(availableProvider.id);
        }
      }
    }
  }, [providers, selectedProvider]);

  // 防止上传过程中意外离开页面（刷新、关闭、后退、站内链接、鼠标侧键）
  // 仅在 isUploading 布尔边沿绑定/解绑，避免每次进度更新反复拆装全局监听器
  useEffect(() => {
    if (!isUploading) {
      wasUploadingRef.current = false;
      return;
    }

    if (!wasUploadingRef.current) {
      window.history.pushState(null, "", window.location.pathname);
      wasUploadingRef.current = true;
    }

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const warning = tRef.current.adminUi.uploadInProgressLeaveWarning;
      e.preventDefault();
      e.returnValue = warning;
      return warning;
    };

    const handlePopState = () => {
      const confirmLeave = window.confirm(
        tRef.current.adminUi.uploadInProgressLeaveWarning
      );
      if (!confirmLeave) {
        window.history.pushState(null, "", window.location.pathname);
      }
    };

    const handleSideButtonMouseDown = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        const confirmLeave = window.confirm(
          tRef.current.adminUi.uploadInProgressLeaveWarning
        );
        if (!confirmLeave) {
          e.preventDefault();
          e.stopPropagation();
          window.history.pushState(null, "", window.location.pathname);
        }
      }
    };

    const handleLinkClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const link = target?.closest?.("a");
      if (link && link.href) {
        const currentOrigin = window.location.origin;
        const linkUrl = new URL(link.href, currentOrigin);
        if (linkUrl.pathname !== window.location.pathname) {
          const confirmLeave = window.confirm(
            tRef.current.adminUi.uploadInProgressLeaveWarning
          );
          if (!confirmLeave) {
            e.preventDefault();
            e.stopPropagation();
          }
        }
      }
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("popstate", handlePopState);
    document.addEventListener("mousedown", handleSideButtonMouseDown, true);
    document.addEventListener("click", handleLinkClick, true);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("popstate", handlePopState);
      document.removeEventListener("mousedown", handleSideButtonMouseDown, true);
      document.removeEventListener("click", handleLinkClick, true);
    };
  }, [isUploading]);

  // 在页面显示上传状态提示
  useEffect(() => {
    if (uploading) {
      // 在控制台显示提示，帮助开发调试
      console.log("⚠️ 图片上传中，请勿关闭或刷新页面");
    }
  }, [uploading]);

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);

    const files = Array.from(e.dataTransfer.files).filter((file) =>
      file.type.startsWith("image/")
    );

    const newFileStates = files.map(createFileState);

    setFileStates((prev) => [...prev, ...newFileStates]);
  };

  const handleCustomFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setImportFileName(file.name);

    const reader = new FileReader();
    reader.onload = (event) => {
      const text = String(event.target?.result ?? "");
      setImportContent(text);
    };
    reader.onerror = () => {
      showError(
        t.adminImages.urlImportFailedTitle,
        t.adminImages.urlImportReadErrorMessage,
        4000
      );
    };
    reader.readAsText(file);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      const files = Array.from(e.target.files).filter((file) =>
        file.type.startsWith("image/")
      );

      const newFileStates = files.map(createFileState);

      setFileStates((prev) => [...prev, ...newFileStates]);
    }
  };

  // 记录上一轮是否处于上传中，用于上传开始的边沿检测（避免重复 pushState）
  const wasUploadingRef = useRef(false);

  const removeFile = (fileId: string) => {
    // 上传批次进行中禁止移除
    if (isUploading) return;

    const target = fileStatesRef.current.find((fs) => fs.id === fileId);
    releasePreview(target?.previewUrl);
    setFileStates((prev) => prev.filter((fs) => fs.id !== fileId));
  };

  const formatFileSize = (bytes: number) => {
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const sizes = ["Bytes", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
  };

  // 计算重试延迟（指数退避）
  const calculateRetryDelay = (attempt: number, isRateLimit = false) => {
    const base = isRateLimit ? RETRY_CONFIG.rateLimitFallbackBaseDelay : RETRY_CONFIG.baseDelay;
    const cap = isRateLimit ? 30_000 : RETRY_CONFIG.maxDelay;
    const exponentialDelay = base * Math.pow(2, attempt);
    const jitter = Math.random() * 1000;
    return Math.min(exponentialDelay + jitter, cap);
  };

  // 按稳定 id 更新文件状态
  const updateFileState = (
    fileId: string,
    updates: Partial<FileUploadState>
  ) => {
    setFileStates((prev) =>
      prev.map((fs) => (fs.id === fileId ? { ...fs, ...updates } : fs))
    );
  };

  const cancelUpload = () => {
    batchAbortControllerRef.current?.abort();
  };

  const getUploadCandidateNodes = () => {
    const availableNodes = nodes.filter((node) => {
      const status = nodeStatuses[node.id]?.status;
      return status === "online" || status === "degraded";
    });
    return availableNodes.length > 0 ? availableNodes : nodes;
  };

  const resolveTargetNodeId = (fileIndex: number): string => {
    const candidates = getUploadCandidateNodes();
    if (uploadStrategy === "manual") {
      return manualTargetNodeId || selectedNodeId;
    }
    if (candidates.length === 0) {
      return selectedNodeId;
    }
    if (uploadStrategy === "round-robin") {
      return candidates[fileIndex % candidates.length].id;
    }
    if (uploadStrategy === "random") {
      return candidates[Math.floor(Math.random() * candidates.length)].id;
    }
    return candidates[0].id;
  };

  // 自适应并发上传的函数（默认上限 5，触发 429 降为 2，连续 5 次成功回升 +1）
  const uploadWithConcurrencyLimit = async (
    uploadItems: UploadQueueItem[],
    maxConcurrency: number = UPLOAD_CONCURRENCY_CEILING,
    batchSignal?: AbortSignal
  ): Promise<{ uploaded: Image[]; cancelled: boolean }> => {
    if (uploadItems.length === 0) return { uploaded: [], cancelled: false };

    const concurrencyController = new AdaptiveUploadConcurrencyController(
      maxConcurrency,
      UPLOAD_CONCURRENCY_RATE_LIMIT_FLOOR,
      UPLOAD_CONCURRENCY_RAMP_UP_SUCCESSES
    );
    const successfulResults: Image[] = [];
    const errors: string[] = [];
    let completedCount = 0;

    const getConvertErrorMessage = (error: unknown) => {
      if (error instanceof UploadConvertError) {
        if (error.code === "decode") return tRef.current.adminUi.convertFormatDecodeFailed;
        if (error.code === "canvas") return tRef.current.adminUi.convertFormatCanvasFailed;
        if (error.code === "export") {
          return tRef.current.adminUi.convertFormatExportFailed.replace(
            "{format}",
            error.format === "jpeg" ? "JPEG" : (error.format ?? "").toUpperCase()
          );
        }
      }
      return error instanceof Error ? error.message : tRef.current.adminUi.convertFormatFailed;
    };

    const waitForSharedCooldown = async () => {
      while (true) {
        if (batchSignal?.aborted) {
          throw new UploadCancelledError();
        }
        const remaining = rateLimitResumeAtRef.current - Date.now();
        if (remaining <= 0) return;
        await waitWithSignal(remaining, batchSignal);
      }
    };

    const fetchWithRequestTimeout = async (
      targetNodeId: string,
      formData: FormData
    ): Promise<Response> => {
      if (batchSignal?.aborted) {
        throw new UploadCancelledError();
      }

      const requestController = new AbortController();
      let timedOut = false;

      const onBatchAbort = () => {
        requestController.abort();
      };
      batchSignal?.addEventListener("abort", onBatchAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        requestController.abort();
      }, requestTimeoutMs);

      try {
        return await fetchNode(targetNodeId, "/api/admin/images", {
          method: "POST",
          body: formData,
          signal: requestController.signal,
        });
      } catch (error) {
        if (batchSignal?.aborted) {
          throw new UploadCancelledError();
        }
        if (timedOut) {
          throw new Error(`Request timeout (${Math.round(requestTimeoutMs / 1000)}s)`);
        }
        throw error;
      } finally {
        clearTimeout(timeoutTimer);
        batchSignal?.removeEventListener("abort", onBatchAbort);
      }
    };

    const uploadSingleFile = async (
      fileState: FileUploadState,
      fileIndex: number
    ): Promise<Image> => {
      let currentFile = fileState.file;
      const fileId = fileState.id;

      try {
        currentFile = await convertUploadImage(currentFile, convertFormat, batchSignal);
        if (currentFile !== fileState.file) {
          updateFileState(fileId, { file: currentFile });
        }
      } catch (error) {
        if (batchSignal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new UploadCancelledError();
        }
        const errorMessage = tRef.current.adminImages.uploadFileFailed
          .replace("{name}", fileState.file.name)
          .replace("{message}", getConvertErrorMessage(error));
        updateFileState(fileId, {
          status: "failed",
          error: errorMessage,
        });
        throw new Error(errorMessage);
      }

      let attempt = 0;
      let rateLimitRetries = 0;

      while (true) {
        let acquiredEpoch: number;
        while (true) {
          await waitForSharedCooldown();
          acquiredEpoch = await concurrencyController.acquire(batchSignal);
          if (rateLimitResumeAtRef.current > Date.now()) {
            concurrencyController.release();
            continue;
          }
          break;
        }

        let slotReleased = false;
        const releaseSlot = () => {
          if (!slotReleased) {
            slotReleased = true;
            concurrencyController.release();
          }
        };

        try {
          const formData = new FormData();
          formData.append("file", currentFile);
          formData.append("provider", selectedProvider);
          if (groupId) formData.append("groupId", groupId);
          if (tags) formData.append("tags", tags);
          const targetNodeId = resolveTargetNodeId(fileIndex);

          let response: Response;
          try {
            response = await fetchWithRequestTimeout(targetNodeId, formData);
          } catch (error) {
            releaseSlot();
            if (error instanceof UploadCancelledError || batchSignal?.aborted) {
              throw new UploadCancelledError();
            }
            if (attempt < RETRY_CONFIG.maxRetries) {
              const retryDelay = calculateRetryDelay(attempt, false);
              console.warn(
                `上传 ${currentFile.name} 网络/超时错误，${retryDelay}ms后重试（第${attempt + 1}次重试）：`,
                error
              );
              attempt += 1;
              await waitWithSignal(retryDelay, batchSignal);
              continue;
            }

            const errorMessage = tRef.current.adminImages.uploadFileFailed
              .replace("{name}", currentFile.name)
              .replace(
                "{message}",
                error instanceof Error ? error.message : tRef.current.adminLogin.networkError
              );
            updateFileState(fileId, {
              status: "failed",
              error: errorMessage,
            });
            throw new Error(errorMessage);
          }

          if (response.ok) {
            concurrencyController.onSuccess(acquiredEpoch);
            releaseSlot();
            const data = await response.json();
            updateFileState(fileId, {
              status: "success",
              error: undefined,
              uploadedImage: data.data.image,
            });
            return data.data.image as Image;
          }

          // HTTP 错误与网络错误完全分离：非可重试 4xx 绝不误走网络重试或二次包装
          const status = response.status;
          const isRateLimit = status === 429;
          const isRetryableHttp = RETRY_CONFIG.retryableStatusCodes.includes(status);

          if (isRateLimit) {
            concurrencyController.onRateLimit();
          }

          if (isRateLimit && rateLimitRetries < RETRY_CONFIG.maxRateLimitRetries) {
            const retryAfterMs =
              parseRetryAfterMs(response.headers?.get?.("Retry-After")) ??
              calculateRetryDelay(rateLimitRetries, true);
            rateLimitResumeAtRef.current = Math.max(
              rateLimitResumeAtRef.current,
              Date.now() + retryAfterMs
            );
            releaseSlot();
            console.warn(
              `上传 ${currentFile.name} 触发限流 (429)，并发降至 ${concurrencyController.getLimit()}，所有并发任务暂停 ${retryAfterMs}ms 后重试（第${rateLimitRetries + 1}次）`
            );
            rateLimitRetries += 1;
            await waitForSharedCooldown();
            continue;
          }

          releaseSlot();

          if (!isRateLimit && isRetryableHttp && attempt < RETRY_CONFIG.maxRetries) {
            const retryDelay = calculateRetryDelay(attempt, false);
            console.warn(
              `上传 ${currentFile.name} 失败 (状态码: ${status})，${retryDelay}ms后重试（第${attempt + 1}次重试）`
            );
            attempt += 1;
            await waitWithSignal(retryDelay, batchSignal);
            continue;
          }

          let errorMessage = tRef.current.adminImages.uploadFileFailedWithStatus
            .replace("{name}", currentFile.name)
            .replace("{status}", String(status));
          try {
            const errorData = await response.json();
            if (errorData?.error?.message) {
              errorMessage = tRef.current.adminImages.uploadFileFailed
                .replace("{name}", currentFile.name)
                .replace("{message}", errorData.error.message);
            }
          } catch {
            // 忽略非 JSON 错误响应
          }

          updateFileState(fileId, {
            status: "failed",
            error: errorMessage,
          });

          throw new UploadHttpError(errorMessage, status, false);
        } finally {
          releaseSlot();
        }
      }
    };

    const workerCount = Math.min(maxConcurrency, uploadItems.length);
    let currentIndex = 0;

    const processFile = async (): Promise<void> => {
      while (currentIndex < uploadItems.length) {
        if (batchSignal?.aborted) {
          return;
        }
        const uploadItem = uploadItems[currentIndex++];
        const { fileState, index: realIndex } = uploadItem;

        updateFileState(fileState.id, { status: "uploading", error: undefined });

        try {
          const result = await uploadSingleFile(fileState, realIndex);
          successfulResults.push(result);
        } catch (error) {
          if (error instanceof UploadCancelledError || batchSignal?.aborted) {
            // 被用户取消：恢复为 pending，保留队列方便后续继续上传
            updateFileState(fileState.id, { status: "pending" });
            return;
          }
          console.error(`文件 ${fileState.file.name} 上传失败:`, error);
          errors.push(error instanceof Error ? error.message : tRef.current.adminUi.uploadFailed);
        } finally {
          completedCount++;
          setUploadProgress((completedCount / uploadItems.length) * 100);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => processFile()));

    if (batchSignal?.aborted) {
      return { uploaded: successfulResults, cancelled: true };
    }

    if (errors.length > 0 && successfulResults.length > 0) {
      console.warn("部分文件上传失败:", errors);
    } else if (errors.length > 0) {
      throw new Error(
        tRef.current.adminImages.allFilesUploadFailed.replace("{errors}", errors.join(", "))
      );
    }

    return { uploaded: successfulResults, cancelled: false };
  };

  // 重试单个文件
  const retryFile = async (fileId: string) => {
    if (isUploading) return;
    const index = fileStatesRef.current.findIndex((fs) => fs.id === fileId);
    if (index === -1) return;
    const fileState = fileStatesRef.current[index];
    if (fileState.status !== "failed") return;

    const controller = new AbortController();
    batchAbortControllerRef.current = controller;
    setCurrentBatchTotal(1);
    setUploading(true);
    setUploadProgress(0);

    updateFileState(fileId, {
      status: "uploading",
      error: undefined,
      retryCount: fileState.retryCount + 1,
    });

    try {
      const { uploaded, cancelled } = await uploadWithConcurrencyLimit(
        [{ fileState: { ...fileState, retryCount: fileState.retryCount + 1 }, index }],
        1,
        controller.signal
      );
      if (uploaded.length > 0) {
        onUploadSuccess?.(uploaded[uploaded.length - 1]);
      }
      if (!cancelled && uploaded.length > 0) {
        success(
          t.adminImages.retrySuccess,
          t.adminImages.retrySuccessMessage.replace("{name}", fileState.file.name),
          3000
        );
      }
    } catch (error) {
      showError(
        t.adminUi.retryFailed,
        error instanceof Error ? error.message : t.adminUi.unknownError,
        4000
      );
    } finally {
      if (batchAbortControllerRef.current === controller) {
        batchAbortControllerRef.current = null;
      }
      setUploading(false);
      setUploadProgress(0);
      setCurrentBatchTotal(0);
    }
  };

  // 重试所有失败的文件
  const retryAllFailed = async () => {
    if (isUploading) return;
    const failedItems = fileStatesRef.current
      .map((fs, idx) => ({ fileState: fs, index: idx }))
      .filter(({ fileState }) => fileState.status === "failed");
    if (failedItems.length === 0) return;

    const controller = new AbortController();
    batchAbortControllerRef.current = controller;
    setCurrentBatchTotal(failedItems.length);
    setUploading(true);
    setUploadProgress(0);

    let uploadedImages: Image[] = [];

    try {
      const failedIds = new Set(failedItems.map(({ fileState }) => fileState.id));
      setFileStates((prev) =>
        prev.map((fs) =>
          failedIds.has(fs.id)
            ? { ...fs, status: "pending", error: undefined, retryCount: fs.retryCount + 1 }
            : fs
        )
      );

      const { uploaded, cancelled } = await uploadWithConcurrencyLimit(
        failedItems.map(({ fileState, index }) => ({
          fileState: { ...fileState, retryCount: fileState.retryCount + 1 },
          index,
        })),
        UPLOAD_CONCURRENCY_CEILING,
        controller.signal
      );
      uploadedImages = uploaded;
      if (uploadedImages.length > 0) {
        onUploadSuccess?.(uploadedImages[uploadedImages.length - 1]);
      }

      if (cancelled) {
        return;
      }

      const retrySuccessCount = uploadedImages.length;
      const retryFailCount = failedItems.length - retrySuccessCount;

      if (retryFailCount > 0) {
        showError(
          t.adminUi.partialRetryFailed,
          t.adminUi.retrySummary
            .replace("{success}", String(retrySuccessCount))
            .replace("{failed}", String(retryFailCount)),
          6000
        );
      } else {
        success(
          t.adminImages.retryAllSuccess,
          t.adminImages.retryAllSuccessMessage.replace("{count}", String(retrySuccessCount)),
          4000
        );
      }
    } catch (error) {
      console.error("重试失败:", error);
      const retrySuccessCount = uploadedImages.length;
      const retryFailCount = Math.max(failedItems.length - retrySuccessCount, 0);

      showError(
        t.adminUi.retryFailed,
        retrySuccessCount > 0
          ? t.adminUi.retrySummary
            .replace("{success}", String(retrySuccessCount))
            .replace("{failed}", String(retryFailCount))
          : error instanceof Error ? error.message : t.adminUi.unknownError,
        6000
      );
    } finally {
      if (batchAbortControllerRef.current === controller) {
        batchAbortControllerRef.current = null;
      }
      setUploading(false);
      setUploadProgress(0);
      setCurrentBatchTotal(0);
    }
  };

  // 清除所有成功的文件
  const clearSuccessful = () => {
    fileStates
      .filter((fileState) => fileState.status === "success")
      .forEach((fileState) => releasePreview(fileState.previewUrl));
    setFileStates((prev) => prev.filter((fs) => fs.status !== "success"));
  };

  // 清除所有文件
  const clearAll = () => {
    fileStates.forEach((fileState) => releasePreview(fileState.previewUrl));
    setFileStates([]);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleCustomImport = async () => {
    if (selectedProvider !== "custom") return;

    const trimmedContent = importContent.trim();
    if (!trimmedContent) {
      showError(
        t.adminImages.urlImportEmptyErrorTitle,
        t.adminImages.urlImportEmptyErrorMessage,
        4000
      );
      return;
    }

    setUploading(true);
    setUploadProgress(0);
    setLastImportResult(null);

    try {
      const payload: ImageUrlImportRequest = {
        provider: "custom",
        groupId: groupId || undefined,
        mode: importMode,
        content: trimmedContent,
      };

      const response = await adminFetch("/api/admin/images/import-urls", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        let message = t.adminImages.urlImportFailedDefault;
        try {
          const errorData = await response.json();
          if (errorData?.error?.message) {
            message = errorData.error.message;
          }
        } catch {
          // ignore
        }
        showError(t.adminImages.urlImportFailedTitle, message, 6000);
        return;
      }

      const json = await response.json();
      const result: ImageUrlImportResponse = json.data;

      setLastImportResult(result);
      setUploadProgress(100);

      const statsMessage = t.adminImages.urlImportStats
        .replace("{total}", String(result.total))
        .replace("{success}", String(result.success))
        .replace("{failed}", String(result.failed));

      if (result.failed > 0 && result.success > 0) {
        showError(t.adminImages.urlImportPartialTitle, statsMessage, 6000);
      } else if (result.failed > 0) {
        showError(t.adminImages.urlImportFailedTitle, statsMessage, 6000);
      } else {
        success(t.adminImages.urlImportSuccessTitle, statsMessage, 4000);
      }

      setImportContent("");
      setImportFileName(null);

      // 通知父组件刷新列表（自定义导入没有具体的 Image 对象，这里只发信号）
      onUploadSuccess?.();
    } catch (e) {
      console.error("批量URL导入失败:", e);
      showError(
        t.adminImages.urlImportFailedTitle,
        t.adminImages.urlImportUnknownError,
        6000
      );
    } finally {
      setUploading(false);
      setUploadProgress(0);
    }
  };

  const handleUpload = async () => {
    if (isUploading) return;
    const pendingIndices = fileStatesRef.current
      .map((fs, idx) => ({ fs, idx }))
      .filter(({ fs }) => fs.status === "pending");
    if (pendingIndices.length === 0) return;

    const controller = new AbortController();
    batchAbortControllerRef.current = controller;
    setCurrentBatchTotal(pendingIndices.length);
    setUploading(true);
    setUploadProgress(0);

    let uploadedImages: Image[] = [];

    try {
      const { uploaded, cancelled } = await uploadWithConcurrencyLimit(
        pendingIndices.map(({ fs, idx }) => ({ fileState: fs, index: idx })),
        UPLOAD_CONCURRENCY_CEILING,
        controller.signal
      );
      uploadedImages = uploaded;

      // 批次结束后仅通知一次父组件刷新，避免 N 次并发 /api/admin/summary 请求
      if (uploadedImages.length > 0) {
        onUploadSuccess?.(uploadedImages[uploadedImages.length - 1]);
      }

      if (cancelled) {
        return;
      }

      // 只清除成功的文件和标签
      setTags("");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }

      const successCount = uploadedImages.length;
      const failedCount = pendingIndices.length - successCount;

      if (failedCount > 0) {
        showError(
          t.adminImages.uploadPartialFailed,
          t.adminImages.uploadPartialFailedMessage.replace('{success}', String(successCount)).replace('{failed}', String(failedCount)),
          6000
        );
      } else {
        success(t.adminImages.uploadComplete, t.adminImages.uploadCompleteMessage.replace('{count}', String(successCount)), 4000);
      }
    } catch (error) {
      console.error("上传失败:", error);
      const successCount = uploadedImages.length;
      const failedCount = Math.max(pendingIndices.length - successCount, 0);

      if (successCount > 0) {
        showError(
          t.adminImages.uploadPartialFailed,
          t.adminImages.uploadPartialFailedMessage.replace('{success}', String(successCount)).replace('{failed}', String(failedCount)),
          6000
        );
      } else {
        showError(
          t.adminImages.uploadPartialFailed,
          error instanceof Error ? error.message : t.adminUi.unknownError,
          6000
        );
      }
    } finally {
      if (batchAbortControllerRef.current === controller) {
        batchAbortControllerRef.current = null;
      }
      setUploading(false);
      setUploadProgress(0);
      setCurrentBatchTotal(0);
    }
  };

  // --- V3 Layout (Flat Design) ---
  return (
      <div className="admin-upload-root">
        <div className="admin-upload-workspace">
        {/* Drag & Drop Zone */}
        <div
          className={cn(
            "admin-upload-dropzone border-2 border-dashed p-4 text-center transition-colors rounded-lg",
            selectedProvider === "custom" ? "is-url-import" : "is-file-upload",
            dragActive
              ? isLight
                ? "border-blue-500 bg-blue-50"
                : "border-blue-600 bg-blue-900/20"
              : isLight
              ? "border-gray-300 hover:border-gray-400"
              : "border-gray-600 hover:border-gray-500"
          )}
          onDragEnter={selectedProvider === "custom" ? undefined : handleDrag}
          onDragLeave={selectedProvider === "custom" ? undefined : handleDrag}
          onDragOver={selectedProvider === "custom" ? undefined : handleDrag}
          onDrop={selectedProvider === "custom" ? undefined : handleDrop}
        >
          <div className="space-y-3">
            {selectedProvider === "custom" ? (
              <>
                <div className={cn(
                  "mx-auto w-12 h-12 flex items-center justify-center rounded-lg",
                  isLight ? "bg-gray-100" : "bg-gray-800"
                )}>
                  <UploadSprite kind="image" className="uploadArtwork uploadArtworkImage" />
                </div>
                <div>
                  <p className={cn(
                    "text-sm font-medium rounded-lg",
                    isLight ? "text-gray-900" : "text-gray-100"
                  )}>
                    {t.adminImages.urlImportTitle}
                  </p>
                  <p className={cn(
                    "text-xs mt-1 rounded-lg",
                    isLight ? "text-gray-500" : "text-gray-400"
                  )}>
                    {t.adminImages.urlImportSubtitle}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 text-xs mt-2 rounded-lg">
                  <div className={cn(
                    "inline-flex items-center gap-1 px-2 py-1 border rounded-lg",
                    isLight
                      ? "bg-gray-100 border-gray-200"
                      : "bg-gray-800 border-gray-700"
                  )}>
                    <span className={cn(
                      "font-medium rounded-lg",
                      isLight ? "text-gray-900" : "text-gray-100"
                    )}>
                      {t.adminImages.urlImportModeLabel}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setImportMode("txt");
                        setLastImportResult(null);
                      }}
                      className={cn(
                        "px-2 py-0.5 text-xs rounded-lg",
                        importMode === "txt"
                          ? "bg-blue-500 text-white"
                          : isLight
                          ? "bg-transparent text-gray-500"
                          : "bg-transparent text-gray-400"
                      )}
                    >
                      {t.adminImages.urlImportModeTxt}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setImportMode("json");
                        setLastImportResult(null);
                      }}
                      className={cn(
                        "px-2 py-0.5 text-xs rounded-lg",
                        importMode === "json"
                          ? "bg-blue-500 text-white"
                          : isLight
                          ? "bg-transparent text-gray-500"
                          : "bg-transparent text-gray-400"
                      )}
                    >
                      {t.adminImages.urlImportModeJson}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => customFileInputRef.current?.click()}
                    className={cn(
                      "inline-flex items-center gap-1 px-2 py-1 border border-dashed text-xs transition-colors rounded-lg",
                      isLight
                        ? "border-gray-300 text-gray-600 hover:border-gray-400"
                        : "border-gray-600 text-gray-300 hover:border-gray-500"
                    )}
                  >
                    <UploadSprite kind="cloud" className="uploadArtwork" />
                    {t.adminImages.urlImportSelectFile}
                  </button>
                  {importFileName && (
                    <span className={cn(
                      "text-xs rounded-lg",
                      isLight ? "text-gray-500" : "text-gray-400"
                    )}>
                      {importFileName}
                    </span>
                  )}
                </div>
                <textarea
                  value={importContent}
                  onChange={(e) => setImportContent(e.target.value)}
                  placeholder={
                    importMode === "txt"
                      ? t.adminImages.urlImportTxtPlaceholder
                      : t.adminImages.urlImportJsonPlaceholder
                  }
                  className={cn(
                    "mt-3 w-full min-h-[100px] text-sm border px-2 py-1.5 resize-y focus:outline-none focus:border-blue-500 rounded-lg",
                    isLight
                      ? "bg-white border-gray-300"
                      : "bg-gray-800 border-gray-600"
                  )}
                />
                <div className={cn(
                  "mt-2 px-2 py-1.5 border border-dashed rounded-lg",
                  isLight
                    ? "bg-gray-50 border-gray-300"
                    : "bg-gray-900/60 border-gray-700"
                )}>
                  <p className={cn(
                    "text-[11px] mb-1 rounded-lg",
                    isLight ? "text-gray-500" : "text-gray-400"
                  )}>
                    {importMode === "txt"
                      ? t.adminImages.urlImportTxtExampleTitle
                      : t.adminImages.urlImportJsonExampleTitle}
                  </p>
                  <pre className={cn(
                    "text-[11px] whitespace-pre-wrap break-all font-mono rounded-lg",
                    isLight ? "text-gray-600" : "text-gray-300"
                  )}>
                    {importMode === "txt"
                      ? t.adminImages.urlImportTxtExampleContent
                      : t.adminImages.urlImportJsonExampleContent}
                  </pre>
                </div>
                {lastImportResult && (
                  <p className={cn(
                    "mt-1 text-xs rounded-lg",
                    isLight ? "text-gray-500" : "text-gray-400"
                  )}>
                    {t.adminImages.urlImportLastResult
                      .replace("{total}", String(lastImportResult.total))
                      .replace("{success}", String(lastImportResult.success))
                      .replace("{failed}", String(lastImportResult.failed))}
                  </p>
                )}
                <div className="mt-3 flex justify-center rounded-lg">
                  <button
                    type="button"
                    onClick={handleCustomImport}
                    disabled={uploading}
                    className={cn(
                      "px-4 py-2 border transition-colors rounded-lg",
                      uploading
                        ? isLight
                          ? "bg-gray-400 text-white border-gray-500 cursor-not-allowed"
                          : "bg-gray-600 text-white border-gray-500 cursor-not-allowed"
                        : isLight
                        ? "bg-blue-500 text-white border-blue-600 hover:bg-blue-600"
                        : "bg-blue-600 text-white border-blue-500 hover:bg-blue-700"
                    )}
                  >
                    {uploading
                      ? t.adminImages.urlImporting
                      : t.adminImages.urlImportButton}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className={cn(
                  "mx-auto w-12 h-12 flex items-center justify-center rounded-lg",
                  isLight ? "bg-gray-100" : "bg-gray-800"
                )}>
                  <UploadSprite kind="hero" className="uploadArtwork uploadArtworkHero" />
                </div>
                <div>
                  <p className={cn(
                    "text-sm font-medium mb-1 rounded-lg",
                    isLight ? "text-gray-900" : "text-gray-100"
                  )}>
                    {t.adminUi.dropImagesHere}
                  </p>
                  <p className={cn(
                    "text-xs rounded-lg",
                    isLight ? "text-gray-500" : "text-gray-400"
                  )}>
                    {t.adminUi.dragOrChoose}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={cn(
                    "px-4 py-2 border transition-colors rounded-lg",
                    isLight
                      ? "bg-blue-500 text-white border-blue-600 hover:bg-blue-600"
                      : "bg-blue-600 text-white border-blue-500 hover:bg-blue-700"
                  )}
                >
                  <span>{t.adminUi.chooseFiles}</span>
                  <UploadSprite kind="heart" className="uploadArtwork" />
                </button>
                <div className="admin-upload-format-chips" aria-label={t.adminUi.supportedFormats}>
                  <span>PNG ❀</span>
                  <span>JPG ❀</span>
                  <span>WebP ❀</span>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="admin-upload-settings">
        <h2 className="admin-upload-settings-title">
          <span aria-hidden>❀</span>
          {t.adminUi.uploadSettings}
          <span aria-hidden>❀</span>
        </h2>

        {/* Swarm Upload Strategy */}
          {nodes.length > 0 && selectedProvider !== "custom" && (
            <details className="admin-upload-advanced-options">
            <summary>
              <UploadSprite kind="settings" className="uploadArtwork uploadArtworkSettings" />
              <span>{t.adminUi.advancedUploadOptions}</span>
              <span className="uploadAdvancedChevron" aria-hidden="true" />
            </summary>
            <div className="admin-upload-advanced-content">
              <div className="admin-upload-swarm">
                <label>
                  <span>{t.adminUi.uploadStrategy}</span>
                  <select
                    value={uploadStrategy}
                    onChange={(e) => setUploadStrategy(e.target.value as UploadStrategy)}
                    disabled={uploading}
                  >
                    <option value="manual">{t.adminUi.manualTargetNode}</option>
                    <option value="round-robin">{t.adminUi.roundRobinNodes}</option>
                    <option value="random">{t.adminUi.randomAvailableNode}</option>
                    <option value="available-first">{t.adminUi.firstAvailableNode}</option>
                  </select>
                </label>

                <label>
                  <span>{uploadStrategy === "manual" ? t.adminUi.targetOwnerNode : t.adminUi.availableNodes}</span>
                  {uploadStrategy === "manual" ? (
                    <select
                      value={manualTargetNodeId}
                      onChange={(e) => setManualTargetNodeId(e.target.value)}
                      disabled={uploading}
                    >
                      {nodes.map((node) => (
                        <option key={node.id} value={node.id}>
                          {getNodeDisplayName(node, t.adminUi.currentNode)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <output>
                      {getUploadCandidateNodes().map((node) => getNodeDisplayName(node, t.adminUi.currentNode)).join("、") || t.adminUi.noAvailableNodes}
                    </output>
                  )}
                  <small>{t.adminUi.targetOwnerHint}</small>
                </label>
              </div>
            </div>
          </details>
        )}

        {/* Provider Selection */}
        {providers.length > 1 && (
          <div className="admin-upload-provider space-y-2">
            <label className={cn(
              "block text-sm font-medium rounded-lg",
              isLight ? "text-gray-700" : "text-gray-300"
            )}>
              {t.adminUi.storageProvider} ❀
            </label>
            <div className="admin-upload-provider-options">
              {providers.map((provider) => (
                <button
                  type="button"
                  key={provider.id}
                  disabled={!provider.isAvailable}
                  aria-pressed={selectedProvider === provider.id}
                  onClick={() => setSelectedProvider(provider.id)}
                >
                  <span aria-hidden>{selectedProvider === provider.id ? "◉" : "○"}</span>
                  {provider.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Group and Tags */}
        <div className="admin-upload-fields grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-lg">
          {selectedProvider !== "custom" && (
            <div className="space-y-2 admin-upload-convert-format">
              <label className={cn(
                "block text-sm font-medium rounded-lg",
                isLight ? "text-gray-700" : "text-gray-300"
              )}>
                {t.adminUi.convertFormat} ❀
              </label>
              <select
                value={convertFormat}
                onChange={(e) => setConvertFormat(e.target.value as UploadConvertFormat)}
                disabled={uploading}
                className={cn(
                  "w-full px-3 py-2 border outline-none focus:border-blue-500 rounded-lg",
                  isLight
                    ? "bg-white border-gray-300"
                    : "bg-gray-800 border-gray-600"
                )}
              >
                <option value="original">{t.adminUi.convertFormatOriginal}</option>
                <option value="jpeg">{t.adminUi.convertFormatJpeg}</option>
                <option value="png">{t.adminUi.convertFormatPng}</option>
                <option value="webp">{t.adminUi.convertFormatWebp}</option>
              </select>
              <small>{t.adminUi.convertFormatHint}</small>
            </div>
          )}
          <div className="space-y-2">
            <label className={cn(
              "block text-sm font-medium rounded-lg",
              isLight ? "text-gray-700" : "text-gray-300"
            )}>
              {t.adminImages.filterByGroup} ❀
            </label>
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className={cn(
                "w-full px-3 py-2 border outline-none focus:border-blue-500 rounded-lg",
                isLight
                  ? "bg-white border-gray-300"
                  : "bg-gray-800 border-gray-600"
              )}
            >
              <option value="">{t.adminUi.defaultGroup}</option>
              {safeGroups.length > 0 ? (
                safeGroups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))
              ) : null}
            </select>
          </div>
          <div className="space-y-2">
            <label className={cn(
              "block text-sm font-medium rounded-lg",
              isLight ? "text-gray-700" : "text-gray-300"
            )}>
              {t.adminImages.tagsOptional} ❀
            </label>
            <input
              type="text"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder={t.adminUi.addTags}
              className={cn(
                "w-full px-3 py-2 border outline-none focus:border-blue-500 rounded-lg",
                isLight
                  ? "bg-white border-gray-300"
                  : "bg-gray-800 border-gray-600"
              )}
            />
          </div>
        </div>

        {/* Upload Button */}
        {selectedProvider !== "custom" && (
          <div className="admin-upload-submit flex justify-center gap-2">
            <button
              type="button"
              onClick={handleUpload}
              disabled={pendingFilesCount === 0 || uploading}
              className={cn(
                "px-6 py-2 border transition-colors rounded-lg",
                pendingFilesCount === 0 || uploading
                  ? isLight
                    ? "bg-gray-400 text-white border-gray-500 cursor-not-allowed"
                    : "bg-gray-600 text-white border-gray-500 cursor-not-allowed"
                  : isLight
                  ? "bg-blue-500 text-white border-blue-600 hover:bg-blue-600"
                  : "bg-blue-600 text-white border-blue-500 hover:bg-blue-700"
              )}
            >
              {uploading ? (
                <div className="flex items-center gap-2">
                  <UploadSprite kind="refresh" className="uploadArtwork animate-spin" />
                  {t.adminImages.uploadCount.replace(
                    "{count}",
                    String(currentBatchTotal || pendingFilesCount)
                  )}
                </div>
              ) : (
                <>{t.adminUi.startUpload} <span aria-hidden>❀</span></>
              )}
            </button>
            {uploading && (
              <button
                type="button"
                onClick={cancelUpload}
                className={cn(
                  "px-4 py-2 border transition-colors rounded-lg",
                  isLight
                    ? "bg-white border-gray-300 text-red-600 hover:bg-red-50 hover:border-red-200"
                    : "bg-gray-800 border-gray-600 text-red-400 hover:bg-red-900/20 hover:border-red-800"
                )}
              >
                {t.common.cancel}
              </button>
            )}
          </div>
        )}

        {/* Upload Progress */}
        {uploading && (
          <div className="admin-upload-progress">
            <div
              className="admin-upload-total-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(uploadProgress)}
              aria-label={t.adminUi.uploadingStatus}
            >
              <span style={{ width: `${uploadProgress}%` }} />
            </div>
            <p>
              <span>{t.adminUi.uploadingStatus}</span>
              <strong>{Math.round(uploadProgress)}%</strong>
            </p>
          </div>
        )}
        </div>
        </div>

        <section className="admin-upload-queue-panel">
          <div className="admin-upload-queue-header">
            <strong><span aria-hidden>❀</span> {t.adminUi.uploadQueue} ({fileStates.length})</strong>
            {fileStates.length > 0 ? (
            <div className="admin-upload-queue-actions flex flex-wrap justify-end gap-2">
            {failedFilesCount > 0 && (
              <button
                type="button"
                onClick={retryAllFailed}
                disabled={uploading}
                className={cn(
                  "text-xs px-2 py-1 border rounded-lg flex items-center gap-1 transition-colors",
                  isLight
                    ? "bg-white border-gray-300 text-blue-600 hover:bg-blue-50 hover:border-blue-200"
                    : "bg-gray-800 border-gray-600 text-blue-400 hover:bg-blue-900/20 hover:border-blue-800",
                  uploading && "opacity-50 cursor-not-allowed"
                )}
              >
                <UploadSprite kind="refresh" className={cn("uploadArtwork", uploading && "animate-spin")} />
                {t.adminImages.retryAllFailed.replace("{count}", String(failedFilesCount))}
              </button>
            )}
            {hasSuccessFiles && (
              <button
                type="button"
                onClick={clearSuccessful}
                disabled={uploading}
                className={cn(
                  "text-xs px-2 py-1 border rounded-lg flex items-center gap-1 transition-colors",
                  isLight
                    ? "bg-white border-gray-300 text-gray-600 hover:bg-gray-50"
                    : "bg-gray-800 border-gray-600 text-gray-300 hover:bg-gray-700",
                  uploading && "opacity-50 cursor-not-allowed"
                )}
              >
                <UploadSprite kind="trash" className="uploadArtwork" />
                {t.adminImages.clearSuccessful}
              </button>
            )}
            <button
              type="button"
              onClick={clearAll}
              disabled={uploading}
              className={cn(
                "text-xs px-2 py-1 border rounded-lg flex items-center gap-1 transition-colors",
                isLight
                  ? "bg-white border-gray-300 text-red-600 hover:bg-red-50 hover:border-red-200"
                  : "bg-gray-800 border-gray-600 text-red-400 hover:bg-red-900/20 hover:border-red-800",
                uploading && "opacity-50 cursor-not-allowed"
              )}
            >
              <UploadSprite kind="trash" className="uploadArtwork" />
              {t.adminImages.clearAll}
            </button>
            </div>
            ) : null}
          </div>

        {/* File List */}
        {fileStates.length > 0 ? (
          <>
          <div className="admin-upload-queue space-y-1 max-h-96 overflow-y-auto rounded-lg">
            {visibleFileStates.map((fileState) => {
              const queueProgress = getQueueProgress(fileState);

              return (
                <article
                  key={fileState.id}
                  className={cn("admin-upload-queue-item", `is-${fileState.status}`)}
                >
                  <div className="admin-upload-queue-thumbnail" aria-hidden="true">
                    {fileState.previewUrl ? (
                      // Object URLs are generated from the user's local files, so Next/Image cannot optimize them.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={fileState.previewUrl} alt="" loading="lazy" decoding="async" />
                    ) : (
                      <UploadSprite kind="image" className="uploadArtwork uploadArtworkImage" />
                    )}
                  </div>
                  <div className="admin-upload-queue-body">
                    <div className="admin-upload-queue-file-row">
                      <p title={fileState.file.name}>{fileState.file.name}</p>
                      <div className="admin-upload-queue-item-actions">
                        {fileState.status === "failed" && (
                          <button
                            type="button"
                            onClick={() => retryFile(fileState.id)}
                            disabled={uploading}
                            className="admin-upload-queue-retry"
                            title={t.adminImages.retry}
                            aria-label={t.adminImages.retry}
                          >
                            <UploadSprite kind="refresh" className={cn("uploadArtwork", uploading && "animate-spin")} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => removeFile(fileState.id)}
                          disabled={uploading || fileState.status === "uploading"}
                          className="admin-upload-queue-remove"
                          title={t.adminImages.remove}
                          aria-label={t.adminImages.remove}
                        >
                          <UploadSprite kind="close" className="uploadArtwork" />
                        </button>
                      </div>
                    </div>
                    <p className="admin-upload-queue-meta">
                      {formatFileSize(fileState.file.size)} <span aria-hidden="true">·</span> {getFileTypeLabel(fileState.file)}
                      {convertFormat !== "original"
                      && fileState.status !== "success"
                      && getUploadImageFormat(fileState.file) !== convertFormat ? (
                        <>
                          {" "}
                          <span aria-hidden="true">→</span>{" "}
                          {convertFormat === "jpeg" ? "JPG" : convertFormat.toUpperCase()}
                        </>
                      ) : null}
                    </p>
                    <div
                      className="admin-upload-queue-progress-track"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(queueProgress)}
                      aria-label={`${fileState.file.name} ${getQueueStatusLabel(fileState)}`}
                    >
                      <span style={{ width: `${queueProgress}%` }} />
                    </div>
                    <div className="admin-upload-queue-status-row">
                      <span>{getQueueStatusLabel(fileState)}</span>
                      <strong>{Math.round(queueProgress)}%</strong>
                    </div>
                    {fileState.error && (
                      <p className="admin-upload-queue-error" title={fileState.error}>
                        {fileState.error}
                      </p>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {totalQueuePages > 1 && (
            <div className="flex items-center justify-between gap-2 pt-2 text-xs">
              <button
                type="button"
                onClick={() => setQueuePage((page) => Math.max(1, page - 1))}
                disabled={safeQueuePage <= 1}
                className={cn(
                  "px-2 py-1 border rounded-lg transition-colors",
                  isLight
                    ? "bg-white border-gray-300 text-gray-700 hover:bg-gray-50"
                    : "bg-gray-800 border-gray-600 text-gray-200 hover:bg-gray-700",
                  safeQueuePage <= 1 && "opacity-50 cursor-not-allowed"
                )}
              >
                {t.common.prev}
              </button>
              <span className={isLight ? "text-gray-600" : "text-gray-300"}>
                {safeQueuePage} / {totalQueuePages} ({fileStates.length})
              </span>
              <button
                type="button"
                onClick={() => setQueuePage((page) => Math.min(totalQueuePages, page + 1))}
                disabled={safeQueuePage >= totalQueuePages}
                className={cn(
                  "px-2 py-1 border rounded-lg transition-colors",
                  isLight
                    ? "bg-white border-gray-300 text-gray-700 hover:bg-gray-50"
                    : "bg-gray-800 border-gray-600 text-gray-200 hover:bg-gray-700",
                  safeQueuePage >= totalQueuePages && "opacity-50 cursor-not-allowed"
                )}
              >
                {t.common.next}
              </button>
            </div>
          )}
          </>
        ) : (
          <div className="admin-upload-queue-empty">
            {t.adminUi.chooseImagesForQueue}
          </div>
        )}
        </section>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={handleFileSelect}
          className="hidden"
        />
        <input
          ref={customFileInputRef}
          type="file"
          accept=".txt,.json"
          onChange={handleCustomFileSelect}
          className="hidden"
        />
        <ToastContainer
          toasts={toasts.map((toast) => ({ ...toast, onClose: removeToast }))}
        />
      </div>
    );
}
