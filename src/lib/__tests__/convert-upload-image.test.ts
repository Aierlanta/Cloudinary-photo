import {
  convertUploadImage,
  disposeUploadConvertWorkerPool,
  getConvertWorkerPoolSize,
  getUploadImageFormat,
  isOffscreenWorkerSupported,
  UPLOAD_CONVERT_WORKER_SCRIPT,
  UploadConvertError,
  WORKER_IDLE_TIMEOUT_MS,
} from "../convert-upload-image";
import { setSecurityHeaders } from "../security-headers";

type GlobalWithBrowserApis = Omit<
  typeof globalThis,
  "Worker" | "OffscreenCanvas" | "createImageBitmap"
> & {
  Worker?: typeof Worker;
  OffscreenCanvas?: typeof OffscreenCanvas;
  createImageBitmap?: typeof createImageBitmap;
};

const g = globalThis as unknown as GlobalWithBrowserApis;

function makeFile(name: string, type: string, content = "fake-image-bytes"): File {
  return new File([content], name, { type });
}

class MockCanvasContext {
  fillStyle = "";
  fillRect = jest.fn();
  drawImage = jest.fn();
}

describe("convert-upload-image", () => {
  const originalWorker = g.Worker;
  const originalOffscreenCanvas = g.OffscreenCanvas;
  const originalCreateImageBitmap = g.createImageBitmap;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalHardwareConcurrency = Object.getOwnPropertyDescriptor(
    navigator,
    "hardwareConcurrency"
  );

  function setHardwareConcurrency(value: number | undefined) {
    Object.defineProperty(navigator, "hardwareConcurrency", {
      configurable: true,
      value,
    });
  }

  function setupMainThreadCanvasMock(options?: {
    bitmapWidth?: number;
    bitmapHeight?: number;
    decodeError?: boolean;
    nullContext?: boolean;
    exportNull?: boolean;
  }) {
    const closeMock = jest.fn();
    const ctx = new MockCanvasContext();
    const toBlobCalls: Array<{ type?: string; quality?: number }> = [];
    const createdCanvases: Array<{
      width: number;
      height: number;
      getContext: jest.Mock;
      toBlob: jest.Mock;
    }> = [];

    g.createImageBitmap = jest.fn(async () => {
      if (options?.decodeError) {
        throw new Error("decode failed");
      }
      return {
        width: options?.bitmapWidth ?? 120,
        height: options?.bitmapHeight ?? 80,
        close: closeMock,
      } as unknown as ImageBitmap;
    }) as unknown as typeof createImageBitmap;

    const createElementSpy = jest
      .spyOn(document, "createElement")
      .mockImplementation(((tagName: string) => {
        if (tagName.toLowerCase() === "canvas") {
          const mockCanvas = {
            width: 0,
            height: 0,
            getContext: jest.fn(() => (options?.nullContext ? null : ctx)),
            toBlob: jest.fn(
              (cb: BlobCallback, type?: string, quality?: number) => {
                toBlobCalls.push({ type, quality });
                if (options?.exportNull) {
                  cb(null);
                  return;
                }
                cb(new Blob(["main-thread-converted"], { type: type || "image/webp" }));
              }
            ),
          };
          createdCanvases.push(mockCanvas);
          return mockCanvas as unknown as HTMLCanvasElement;
        }
        return HTMLElement.prototype as unknown as HTMLElement;
      }) as typeof document.createElement);

    return {
      closeMock,
      ctx,
      toBlobCalls,
      createdCanvases,
      createElementSpy,
    };
  }

  beforeEach(() => {
    disposeUploadConvertWorkerPool();
    jest.restoreAllMocks();
    g.Worker = undefined;
    g.OffscreenCanvas = undefined;
    g.createImageBitmap = undefined;
    URL.createObjectURL = jest.fn(() => "blob:mock-worker-script");
    URL.revokeObjectURL = jest.fn();
  });

  afterEach(() => {
    disposeUploadConvertWorkerPool();
    jest.useRealTimers();
    jest.restoreAllMocks();
    g.Worker = originalWorker;
    g.OffscreenCanvas = originalOffscreenCanvas;
    g.createImageBitmap = originalCreateImageBitmap;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    if (originalHardwareConcurrency) {
      Object.defineProperty(navigator, "hardwareConcurrency", originalHardwareConcurrency);
    } else {
      Object.defineProperty(navigator, "hardwareConcurrency", {
        configurable: true,
        value: 4,
      });
    }
  });

  describe("getUploadImageFormat & getConvertWorkerPoolSize", () => {
    it("正确识别常见图片 MIME 与扩展名", () => {
      expect(getUploadImageFormat(makeFile("a.jpg", "image/jpeg"))).toBe("jpeg");
      expect(getUploadImageFormat(makeFile("b.jpeg", "image/jpg"))).toBe("jpeg");
      expect(getUploadImageFormat(makeFile("c.png", "image/png"))).toBe("png");
      expect(getUploadImageFormat(makeFile("d.webp", "image/webp"))).toBe("webp");
      expect(getUploadImageFormat(makeFile("e.JPG", ""))).toBe("jpeg");
      expect(getUploadImageFormat(makeFile("f.webp", ""))).toBe("webp");
      expect(getUploadImageFormat(makeFile("g.gif", "image/gif"))).toBeUndefined();
    });

    it("根据 hardwareConcurrency 将 Worker 池大小限制在 2..4", () => {
      setHardwareConcurrency(2);
      expect(getConvertWorkerPoolSize()).toBe(2);

      setHardwareConcurrency(4);
      expect(getConvertWorkerPoolSize()).toBe(2);

      setHardwareConcurrency(6);
      expect(getConvertWorkerPoolSize()).toBe(3);

      setHardwareConcurrency(8);
      expect(getConvertWorkerPoolSize()).toBe(4);

      setHardwareConcurrency(16);
      expect(getConvertWorkerPoolSize()).toBe(4);

      setHardwareConcurrency(undefined);
      expect(getConvertWorkerPoolSize()).toBe(2);
    });

    it("原样格式或目标格式相同时直接返回原文件", async () => {
      const pngFile = makeFile("photo.png", "image/png");
      expect(await convertUploadImage(pngFile, "original")).toBe(pngFile);
      expect(await convertUploadImage(pngFile, "png")).toBe(pngFile);
    });
  });

  describe("Web Worker + OffscreenCanvas 并行池", () => {
    it("支持 Worker + OffscreenCanvas 时并行调度至池上限并复用 Worker", async () => {
      setHardwareConcurrency(6); // pool size = 3

      const spawnedWorkers: MockPoolWorker[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const pendingReplies: Array<() => void> = [];
      const postedPayloads: Array<{ format: string; mimeType: string; quality?: number }> = [];

      class MockPoolWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        onmessageerror: ((event: MessageEvent) => void) | null = null;
        terminated = false;

        constructor() {
          spawnedWorkers.push(this);
        }

        postMessage = jest.fn((data: { id: number; format: string; mimeType: string; quality?: number }) => {
          postedPayloads.push({
            format: data.format,
            mimeType: data.mimeType,
            quality: data.quality,
          });
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);

          pendingReplies.push(() => {
            inFlight -= 1;
            this.onmessage?.({
              data: {
                id: data.id,
                ok: true,
                blob: new Blob(["worker-webp"], { type: data.mimeType }),
              },
            } as MessageEvent);
          });
        });

        terminate = jest.fn(() => {
          this.terminated = true;
        });
      }

      g.Worker = MockPoolWorker as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;
      expect(isOffscreenWorkerSupported()).toBe(true);

      const files = Array.from({ length: 6 }, (_, i) => makeFile(`img-${i}.png`, "image/png"));
      const promises = files.map((file) => convertUploadImage(file, "webp"));

      // 池上限为 3，前 3 个立即并行派发
      expect(spawnedWorkers).toHaveLength(3);
      expect(maxInFlight).toBe(3);
      expect(pendingReplies).toHaveLength(3);

      // 完成第一批 3 个，自动派发剩余 3 个并复用已有 3 个 Worker
      while (pendingReplies.length > 0) {
        const reply = pendingReplies.shift();
        reply?.();
      }

      const results = await Promise.all(promises);
      expect(spawnedWorkers).toHaveLength(3);
      expect(maxInFlight).toBe(3);
      expect(results).toHaveLength(6);
      results.forEach((converted, idx) => {
        expect(converted.name).toBe(`img-${idx}.webp`);
        expect(converted.type).toBe("image/webp");
      });
      expect(postedPayloads[0]).toEqual({
        format: "webp",
        mimeType: "image/webp",
        quality: 0.85,
      });
    });

    it("空闲超过 30 秒后自动释放 Worker 并回收 Blob URL", async () => {
      jest.useFakeTimers();
      setHardwareConcurrency(4);

      const terminateSpy = jest.fn();
      class InstantMockWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        onmessageerror: ((event: MessageEvent) => void) | null = null;

        postMessage(data: { id: number; mimeType: string }) {
          Promise.resolve().then(() => {
            this.onmessage?.({
              data: {
                id: data.id,
                ok: true,
                blob: new Blob(["ok"], { type: data.mimeType }),
              },
            } as MessageEvent);
          });
        }

        terminate = terminateSpy;
      }

      g.Worker = InstantMockWorker as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

      const converted = await convertUploadImage(makeFile("idle.png", "image/png"), "jpeg");
      expect(converted.name).toBe("idle.jpg");
      expect(terminateSpy).not.toHaveBeenCalled();

      jest.advanceTimersByTime(WORKER_IDLE_TIMEOUT_MS - 1);
      expect(terminateSpy).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-worker-script");
    });

    it("AbortSignal 支持取消排队任务与中止执行中 Worker（同时兼容直接传 signal 与 options）", async () => {
      setHardwareConcurrency(4); // pool size = 2

      const workers: Array<{ terminate: jest.Mock; postMessage: jest.Mock }> = [];
      class HangingWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        onmessageerror: ((event: MessageEvent) => void) | null = null;
        postMessage = jest.fn();
        terminate = jest.fn();

        constructor() {
          workers.push(this);
        }
      }

      g.Worker = HangingWorker as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

      // 预先已中止的 signal 应立即抛 AbortError
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        convertUploadImage(makeFile("pre.png", "image/png"), "webp", { signal: preAborted.signal })
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(workers).toHaveLength(0);

      // 占满 2 个 Worker 槽位 + 1 个排队任务
      const ctrl1 = new AbortController();
      const ctrl2 = new AbortController();
      const ctrlQueued = new AbortController();

      const p1 = convertUploadImage(makeFile("a.png", "image/png"), "webp", ctrl1.signal);
      const p2 = convertUploadImage(makeFile("b.png", "image/png"), "webp", { signal: ctrl2.signal });
      const pQueued = convertUploadImage(makeFile("c.png", "image/png"), "webp", ctrlQueued.signal);

      expect(workers).toHaveLength(2);

      // 取消排队中的任务：不应触发 postMessage
      ctrlQueued.abort();
      await expect(pQueued).rejects.toMatchObject({ name: "AbortError" });

      // 取消执行中的任务：立即 terminate Worker 并拒绝
      ctrl1.abort();
      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      expect(workers[0].terminate).toHaveBeenCalledTimes(1);

      ctrl2.abort();
      await expect(p2).rejects.toMatchObject({ name: "AbortError" });
      expect(workers[1].terminate).toHaveBeenCalledTimes(1);
    });

    it("Worker 返回 decode/canvas/export 业务错误时直接抛出 UploadConvertError 且不禁用池", async () => {
      setHardwareConcurrency(4);

      let workerCount = 0;
      class ErrorReportingWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        onmessageerror: ((event: MessageEvent) => void) | null = null;

        constructor() {
          workerCount += 1;
        }

        postMessage(data: { id: number; file: File; mimeType: string }) {
          Promise.resolve().then(() => {
            if (data.file.name === "corrupt.png") {
              this.onmessage?.({
                data: { id: data.id, ok: false, errorCode: "decode" },
              } as MessageEvent);
              return;
            }
            this.onmessage?.({
              data: {
                id: data.id,
                ok: true,
                blob: new Blob(["ok"], { type: data.mimeType }),
              },
            } as MessageEvent);
          });
        }

        terminate = jest.fn();
      }

      g.Worker = ErrorReportingWorker as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

      await expect(
        convertUploadImage(makeFile("corrupt.png", "image/png"), "webp")
      ).rejects.toEqual(expect.objectContaining({ name: "UploadConvertError", code: "decode", format: "webp" }));

      // 后续正常图片仍然复用同一个 Worker
      const okFile = await convertUploadImage(makeFile("good.png", "image/png"), "webp");
      expect(okFile.name).toBe("good.webp");
      expect(workerCount).toBe(1);
    });

    it("内联 Worker 脚本会按 JPEG 填白底、关闭 ImageBitmap 并清零 OffscreenCanvas 尺寸", async () => {
      const closeMock = jest.fn();
      const ctx = new MockCanvasContext();
      const convertToBlobCalls: Array<{ type?: string; quality?: number }> = [];
      let createdCanvas: { width: number; height: number } | null = null;

      class FakeOffscreenCanvas {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
          createdCanvas = this;
        }
        getContext() {
          return ctx;
        }
        async convertToBlob(options: { type?: string; quality?: number }) {
          convertToBlobCalls.push(options);
          return new Blob(["encoded-jpeg"], { type: options.type });
        }
      }

      const posted: Array<Record<string, unknown>> = [];
      const fakeSelf: {
        onmessage: ((event: MessageEvent) => Promise<void>) | null;
        postMessage: (msg: Record<string, unknown>) => void;
      } = {
        onmessage: null,
        postMessage: (msg) => posted.push(msg),
      };

      const fakeCreateImageBitmap = jest.fn(async () => ({
        width: 320,
        height: 240,
        close: closeMock,
      }));

      // 执行内联脚本源码以验证真实 Worker 逻辑
      const runWorkerScript = new Function(
        "self",
        "createImageBitmap",
        "OffscreenCanvas",
        UPLOAD_CONVERT_WORKER_SCRIPT
      );
      runWorkerScript(fakeSelf, fakeCreateImageBitmap, FakeOffscreenCanvas);

      expect(typeof fakeSelf.onmessage).toBe("function");
      const inputFile = makeFile("transparent.png", "image/png");
      await fakeSelf.onmessage!({
        data: {
          id: 42,
          file: inputFile,
          format: "jpeg",
          mimeType: "image/jpeg",
          quality: 0.9,
        },
      } as MessageEvent);

      expect(fakeCreateImageBitmap).toHaveBeenCalledWith(inputFile, {
        imageOrientation: "from-image",
      });
      expect(ctx.fillStyle).toBe("#ffffff");
      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 320, 240);
      expect(ctx.drawImage).toHaveBeenCalledTimes(1);
      expect(convertToBlobCalls).toEqual([{ type: "image/jpeg", quality: 0.9 }]);
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(createdCanvas).toMatchObject({ width: 0, height: 0 });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ id: 42, ok: true });
    });
  });

  describe("自动安全回退主线程 Canvas", () => {
    it("当浏览器不支持 Worker/OffscreenCanvas 时透明走主线程 Canvas 并保持 JPEG 白底与资源释放", async () => {
      expect(isOffscreenWorkerSupported()).toBe(false);
      const { closeMock, ctx, toBlobCalls, createdCanvases } = setupMainThreadCanvasMock();

      const converted = await convertUploadImage(makeFile("photo.png", "image/png"), "jpeg");

      expect(converted.name).toBe("photo.jpg");
      expect(converted.type).toBe("image/jpeg");
      expect(ctx.fillStyle).toBe("#ffffff");
      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 120, 80);
      expect(toBlobCalls).toEqual([{ type: "image/jpeg", quality: 0.9 }]);
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(createdCanvases[0].width).toBe(0);
      expect(createdCanvases[0].height).toBe(0);
    });

    it("当 new Worker 因 CSP SecurityError 同步抛出异常时透明回退主线程 Canvas 且不再重复创建 Worker", async () => {
      const workerCtorSpy = jest.fn(() => {
        throw new Error("SecurityError: Refused to create a worker from blob:");
      });
      g.Worker = workerCtorSpy as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

      const { toBlobCalls } = setupMainThreadCanvasMock();

      const first = await convertUploadImage(makeFile("one.png", "image/png"), "webp");
      const second = await convertUploadImage(makeFile("two.png", "image/png"), "webp");

      expect(first.name).toBe("one.webp");
      expect(second.name).toBe("two.webp");
      expect(workerCtorSpy).toHaveBeenCalledTimes(1);
      expect(toBlobCalls).toEqual([
        { type: "image/webp", quality: 0.85 },
        { type: "image/webp", quality: 0.85 },
      ]);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-worker-script");
    });

    it("当 Worker 异步触发 onerror（例如 CSP 拦截）时透明回退主线程 Canvas 而不失败", async () => {
      let workerCreations = 0;
      class CspBlockedWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        onmessageerror: ((event: MessageEvent) => void) | null = null;
        terminate = jest.fn();

        constructor() {
          workerCreations += 1;
        }

        postMessage() {
          Promise.resolve().then(() => {
            this.onerror?.({ preventDefault: jest.fn() } as unknown as ErrorEvent);
          });
        }
      }

      g.Worker = CspBlockedWorker as unknown as typeof Worker;
      g.OffscreenCanvas = class {} as unknown as typeof OffscreenCanvas;

      setupMainThreadCanvasMock();

      const result = await convertUploadImage(makeFile("csp.png", "image/png"), "webp");
      expect(result.name).toBe("csp.webp");
      expect(result.type).toBe("image/webp");
      expect(workerCreations).toBe(1);

      // 池已禁用，后续转换直接走主线程
      const second = await convertUploadImage(makeFile("csp2.png", "image/png"), "png");
      expect(second.name).toBe("csp2.png");
      expect(workerCreations).toBe(1);
    });

    it("主线程解码失败时抛出 UploadConvertError('decode')", async () => {
      setupMainThreadCanvasMock({ decodeError: true });

      await expect(
        convertUploadImage(makeFile("broken.png", "image/png"), "webp")
      ).rejects.toThrow(UploadConvertError);
      await expect(
        convertUploadImage(makeFile("broken.png", "image/png"), "webp")
      ).rejects.toMatchObject({ code: "decode", format: "webp" });
    });
  });

  describe("CSP worker-src 兼容性", () => {
    it("setSecurityHeaders 应包含 worker-src 'self' blob: 以允许内联 Blob Worker", () => {
      const mockResponse = { headers: new Map<string, string>() } as unknown as Response;
      setSecurityHeaders(mockResponse);
      expect(mockResponse.headers.get("Content-Security-Policy")).toContain(
        "worker-src 'self' blob:;"
      );
    });
  });
});
