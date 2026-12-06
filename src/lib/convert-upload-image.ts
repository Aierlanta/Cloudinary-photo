export type UploadConvertFormat = "original" | "jpeg" | "png" | "webp";
export type TargetUploadConvertFormat = Exclude<UploadConvertFormat, "original">;

export interface ConvertUploadImageOptions {
  signal?: AbortSignal;
}

export class UploadConvertError extends Error {
  readonly code: "decode" | "canvas" | "export";
  readonly format?: TargetUploadConvertFormat;

  constructor(
    code: "decode" | "canvas" | "export",
    format?: TargetUploadConvertFormat
  ) {
    super(code);
    this.name = "UploadConvertError";
    this.code = code;
    this.format = format;
  }
}

const MIME_MAP: Record<TargetUploadConvertFormat, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const EXT_MAP: Record<TargetUploadConvertFormat, string> = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
};

const QUALITY_MAP: Record<"jpeg" | "webp", number> = {
  jpeg: 0.9,
  webp: 0.85,
};

export const WORKER_IDLE_TIMEOUT_MS = 30_000;

export const UPLOAD_CONVERT_WORKER_SCRIPT = `
self.onmessage = async (event) => {
  const { id, file, format, mimeType, quality } = event.data || {};
  let bitmap = null;
  let canvas = null;
  try {
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
      self.postMessage({ id, ok: false, errorCode: "worker_unsupported" });
      return;
    }

    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      self.postMessage({ id, ok: false, errorCode: "decode" });
      return;
    }

    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    if (typeof canvas.convertToBlob !== "function") {
      self.postMessage({ id, ok: false, errorCode: "worker_unsupported" });
      return;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      self.postMessage({ id, ok: false, errorCode: "canvas" });
      return;
    }

    if (format === "jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    ctx.drawImage(bitmap, 0, 0);

    let blob;
    try {
      const options = format === "png" ? { type: mimeType } : { type: mimeType, quality };
      blob = await canvas.convertToBlob(options);
    } catch {
      self.postMessage({ id, ok: false, errorCode: "export" });
      return;
    }

    if (!blob) {
      self.postMessage({ id, ok: false, errorCode: "export" });
      return;
    }

    self.postMessage({ id, ok: true, blob });
  } catch {
    self.postMessage({ id, ok: false, errorCode: "worker_runtime_error" });
  } finally {
    if (bitmap && typeof bitmap.close === "function") {
      bitmap.close();
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
};
`.trim();

class WorkerFallbackError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkerFallbackError";
  }
}

interface WorkerConvertRequest {
  id: number;
  file: File;
  format: TargetUploadConvertFormat;
  mimeType: string;
  quality?: number;
}

interface WorkerConvertSuccessResponse {
  id: number;
  ok: true;
  blob: Blob;
}

interface WorkerConvertErrorResponse {
  id: number;
  ok: false;
  errorCode: "decode" | "canvas" | "export" | "worker_unsupported" | "worker_runtime_error";
}

type WorkerConvertResponse = WorkerConvertSuccessResponse | WorkerConvertErrorResponse;

interface QueuedWorkerJob {
  id: number;
  file: File;
  format: TargetUploadConvertFormat;
  mimeType: string;
  quality?: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (blob: Blob) => void;
  reject: (error: unknown) => void;
}

interface PooledWorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJob: QueuedWorkerJob | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_CONCURRENT_MAIN_THREAD_CONVERSIONS = 2;
let activeMainThreadConversions = 0;
const mainThreadConversionWaiters: Array<() => void> = [];

let workerPoolDisabled = false;
let workerPoolSucceededCount = 0;
let workerScriptUrl: string | null = null;
let nextWorkerJobId = 1;
const workerSlots: PooledWorkerSlot[] = [];
const pendingWorkerJobs: QueuedWorkerJob[] = [];

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function resolveAbortSignal(
  signalOrOptions?: AbortSignal | ConvertUploadImageOptions
): AbortSignal | undefined {
  if (!signalOrOptions) return undefined;
  if ("aborted" in signalOrOptions) {
    return signalOrOptions;
  }
  return signalOrOptions.signal;
}

export function isOffscreenWorkerSupported(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined"
  );
}

export function getConvertWorkerPoolSize(): number {
  const hardwareConcurrency =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    Number.isFinite(navigator.hardwareConcurrency) &&
    navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;
  return Math.min(4, Math.max(2, Math.floor((hardwareConcurrency || 4) / 2)));
}

function ensureWorkerScriptUrl(): string {
  if (workerScriptUrl) {
    return workerScriptUrl;
  }
  const blob = new Blob([UPLOAD_CONVERT_WORKER_SCRIPT], {
    type: "application/javascript",
  });
  workerScriptUrl = URL.createObjectURL(blob);
  return workerScriptUrl;
}

function revokeWorkerScriptUrlIfEmpty(): void {
  if (workerSlots.length === 0 && workerScriptUrl) {
    const urlToRevoke = workerScriptUrl;
    workerScriptUrl = null;
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(urlToRevoke);
    }
  }
}

function clearSlotIdleTimer(slot: PooledWorkerSlot): void {
  if (slot.idleTimer !== null) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
}

function detachJobAbortListener(job: QueuedWorkerJob): void {
  if (job.signal && job.onAbort) {
    job.signal.removeEventListener("abort", job.onAbort);
    job.onAbort = undefined;
  }
}

function destroySlot(slot: PooledWorkerSlot): void {
  clearSlotIdleTimer(slot);
  slot.worker.onmessage = null;
  slot.worker.onerror = null;
  slot.worker.onmessageerror = null;
  try {
    slot.worker.terminate();
  } catch {
    // ignore termination errors
  }
  const idx = workerSlots.indexOf(slot);
  if (idx !== -1) {
    workerSlots.splice(idx, 1);
  }
  revokeWorkerScriptUrlIfEmpty();
}

function scheduleSlotIdleTimeout(slot: PooledWorkerSlot): void {
  clearSlotIdleTimer(slot);
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = null;
    if (!slot.busy && slot.currentJob === null) {
      destroySlot(slot);
    }
  }, WORKER_IDLE_TIMEOUT_MS);
  const timerWithUnref = slot.idleTimer as { unref?: () => void } | null;
  if (timerWithUnref && typeof timerWithUnref.unref === "function") {
    timerWithUnref.unref();
  }
}

function disableWorkerPoolAndFallbackPending(reason: string): void {
  workerPoolDisabled = true;

  const existingSlots = workerSlots.splice(0, workerSlots.length);
  for (const slot of existingSlots) {
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;
    clearSlotIdleTimer(slot);
    slot.worker.onmessage = null;
    slot.worker.onerror = null;
    slot.worker.onmessageerror = null;
    try {
      slot.worker.terminate();
    } catch {
      // ignore termination errors
    }
    if (job) {
      detachJobAbortListener(job);
      if (job.signal?.aborted) {
        job.reject(createAbortError());
      } else {
        job.reject(new WorkerFallbackError(reason));
      }
    }
  }

  const queuedJobs = pendingWorkerJobs.splice(0, pendingWorkerJobs.length);
  for (const job of queuedJobs) {
    detachJobAbortListener(job);
    if (job.signal?.aborted) {
      job.reject(createAbortError());
    } else {
      job.reject(new WorkerFallbackError(reason));
    }
  }

  revokeWorkerScriptUrlIfEmpty();
}

export function disposeUploadConvertWorkerPool(): void {
  const existingSlots = workerSlots.splice(0, workerSlots.length);
  for (const slot of existingSlots) {
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;
    clearSlotIdleTimer(slot);
    slot.worker.onmessage = null;
    slot.worker.onerror = null;
    slot.worker.onmessageerror = null;
    try {
      slot.worker.terminate();
    } catch {
      // ignore
    }
    if (job) {
      detachJobAbortListener(job);
      job.reject(createAbortError());
    }
  }

  const queuedJobs = pendingWorkerJobs.splice(0, pendingWorkerJobs.length);
  for (const job of queuedJobs) {
    detachJobAbortListener(job);
    job.reject(createAbortError());
  }

  workerPoolDisabled = false;
  workerPoolSucceededCount = 0;
  revokeWorkerScriptUrlIfEmpty();
}

function spawnWorkerSlot(): PooledWorkerSlot | null {
  let worker: Worker;
  try {
    const scriptUrl = ensureWorkerScriptUrl();
    worker = new Worker(scriptUrl);
  } catch {
    disableWorkerPoolAndFallbackPending("worker_init_failed");
    return null;
  }

  const slot: PooledWorkerSlot = {
    worker,
    busy: false,
    currentJob: null,
    idleTimer: null,
  };

  const handleWorkerFailure = (reason: string) => {
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;
    if (job) {
      detachJobAbortListener(job);
    }

    if (workerPoolSucceededCount === 0) {
      disableWorkerPoolAndFallbackPending(reason);
    } else {
      destroySlot(slot);
    }

    if (job) {
      if (job.signal?.aborted) {
        job.reject(createAbortError());
      } else {
        job.reject(new WorkerFallbackError(reason));
      }
    }

    if (!workerPoolDisabled) {
      pumpWorkerQueue();
    }
  };

  worker.onmessage = (event: MessageEvent<WorkerConvertResponse>) => {
    const data = event.data;
    const job = slot.currentJob;
    if (!job || !data || data.id !== job.id) {
      return;
    }

    slot.currentJob = null;
    slot.busy = false;
    detachJobAbortListener(job);

    if (job.signal?.aborted) {
      job.reject(createAbortError());
      pumpWorkerQueue();
      return;
    }

    if (data.ok) {
      workerPoolSucceededCount += 1;
      job.resolve(data.blob);
      pumpWorkerQueue();
      return;
    }

    if (data.errorCode === "worker_unsupported" || data.errorCode === "worker_runtime_error") {
      if (workerPoolSucceededCount === 0) {
        disableWorkerPoolAndFallbackPending(data.errorCode);
      } else {
        destroySlot(slot);
      }
      job.reject(new WorkerFallbackError(data.errorCode));
      if (!workerPoolDisabled) {
        pumpWorkerQueue();
      }
      return;
    }

    // 明确的解码/画布/导出错误保留原错误语义，不触发主线程回退
    workerPoolSucceededCount += 1;
    job.reject(new UploadConvertError(data.errorCode, job.format));
    pumpWorkerQueue();
  };

  worker.onerror = (event: ErrorEvent) => {
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    handleWorkerFailure("worker_error");
  };

  worker.onmessageerror = () => {
    handleWorkerFailure("worker_message_error");
  };

  workerSlots.push(slot);
  return slot;
}

function assignJobToSlot(slot: PooledWorkerSlot, job: QueuedWorkerJob): void {
  detachJobAbortListener(job);

  if (job.signal?.aborted) {
    job.reject(createAbortError());
    return;
  }

  clearSlotIdleTimer(slot);
  slot.busy = true;
  slot.currentJob = job;

  if (job.signal) {
    const onAbortRunning = () => {
      if (slot.currentJob !== job) return;
      detachJobAbortListener(job);
      slot.currentJob = null;
      slot.busy = false;
      destroySlot(slot);
      job.reject(createAbortError());
      pumpWorkerQueue();
    };
    job.onAbort = onAbortRunning;
    job.signal.addEventListener("abort", onAbortRunning, { once: true });
  }

  const payload: WorkerConvertRequest = {
    id: job.id,
    file: job.file,
    format: job.format,
    mimeType: job.mimeType,
    quality: job.quality,
  };

  try {
    slot.worker.postMessage(payload);
  } catch {
    if (slot.currentJob === job) {
      slot.currentJob = null;
      slot.busy = false;
      detachJobAbortListener(job);
      if (workerPoolSucceededCount === 0) {
        disableWorkerPoolAndFallbackPending("worker_post_message_failed");
      } else {
        destroySlot(slot);
      }
      job.reject(new WorkerFallbackError("worker_post_message_failed"));
    }
  }
}

function pumpWorkerQueue(): void {
  if (workerPoolDisabled) {
    return;
  }

  while (!workerPoolDisabled && pendingWorkerJobs.length > 0) {
    const idleSlot = workerSlots.find((s) => !s.busy);
    if (!idleSlot) break;
    const nextJob = pendingWorkerJobs.shift();
    if (nextJob) {
      assignJobToSlot(idleSlot, nextJob);
    }
  }

  const maxWorkers = getConvertWorkerPoolSize();
  while (!workerPoolDisabled && pendingWorkerJobs.length > 0 && workerSlots.length < maxWorkers) {
    const newSlot = spawnWorkerSlot();
    if (!newSlot) {
      return;
    }
    const nextJob = pendingWorkerJobs.shift();
    if (nextJob) {
      assignJobToSlot(newSlot, nextJob);
    }
  }

  if (workerPoolDisabled) {
    return;
  }

  for (const slot of workerSlots) {
    if (!slot.busy && slot.currentJob === null && slot.idleTimer === null) {
      scheduleSlotIdleTimeout(slot);
    }
  }
}

function convertViaWorkerPool(
  file: File,
  format: TargetUploadConvertFormat,
  signal?: AbortSignal
): Promise<Blob> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise<Blob>((resolve, reject) => {
    const job: QueuedWorkerJob = {
      id: nextWorkerJobId++,
      file,
      format,
      mimeType: MIME_MAP[format],
      quality: format === "png" ? undefined : QUALITY_MAP[format],
      signal,
      resolve,
      reject,
    };

    if (signal) {
      const onAbortQueued = () => {
        const idx = pendingWorkerJobs.indexOf(job);
        if (idx !== -1) {
          pendingWorkerJobs.splice(idx, 1);
        }
        detachJobAbortListener(job);
        reject(createAbortError());
      };
      job.onAbort = onAbortQueued;
      signal.addEventListener("abort", onAbortQueued, { once: true });
    }

    pendingWorkerJobs.push(job);
    pumpWorkerQueue();
  });
}

function acquireMainThreadConversionSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (activeMainThreadConversions < MAX_CONCURRENT_MAIN_THREAD_CONVERSIONS) {
    activeMainThreadConversions += 1;
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const wake = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      activeMainThreadConversions += 1;
      resolve();
    };

    const onAbort = () => {
      const idx = mainThreadConversionWaiters.indexOf(wake);
      if (idx !== -1) {
        mainThreadConversionWaiters.splice(idx, 1);
      }
      reject(createAbortError());
    };

    mainThreadConversionWaiters.push(wake);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function releaseMainThreadConversionSlot(): void {
  activeMainThreadConversions = Math.max(0, activeMainThreadConversions - 1);
  const next = mainThreadConversionWaiters.shift();
  if (next) {
    next();
  }
}

async function convertOnMainThread(
  file: File,
  format: TargetUploadConvertFormat,
  signal?: AbortSignal
): Promise<File> {
  await acquireMainThreadConversionSlot(signal);

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    if (signal?.aborted) {
      throw createAbortError();
    }

    try {
      // Canvas 导出后没有 EXIF，解码时就要按方向转正，不然手机竖拍会横过来
      bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      } as ImageBitmapOptions);
    } catch {
      throw new UploadConvertError("decode", format);
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new UploadConvertError("canvas", format);
    }

    if (format === "jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    ctx.drawImage(bitmap, 0, 0);

    const mimeType = MIME_MAP[format];
    const targetCanvas = canvas;
    const blob = await new Promise<Blob>((resolve, reject) => {
      targetCanvas.toBlob(
        (result) => {
          if (!result) {
            reject(new UploadConvertError("export", format));
            return;
          }
          resolve(result);
        },
        mimeType,
        format === "png" ? undefined : QUALITY_MAP[format]
      );
    });

    if (signal?.aborted) {
      throw createAbortError();
    }

    return new File([blob], replaceImageExtension(file.name, EXT_MAP[format]), {
      type: mimeType,
      lastModified: Date.now(),
    });
  } finally {
    bitmap?.close();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    releaseMainThreadConversionSlot();
  }
}

function replaceImageExtension(filename: string, ext: string): string {
  const lastDot = filename.lastIndexOf(".");
  const base = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  return `${base}.${ext}`;
}

export function getUploadImageFormat(
  file: File
): TargetUploadConvertFormat | undefined {
  const mime = file.type.replace(/^image\//, "").toLowerCase();
  if (mime === "jpg" || mime === "jpeg") return "jpeg";
  if (mime === "png" || mime === "webp") return mime;

  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "jpeg";
  if (ext === "png" || ext === "webp") return ext;
  return undefined;
}

/**
 * 在浏览器里转格式（优先使用 Web Worker + OffscreenCanvas 并行池，不支持或被 CSP 拦截时自动回退主线程 Canvas）。
 * 目标格式和原图一样就原样返回；转失败直接抛错，不回退原图。
 */
export async function convertUploadImage(
  file: File,
  format: UploadConvertFormat,
  signalOrOptions?: AbortSignal | ConvertUploadImageOptions
): Promise<File> {
  const signal = resolveAbortSignal(signalOrOptions);

  if (signal?.aborted) {
    throw createAbortError();
  }

  if (format === "original") {
    return file;
  }

  if (getUploadImageFormat(file) === format) {
    return file;
  }

  if (!workerPoolDisabled && isOffscreenWorkerSupported()) {
    try {
      const blob = await convertViaWorkerPool(file, format, signal);
      if (signal?.aborted) {
        throw createAbortError();
      }
      return new File([blob], replaceImageExtension(file.name, EXT_MAP[format]), {
        type: MIME_MAP[format],
        lastModified: Date.now(),
      });
    } catch (error) {
      if (!(error instanceof WorkerFallbackError)) {
        throw error;
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
    }
  }

  return convertOnMainThread(file, format, signal);
}
