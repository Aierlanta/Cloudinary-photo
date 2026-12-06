/**
 * 图片处理工具
 * 提供图片透明度调整等功能
 */

import sharp from 'sharp';
import { logger } from './logger';

/**
 * 透明度处理选项
 */
export interface TransparencyOptions {
  /** 透明度值 (0-1.0)，0表示完全透明，1表示完全不透明 */
  opacity: number;
  /** 背景颜色 */
  bgColor: string;
}

export type OutputFormat = 'jpeg' | 'png' | 'webp' | 'gif';
export type ResizeFit = 'cover' | 'contain';

export const OUTPUT_MIME_MAP: Record<OutputFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif'
};

/**
 * 颜色预设
 */
const COLOR_PRESETS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
};

/**
 * 解析背景颜色
 * 支持预设名称（white, black）和十六进制颜色值
 */
function parseBackgroundColor(color: string): string {
  const normalizedColor = color.toLowerCase().trim();
  
  // 检查是否是预设颜色
  if (COLOR_PRESETS[normalizedColor]) {
    return COLOR_PRESETS[normalizedColor];
  }
  
  // 处理十六进制颜色（添加 # 如果缺失）
  if (/^[0-9a-f]{6}$/i.test(normalizedColor)) {
    return `#${normalizedColor}`;
  }
  
  if (/^#[0-9a-f]{6}$/i.test(normalizedColor)) {
    return normalizedColor;
  }
  
  // 默认返回白色
  logger.warn('无效的背景颜色，使用默认白色', { color });
  return COLOR_PRESETS.white;
}

/**
 * 调整图片透明度
 * 将图片与指定背景颜色合成，并应用透明度
 * 
 * @param imageBuffer 原始图片数据
 * @param options 透明度选项
 * @returns 处理后的图片数据和MIME类型
 */
export async function adjustImageTransparency(
  imageBuffer: Buffer,
  options: TransparencyOptions
): Promise<{ buffer: Buffer; mimeType: string }> {
  try {
    const { opacity, bgColor } = options;
    
    // 验证透明度值
    const clampedOpacity = Math.max(0, Math.min(1, opacity));
    if (clampedOpacity !== opacity) {
      logger.warn('透明度值超出范围，已限制在 0-1 之间', { 
        original: opacity, 
        clamped: clampedOpacity 
      });
    }
    
    // 解析背景颜色
    const backgroundColor = parseBackgroundColor(bgColor);
    
    logger.info('开始处理图片透明度', {
      type: 'image_processing',
      opacity: clampedOpacity,
      bgColor: backgroundColor
    });
    
    // 将原图应用透明度并输出为 raw RGBA，避免无损 PNG 编解码开销与临时内存峰值
    const { data: foregroundRaw, info: foregroundInfo } = await sharp(imageBuffer)
      .ensureAlpha()
      .composite([{
        input: Buffer.from([255, 255, 255, Math.round(clampedOpacity * 255)]),
        raw: {
          width: 1,
          height: 1,
          channels: 4
        },
        tile: true,
        blend: 'dest-in'
      }])
      .raw()
      .toBuffer({ resolveWithObject: true });

    // 合成背景和前景，输出为JPEG格式
    const result = await sharp({
      create: {
        width: foregroundInfo.width,
        height: foregroundInfo.height,
        channels: 4,
        background: backgroundColor
      }
    })
      .composite([{
        input: foregroundRaw,
        raw: {
          width: foregroundInfo.width,
          height: foregroundInfo.height,
          channels: foregroundInfo.channels
        },
        blend: 'over'
      }])
      .flatten() // 展平图层，移除Alpha通道
      .jpeg({ quality: 90 }) // 输出为JPEG，质量90
      .toBuffer();
    
    logger.info('图片透明度处理完成', {
      type: 'image_processing',
      originalSize: imageBuffer.length,
      processedSize: result.length,
      opacity: clampedOpacity,
      bgColor: backgroundColor
    });
    
    return {
      buffer: result,
      mimeType: 'image/jpeg'
    };
  } catch (error) {
    logger.error('图片透明度处理失败', error as Error, {
      type: 'image_processing',
      options
    });
    throw error;
  }
}

/**
 * 解析透明度参数
 * 
 * @param opacityStr 透明度字符串（0-1.0）
 * @param bgColorStr 背景颜色字符串
 * @returns 解析后的透明度选项，如果参数无效则返回 null
 */
export function parseTransparencyParams(
  opacityStr?: string,
  bgColorStr?: string
): TransparencyOptions | null {
  // 如果没有提供任何参数，返回 null（不处理）
  if (!opacityStr && !bgColorStr) {
    return null;
  }
  
  // 解析透明度
  let opacity = 1.0; // 默认完全不透明
  if (opacityStr) {
    const parsed = parseFloat(opacityStr);
    if (isNaN(parsed) || parsed < 0 || parsed > 1) {
      logger.warn('无效的透明度参数', { opacity: opacityStr });
      return null;
    }
    opacity = parsed;
  }
  
  // 解析背景颜色，默认白色
  const bgColor = bgColorStr || 'white';
  
  return {
    opacity,
    bgColor
  };
}

function clampQuality(value?: number): number | undefined {
  if (typeof value === 'undefined' || Number.isNaN(value)) {
    return undefined;
  }
  return Math.max(1, Math.min(100, Math.round(value)));
}

type SharpInstance = ReturnType<typeof sharp>;

function applyOutputFormat(
  sharpInstance: SharpInstance,
  format: OutputFormat,
  quality?: number
): SharpInstance {
  const clampedQuality = clampQuality(quality);

  switch (format) {
    case 'jpeg':
      return sharpInstance.jpeg({
        quality: clampedQuality ?? 90,
        mozjpeg: true,
        chromaSubsampling: '4:4:4'
      });
    case 'png': {
      const compressionLevel =
        typeof clampedQuality === 'number'
          ? Math.max(0, Math.min(9, Math.round((100 - clampedQuality) / 11)))
          : 6;
      return sharpInstance.png({
        compressionLevel,
        palette: true
      });
    }
    case 'webp':
      return sharpInstance.webp({
        quality: clampedQuality ?? 85,
        smartSubsample: true
      });
    case 'gif':
      return sharpInstance.gif({
        reoptimise: true
      });
    default:
      throw new Error(`Unsupported output format: ${format}`);
  }
}

/**
 * 通过文件头魔数快速识别常见图片格式（零 Sharp 解码开销）
 */
export function detectBufferOutputFormat(buffer: Buffer): OutputFormat | null {
  if (!buffer || buffer.length < 3) {
    return null;
  }
  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'webp';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }
  // GIF: GIF87a / GIF89a
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'gif';
  }
  return null;
}

/**
 * 调整输出图片的格式与质量
 */
export async function convertImageOutput(
  imageBuffer: Buffer,
  options: { format: OutputFormat; quality?: number }
): Promise<{ buffer: Buffer; mimeType: string }> {
  const { format, quality } = options;
  const clampedQuality = clampQuality(quality);
  if (typeof clampedQuality === 'undefined' && detectBufferOutputFormat(imageBuffer) === format) {
    return {
      buffer: imageBuffer,
      mimeType: OUTPUT_MIME_MAP[format]
    };
  }
  const buffer = await applyOutputFormat(sharp(imageBuffer), format, clampedQuality).toBuffer();
  return {
    buffer,
    mimeType: OUTPUT_MIME_MAP[format]
  };
}

export async function resizeImage(
  imageBuffer: Buffer,
  options: { width?: number; height?: number; fit?: ResizeFit }
): Promise<{ buffer: Buffer; mimeType?: string }> {
  const { width, height } = options;
  if (!width && !height) {
    return { buffer: imageBuffer, mimeType: undefined };
  }
  const fit = options.fit === 'contain' ? 'contain' : 'cover';
  const { data, info } = await sharp(imageBuffer)
    .resize({
      width,
      height,
      fit
    })
    .toBuffer({ resolveWithObject: true });

  const mimeType = info.format ? OUTPUT_MIME_MAP[info.format as OutputFormat] : undefined;
  return {
    buffer: data,
    mimeType
  };
}

export interface ImageTransformPipelineOptions {
  transparency?: TransparencyOptions | null;
  width?: number;
  height?: number;
  fit?: ResizeFit;
  format?: OutputFormat;
  quality?: number;
  fallbackMimeType?: string;
}

const MIME_TO_OUTPUT_FORMAT: Record<string, OutputFormat> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

/**
 * 单次管线完成 resize -> transparency 合成 -> 最终格式/质量编码，
 * 避免多段 decode/encode（以及中间无损 PNG）带来的 CPU/RAM 峰值与二次有损压缩。
 */
export async function transformImagePipeline(
  imageBuffer: Buffer,
  options: ImageTransformPipelineOptions
): Promise<{ buffer: Buffer; mimeType: string }> {
  const { transparency, width, height, fit, format, quality, fallbackMimeType } = options;
  const clampedQuality = clampQuality(quality);
  const needsResize = Boolean(width || height);
  const needsEncode = Boolean(format || typeof clampedQuality !== 'undefined');

  if (!transparency && !needsResize && !needsEncode) {
    return {
      buffer: imageBuffer,
      mimeType: fallbackMimeType || 'image/jpeg'
    };
  }

  // 源图魔数已与目标格式一致且无需缩放/透明度/显式重设质量时，零 CPU 原样直通
  if (
    !transparency &&
    !needsResize &&
    typeof clampedQuality === 'undefined' &&
    format &&
    detectBufferOutputFormat(imageBuffer) === format
  ) {
    return {
      buffer: imageBuffer,
      mimeType: OUTPUT_MIME_MAP[format]
    };
  }

  const resizeFit = fit === 'contain' ? 'contain' : 'cover';

  if (transparency) {
    const clampedOpacity = Math.max(0, Math.min(1, transparency.opacity));
    const backgroundColor = parseBackgroundColor(transparency.bgColor);

    let fgPipeline = sharp(imageBuffer);
    if (needsResize) {
      fgPipeline = fgPipeline.resize({ width, height, fit: resizeFit });
    }

    const { data: fgRaw, info: fgInfo } = await fgPipeline
      .ensureAlpha()
      .composite([{
        input: Buffer.from([255, 255, 255, Math.round(clampedOpacity * 255)]),
        raw: { width: 1, height: 1, channels: 4 },
        tile: true,
        blend: 'dest-in'
      }])
      .raw()
      .toBuffer({ resolveWithObject: true });

    let composed = sharp({
      create: {
        width: fgInfo.width,
        height: fgInfo.height,
        channels: 4,
        background: backgroundColor
      }
    })
      .composite([{
        input: fgRaw,
        raw: {
          width: fgInfo.width,
          height: fgInfo.height,
          channels: fgInfo.channels
        },
        blend: 'over'
      }])
      .flatten();

    const targetFormat: OutputFormat = format ?? 'jpeg';
    composed = applyOutputFormat(composed, targetFormat, quality);
    const buffer = await composed.toBuffer();
    return {
      buffer,
      mimeType: OUTPUT_MIME_MAP[targetFormat]
    };
  }

  // 无透明度合成：单次 sharp 管线完成 resize + 编码
  let pipeline = sharp(imageBuffer);
  if (needsResize) {
    pipeline = pipeline.resize({ width, height, fit: resizeFit });
  }

  if (needsEncode) {
    const baseMime = (fallbackMimeType || '').toLowerCase();
    const targetFormat: OutputFormat = format ?? (MIME_TO_OUTPUT_FORMAT[baseMime] || 'jpeg');
    pipeline = applyOutputFormat(pipeline, targetFormat, quality);
    const buffer = await pipeline.toBuffer();
    return {
      buffer,
      mimeType: OUTPUT_MIME_MAP[targetFormat]
    };
  }

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  const mimeType = info.format
    ? (OUTPUT_MIME_MAP[info.format as OutputFormat] ?? fallbackMimeType ?? 'image/jpeg')
    : (fallbackMimeType ?? 'image/jpeg');
  return {
    buffer: data,
    mimeType
  };
}
