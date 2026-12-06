import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Group, ImageUrlImportResponse } from "@/types";

const successMock = jest.fn();
const errorMock = jest.fn();

let translations: any;

// Mock toast hook，避免真实渲染 Toast，并捕获成功/失败提示
jest.mock("@/hooks/useToast", () => ({
  useToast: () => ({
    toasts: [],
    addToast: jest.fn(),
    removeToast: jest.fn(),
    clearAllToasts: jest.fn(),
    success: successMock,
    error: errorMock,
    warning: jest.fn(),
    info: jest.fn(),
  }),
}));

// Mock 多语言上下文，固定使用 zh 文案，避免依赖真实 Context
jest.mock("@/hooks/useLocale", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { zh } = require("@/i18n/locales/zh");
  translations = zh;
  return {
    useLocale: () => ({
      locale: "zh",
      t: zh,
      changeLocale: jest.fn(),
      toggleLocale: jest.fn(),
    }),
  };
});

// 延迟加载组件，确保上面的 mock 已生效
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ImageUploadModule = require("@/components/admin/ImageUpload") as typeof import("@/components/admin/ImageUpload");
const ImageUpload = ImageUploadModule.default;
const {
  AdaptiveUploadConcurrencyController,
  UPLOAD_CONCURRENCY_CEILING,
  UPLOAD_CONCURRENCY_RATE_LIMIT_FLOOR,
  UPLOAD_CONCURRENCY_RAMP_UP_SUCCESSES,
} = ImageUploadModule;

function createJsonResponse(data: any, ok = true, status = 200): Response {
  return {
    ok,
    status,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    json: jest.fn().mockResolvedValue(data),
  } as unknown as Response;
}

function createSwarmConfigResponse(strategy = "manual"): Response {
  return createJsonResponse({
    data: {
      config: {
        uploadStrategy: strategy,
      },
    },
  });
}

// 为测试准备一个固定的分组数据，模拟后端返回的分组列表
const groups: Group[] = [
  {
    id: "grp_test",
    name: "测试分组",
    description: "仅用于测试的分组",
    createdAt: new Date("2024-01-01T00:00:00.000Z"),
    imageCount: 0,
  },
];

async function selectCustomProvider() {
  await waitFor(() => {
    expect(
      screen.getByRole("button", { name: /自定义外链/ })
    ).toBeTruthy();
  });

  fireEvent.click(screen.getByRole("button", { name: /自定义外链/ }));
}

function selectTestGroup() {
  const groupSelect = (screen.getAllByRole("combobox") as HTMLSelectElement[])
    .find((select) =>
      Array.from(select.options).some((opt) => opt.value === groups[0].id)
    );

  expect(groupSelect).toBeDefined();
  fireEvent.change(groupSelect as HTMLSelectElement, {
    target: { value: groups[0].id },
  });
}

describe("ImageUpload 自定义外链导入 - 前后端联动", () => {
  const originalFetch = global.fetch as typeof fetch | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    // 还原全局 fetch，避免影响其他测试
    global.fetch = originalFetch as any;
  });

  it("TXT 模式下点击“导入 URL”会向后端发送正确 payload 并处理成功结果", async () => {
    const urlsText = [
      "https://example.com/image1.jpg",
      "https://example.com/image2.png",
    ].join("\n");

    const providersResponse = {
      data: {
        providers: [
          {
            id: "cloudinary",
            name: "Cloudinary",
            description: "Cloudinary",
            isAvailable: true,
            features: [],
          },
          {
            id: "custom",
            name: "自定义外链",
            description: "自定义外链",
            isAvailable: true,
            features: [],
          },
        ],
      },
    };

    const importResult: ImageUrlImportResponse = {
      total: 2,
      success: 2,
      failed: 0,
      errors: [],
    };

    const fetchMock = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();

        if (url === "/api/admin/storage/providers") {
          return createJsonResponse(providersResponse);
        }

        if (url === "/api/admin/swarm/config") {
          return createSwarmConfigResponse();
        }

        if (url === "/api/admin/images/import-urls") {
          const body =
            init && typeof init.body === "string"
              ? JSON.parse(init.body)
              : null;

          expect(body).toEqual({
            provider: "custom",
            groupId: groups[0].id,
            mode: "txt",
            content: urlsText,
          });

          return createJsonResponse({ data: importResult });
        }

        throw new Error(`Unexpected fetch url: ${url}`);
      }
    ) as jest.Mock;

    global.fetch = fetchMock as any;

    const onUploadSuccess = jest.fn();

    render(<ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />);

    await selectCustomProvider();
    selectTestGroup();

    // 填写 TXT 内容
    const txtPlaceholder: string =
      translations.adminImages.urlImportTxtPlaceholder;
    const textarea = screen.getByPlaceholderText(
      txtPlaceholder
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: urlsText } });

    // 点击“导入 URL”按钮
    const importButtonLabel: string = translations.adminImages.urlImportButton;
    const importButton = screen.getByRole("button", {
      name: importButtonLabel,
    });
    fireEvent.click(importButton);

    // 等待导入请求发送
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/images/import-urls",
        expect.objectContaining({
          method: "POST",
        })
      );
    });

    // 成功 toast 被调用
    expect(successMock).toHaveBeenCalledTimes(1);
    // onUploadSuccess 回调被调用
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
  });

  it("JSON 模式下携带 width/height 时会透传给后端", async () => {
    const jsonText =
      '[{"url":"https://example.com/image1.jpg","width":800,"height":600}]';

    const providersResponse = {
      data: {
        providers: [
          {
            id: "cloudinary",
            name: "Cloudinary",
            description: "Cloudinary",
            isAvailable: true,
            features: [],
          },
          {
            id: "custom",
            name: "自定义外链",
            description: "自定义外链",
            isAvailable: true,
            features: [],
          },
        ],
      },
    };

    const importResult: ImageUrlImportResponse = {
      total: 1,
      success: 1,
      failed: 0,
      errors: [],
    };

    const fetchMock = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();

        if (url === "/api/admin/storage/providers") {
          return createJsonResponse(providersResponse);
        }

        if (url === "/api/admin/swarm/config") {
          return createSwarmConfigResponse();
        }

        if (url === "/api/admin/images/import-urls") {
          const body =
            init && typeof init.body === "string"
              ? JSON.parse(init.body)
              : null;

          expect(body).toEqual({
            provider: "custom",
            groupId: groups[0].id,
            mode: "json",
            content: jsonText,
          });

          return createJsonResponse({ data: importResult });
        }

        throw new Error(`Unexpected fetch url: ${url}`);
      }
    ) as jest.Mock;

    global.fetch = fetchMock as any;

    const onUploadSuccess = jest.fn();

    render(<ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />);

    await selectCustomProvider();
    selectTestGroup();

    // 切换到 JSON 模式
    const jsonModeBtn = screen.getByRole("button", {
      name: translations.adminImages.urlImportModeJson,
    });
    fireEvent.click(jsonModeBtn);

    // 填写 JSON 内容
    const jsonPlaceholder: string = translations.adminImages.urlImportJsonPlaceholder;
    const textarea = screen.getByPlaceholderText(
      jsonPlaceholder
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: jsonText } });

    // 点击“导入 URL”按钮
    const importButtonLabel: string = translations.adminImages.urlImportButton;
    const importButton = screen.getByRole("button", {
      name: importButtonLabel,
    });
    fireEvent.click(importButton);

    // 等待导入请求发送
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/images/import-urls",
        expect.objectContaining({
          method: "POST",
        })
      );
    });

    expect(successMock).toHaveBeenCalledTimes(1);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
  });

  it("后端返回错误时会展示错误 toast 并不会调用 onUploadSuccess", async () => {
    const urlsText = "https://example.com/image1.jpg";
    const serverErrorMessage = "模拟导入失败";

    const providersResponse = {
      data: {
        providers: [
          {
            id: "cloudinary",
            name: "Cloudinary",
            description: "Cloudinary",
            isAvailable: true,
            features: [],
          },
          {
            id: "custom",
            name: "自定义外链",
            description: "自定义外链",
            isAvailable: true,
            features: [],
          },
        ],
      },
    };

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(providersResponse);
      }

      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }

      if (url === "/api/admin/images/import-urls") {
        return createJsonResponse(
          { error: { message: serverErrorMessage } },
          false,
          400
        );
      }

      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;

    const onUploadSuccess = jest.fn();

    render(<ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />);

    await selectCustomProvider();

    // 填写 TXT 内容
    const txtPlaceholder: string =
      translations.adminImages.urlImportTxtPlaceholder;
    const textarea = screen.getByPlaceholderText(
      txtPlaceholder
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: urlsText } });

    // 点击“导入 URL”按钮
    const importButtonLabel: string = translations.adminImages.urlImportButton;
    const importButton = screen.getByRole("button", {
      name: importButtonLabel,
    });
    fireEvent.click(importButton);

    // 应该调用错误 toast
    await waitFor(() => {
      expect(errorMock).toHaveBeenCalled();
    });

    const lastErrorCall = errorMock.mock.calls[errorMock.mock.calls.length - 1];
    expect(lastErrorCall[1]).toBe(serverErrorMessage);

    // onUploadSuccess 不会被调用
    expect(onUploadSuccess).not.toHaveBeenCalled();
  });
});

describe("ImageUpload 批量文件上传稳定性与重试保护", () => {
  const originalFetch = global.fetch as typeof fetch | undefined;

  const defaultProvidersResponse = {
    data: {
      providers: [
        {
          id: "cloudinary",
          name: "Cloudinary",
          description: "Cloudinary",
          isAvailable: true,
          features: [],
        },
      ],
    },
  };

  function createMockImageResponse(name: string, index: number): Response {
    return createJsonResponse({
      data: {
        image: {
          id: `img_${index}`,
          cloudinaryId: `cid_${index}`,
          publicId: `pid_${index}`,
          url: `https://example.com/${name}`,
          secureUrl: `https://example.com/${name}`,
          filename: name,
          format: "png",
          width: 100,
          height: 100,
          bytes: 128,
          uploadedAt: new Date().toISOString(),
          tags: [],
        },
      },
    });
  }

  function createImageFile(name: string): File {
    return new File(["fake-png-bytes"], name, { type: "image/png" });
  }

  function selectFiles(container: HTMLElement, files: File[]) {
    const fileInput = container.querySelector('input[type="file"][multiple]') as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput as HTMLInputElement, {
      target: { files },
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch as any;
  });

  it("批量上传多张图片成功时，onUploadSuccess 仅按批次调用一次", async () => {
    let uploadCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        uploadCalls += 1;
        return createMockImageResponse(`pic-${uploadCalls}.png`, uploadCalls);
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;
    const onUploadSuccess = jest.fn();

    const { container } = render(
      <ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />
    );

    selectFiles(container, [
      createImageFile("a.png"),
      createImageFile("b.png"),
      createImageFile("c.png"),
      createImageFile("d.png"),
    ]);

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(successMock).toHaveBeenCalledTimes(1);
    });

    expect(uploadCalls).toBe(4);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
  });

  it("不可重试的 4xx 错误不触发网络重试且不二次包装错误信息", async () => {
    let uploadCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        uploadCalls += 1;
        return createJsonResponse(
          { error: { message: "不支持的文件格式" } },
          false,
          400
        );
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;
    const onUploadSuccess = jest.fn();

    const { container } = render(
      <ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />
    );

    selectFiles(container, [createImageFile("bad.png")]);

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(errorMock).toHaveBeenCalledTimes(1);
    });

    // 400 为不可重试错误：必须只请求一次
    expect(uploadCalls).toBe(1);
    expect(onUploadSuccess).not.toHaveBeenCalled();

    const expectedError = translations.adminImages.uploadFileFailed
      .replace("{name}", "bad.png")
      .replace("{message}", "不支持的文件格式");
    const errorEl = await screen.findByText(expectedError);
    expect(errorEl).toBeTruthy();
    // 确认未发生双层包装
    expect(errorEl.textContent?.match(/bad\.png/g)?.length).toBe(1);
  });

  it("遇到 429 响应时会读取 Retry-After 并在冷却后自动重试成功", async () => {
    let uploadCalls = 0;
    const callTimestamps: number[] = [];

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        uploadCalls += 1;
        callTimestamps.push(Date.now());
        if (uploadCalls === 1) {
          return {
            ok: false,
            status: 429,
            headers: {
              get: (name: string) => (name.toLowerCase() === "retry-after" ? "1" : null),
            },
            json: jest.fn().mockResolvedValue({ error: { message: "Too Many Requests" } }),
          } as unknown as Response;
        }
        return createMockImageResponse("rate-limited.png", 1);
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;
    const onUploadSuccess = jest.fn();

    const { container } = render(
      <ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />
    );

    selectFiles(container, [createImageFile("rate-limited.png")]);

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    await waitFor(
      () => {
        expect(successMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 5000 }
    );

    expect(uploadCalls).toBe(2);
    expect(callTimestamps[1] - callTimestamps[0]).toBeGreaterThanOrEqual(850);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
  });

  it("上传请求挂起时点击取消按钮立即中止并恢复 UI 状态", async () => {
    let aborted = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;

    const { container } = render(<ImageUpload groups={groups} />);
    selectFiles(container, [createImageFile("hang.png")]);

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    // 上传中应出现取消按钮
    const cancelBtn = await screen.findByRole("button", {
      name: translations.common.cancel,
    });
    fireEvent.click(cancelBtn);

    // 取消后应中止请求并恢复为非上传态，允许重新开始上传
    await waitFor(() => {
      expect(aborted).toBe(true);
      expect(
        screen.queryByRole("button", { name: translations.common.cancel })
      ).toBeNull();
    });

    const restartBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    }) as HTMLButtonElement;
    expect(restartBtn.disabled).toBe(false);
  });

  it("请求超时后会自动终止并恢复重试按钮，避免永久卡死", async () => {
    let uploadCalls = 0;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        uploadCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;

    // 缩短单次请求超时时间便于测试验证超时恢复路径
    const { container } = render(
      <ImageUpload groups={groups} requestTimeoutMs={30} />
    );
    selectFiles(container, [createImageFile("timeout.png")]);

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    // 经过初始尝试 + 重试超时后应退出上传态并启用单文件重试按钮
    await waitFor(
      () => {
        const retryBtn = screen.getByRole("button", {
          name: translations.adminImages.retry,
        }) as HTMLButtonElement;
        expect(retryBtn.disabled).toBe(false);
      },
      { timeout: 15000 }
    );

    expect(uploadCalls).toBe(4);
  }, 20000);

  it("自适应并发控制器：默认上限 5，429 降为 2，连续 5 次成功回升 +1 且不超过上限", async () => {
    const controller = new AdaptiveUploadConcurrencyController();
    expect(controller.getLimit()).toBe(UPLOAD_CONCURRENCY_CEILING);
    expect(UPLOAD_CONCURRENCY_CEILING).toBe(5);
    expect(UPLOAD_CONCURRENCY_RATE_LIMIT_FLOOR).toBe(2);
    expect(UPLOAD_CONCURRENCY_RAMP_UP_SUCCESSES).toBe(5);

    // 占满初始 5 槽位
    const initialEpochs = await Promise.all(
      Array.from({ length: 5 }, () => controller.acquire())
    );
    expect(controller.getInFlight()).toBe(5);

    // 触发 429：立即降为 2
    controller.onRateLimit();
    expect(controller.getLimit()).toBe(2);

    // 429 之前发出的请求成功（旧 epoch）不应推动并发回升
    for (const oldEpoch of initialEpochs) {
      controller.onSuccess(oldEpoch);
      controller.release();
    }
    expect(controller.getLimit()).toBe(2);
    expect(controller.getInFlight()).toBe(0);

    // 在限流后仅允许 2 个并发；第 3 个需等待
    const epoch1 = await controller.acquire();
    const epoch2 = await controller.acquire();
    let thirdAcquired = false;
    const thirdPromise = controller.acquire().then((epoch) => {
      thirdAcquired = true;
      return epoch;
    });
    await Promise.resolve();
    expect(thirdAcquired).toBe(false);

    // 模拟 4 次连续成功，仍保持 2
    for (let i = 0; i < 4; i++) {
      controller.onSuccess(epoch1);
    }
    expect(controller.getLimit()).toBe(2);
    expect(thirdAcquired).toBe(false);

    // 第 5 次连续成功：回升至 3，并立即唤醒第 3 个等待者
    controller.onSuccess(epoch2);
    expect(controller.getLimit()).toBe(3);
    const epoch3 = await thirdPromise;
    expect(thirdAcquired).toBe(true);
    expect(controller.getInFlight()).toBe(3);

    controller.release();
    controller.release();
    controller.release();

    // 再连续 5 次成功 -> 4，再 5 次 -> 5，再 5 次仍不超过上限 5
    for (let i = 0; i < 5; i++) controller.onSuccess(epoch3);
    expect(controller.getLimit()).toBe(4);
    for (let i = 0; i < 5; i++) controller.onSuccess(epoch3);
    expect(controller.getLimit()).toBe(5);
    for (let i = 0; i < 10; i++) controller.onSuccess(epoch3);
    expect(controller.getLimit()).toBe(5);

    // 再次 429 立即回到 2，且排队中的 acquire 响应 AbortSignal
    controller.onRateLimit();
    expect(controller.getLimit()).toBe(2);
    await controller.acquire();
    await controller.acquire();
    const abortCtrl = new AbortController();
    const abortedAcquire = controller.acquire(abortCtrl.signal);
    abortCtrl.abort();
    await expect(abortedAcquire).rejects.toMatchObject({ name: "UploadCancelledError" });
    controller.release();
    controller.release();
  });

  it("批量上传达到默认并发上限 5，遇 429 后降为 2 并在连续 5 次成功后回升至 3", async () => {
    const TOTAL_FILES = 12;
    let totalUploadRequests = 0;
    let inFlight = 0;
    let peakBeforeRateLimit = 0;
    let rateLimitTriggeredAt = 0;
    let postRateLimitSuccesses = 0;
    let postRateLimitPhasePeak = 0;
    let afterRampUpPeak = 0;
    let rampUpReached = false;

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/admin/storage/providers") {
        return createJsonResponse(defaultProvidersResponse);
      }
      if (url === "/api/admin/swarm/config") {
        return createSwarmConfigResponse();
      }
      if (url === "/api/admin/images") {
        totalUploadRequests += 1;
        const callSeq = totalUploadRequests;
        const startedAfterRateLimit = rateLimitTriggeredAt > 0 && Date.now() >= rateLimitTriggeredAt;

        inFlight += 1;
        if (rateLimitTriggeredAt === 0) {
          peakBeforeRateLimit = Math.max(peakBeforeRateLimit, inFlight);
        } else if (startedAfterRateLimit) {
          if (!rampUpReached) {
            postRateLimitPhasePeak = Math.max(postRateLimitPhasePeak, inFlight);
          } else {
            afterRampUpPeak = Math.max(afterRampUpPeak, inFlight);
          }
        }

        // 稍微延迟以稳定观察并发度
        await new Promise((resolve) => setTimeout(resolve, 40));

        // 第 1 个请求返回 429（携带 Retry-After: 1），此时初始 5 并发已建立
        if (callSeq === 1) {
          rateLimitTriggeredAt = Date.now() + 900;
          inFlight -= 1;
          return {
            ok: false,
            status: 429,
            headers: {
              get: (name: string) => (name.toLowerCase() === "retry-after" ? "1" : null),
            },
            json: jest.fn().mockResolvedValue({ error: { message: "Too Many Requests" } }),
          } as unknown as Response;
        }

        inFlight -= 1;
        if (startedAfterRateLimit) {
          postRateLimitSuccesses += 1;
          if (postRateLimitSuccesses >= 5) {
            rampUpReached = true;
          }
        }
        return createMockImageResponse(`adaptive-${callSeq}.png`, callSeq);
      }
      throw new Error(`Unexpected fetch url: ${url}`);
    }) as jest.Mock;

    global.fetch = fetchMock as any;
    const onUploadSuccess = jest.fn();

    const { container } = render(
      <ImageUpload groups={groups} onUploadSuccess={onUploadSuccess} />
    );

    selectFiles(
      container,
      Array.from({ length: TOTAL_FILES }, (_, i) => createImageFile(`batch-${i + 1}.png`))
    );

    const startBtn = screen.getByRole("button", {
      name: new RegExp(translations.adminUi.startUpload),
    });
    fireEvent.click(startBtn);

    await waitFor(
      () => {
        expect(successMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );

    // 初始并发可达到上限 5（高于旧版硬编码 3）
    expect(peakBeforeRateLimit).toBe(5);
    // 429 冷却后并发严格降至 2
    expect(postRateLimitPhasePeak).toBeLessThanOrEqual(2);
    expect(postRateLimitPhasePeak).toBeGreaterThanOrEqual(1);
    // 连续 5 次 post-429 成功后回升至 3
    expect(rampUpReached).toBe(true);
    expect(afterRampUpPeak).toBe(3);
    // 12 个文件 + 1 次 429 重试 = 13 次请求，批次回调仅 1 次
    expect(totalUploadRequests).toBe(TOTAL_FILES + 1);
    expect(onUploadSuccess).toHaveBeenCalledTimes(1);
  }, 15000);
});
