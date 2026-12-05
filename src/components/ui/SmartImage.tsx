"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { Image as ImageIcon } from "lucide-react";
import { OrnateIcon } from "./ornate-icon";

interface SmartImageProps {
  src: string;
  alt: string;
  fill?: boolean;
  className?: string;
  onClick?: () => void;
  onLoad?: () => void;
  onError?: () => void;
  sizes?: string;
  width?: number;
  height?: number;
  priority?: boolean;
}

/**
 * 智能图片组件
 * 自动检测图片源类型并选择合适的渲染方式
 * - Cloudinary 图片使用 Next.js Image 组件
 * - tgState 图片使用普通 img 标签（因为是重定向链接）
 */
export default function SmartImage({
  src,
  alt,
  fill = false,
  className = "",
  onClick,
  onLoad,
  onError,
  sizes,
  width,
  height,
  priority = false,
}: SmartImageProps) {
  const [isLoaded, setIsLoaded] = useState(false);
  const [useNativeImage, setUseNativeImage] = useState(() => shouldUseNativeImage(src));
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setIsLoaded(false);
    setHasError(false);
    setUseNativeImage(shouldUseNativeImage(src));
  }, [src]);

  const handleLoad = () => {
    setIsLoaded(true);
    setHasError(false);
    onLoad?.();
  };

  const handleOptimizedError = () => {
    if (!useNativeImage) {
      // 如果 Next.js Image 加载失败，回退到原生 img
      setUseNativeImage(true);
      setIsLoaded(false);
    } else {
      setHasError(true);
      setIsLoaded(true); // 停止加载动画，显示错误或空白
      onError?.();
    }
  };

  const handleNativeError = () => {
    if (!useNativeImage) {
      setUseNativeImage(true);
    } else {
      setHasError(true);
      setIsLoaded(true); // 停止加载动画，显示错误或空白
      onError?.();
    }
  };

  const hasObjectFitClass = /\bobject-(?:contain|cover|fill|none|scale-down)\b/.test(className);
  const sharedClassName = `${className} transition-opacity duration-300 ${
    isLoaded && !hasError ? "opacity-100" : "opacity-0"
  } ${onClick ? "cursor-pointer" : ""}`;

  return (
    <>
      {!isLoaded && !hasError && (
        <div className="absolute inset-0 bg-gray-200 dark:bg-gray-700 animate-pulse flex items-center justify-center">
          <OrnateIcon icon={ImageIcon} tone="lavender" size="md" surface="light" />
        </div>
      )}
      {useNativeImage ? (
        (() => {
          const resolvedWidth = width ? `${width}px` : "100%";
          const resolvedHeight = height ? `${height}px` : "100%";
          const nativeStyle = fill
            ? {
                width: "100%",
                height: "100%",
                ...(hasObjectFitClass ? {} : { objectFit: "cover" as const }),
              }
            : {
                width: resolvedWidth,
                height: resolvedHeight,
                ...(hasObjectFitClass ? {} : { objectFit: "cover" as const }),
              };
          return (
        <img
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          className={sharedClassName}
          loading={priority ? "eager" : "lazy"}
          decoding="async"
          onClick={onClick}
          onLoad={handleLoad}
          onError={handleNativeError}
          style={nativeStyle}
        />
          );
        })()
      ) : (
        <Image
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          fill={fill}
          width={!fill ? width : undefined}
          height={!fill ? height : undefined}
          className={sharedClassName}
          onClick={onClick}
          onLoad={handleLoad}
          onError={handleOptimizedError}
          sizes={sizes || "100vw"}
          priority={priority}
        />
      )}
    </>
  );
}

function shouldUseNativeImage(src: string): boolean {
  if (!src) {
    return true;
  }

  if (src.startsWith("/_next/image") || src.startsWith("blob:") || src.startsWith("data:")) {
    return true;
  }

  try {
    const parsedUrl = src.startsWith("http")
      ? new URL(src)
      : new URL(src, "http://localhost");
    const pathname = parsedUrl.pathname.toLowerCase();
    const hostname = parsedUrl.hostname.toLowerCase();

    if (
      pathname.startsWith("/api/delivery/resolve") ||
      pathname.startsWith("/api/telegram/image") ||
      pathname.startsWith("/api/tgstate-proxy") ||
      pathname.startsWith("/api/admin/images/") ||
      pathname.startsWith("/d/")
    ) {
      return true;
    }

    if (hostname === "api.telegram.org" || hostname.includes("tgstate")) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}
