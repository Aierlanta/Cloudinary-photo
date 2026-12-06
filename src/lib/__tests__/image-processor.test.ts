/**
 * @jest-environment node
 */
import sharp from 'sharp';
import {
  adjustImageTransparency,
  convertImageOutput,
  detectBufferOutputFormat,
  transformImagePipeline
} from '@/lib/image-processor';

describe('image-processor', () => {
  let samplePng: Buffer;
  let sampleWebp: Buffer;

  beforeAll(async () => {
    samplePng = await sharp({
      create: {
        width: 40,
        height: 20,
        channels: 4,
        background: { r: 220, g: 50, b: 30, alpha: 1 }
      }
    })
      .png()
      .toBuffer();
    sampleWebp = await sharp(samplePng).webp({ quality: 85 }).toBuffer();
  });

  it('transformImagePipeline performs resize + transparency + webp output in a single pass', async () => {
    const result = await transformImagePipeline(samplePng, {
      transparency: { opacity: 0.5, bgColor: '#ffffff' },
      width: 20,
      height: 10,
      fit: 'cover',
      format: 'webp',
      quality: 80
    });

    expect(result.mimeType).toBe('image/webp');
    const meta = await sharp(result.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(10);
  });

  it('transformImagePipeline returns original buffer untouched when no transform is requested', async () => {
    const result = await transformImagePipeline(samplePng, {
      fallbackMimeType: 'image/png'
    });
    expect(result.buffer).toBe(samplePng);
    expect(result.mimeType).toBe('image/png');
  });

  it('adjustImageTransparency composites using raw RGBA without intermediate PNG encoding', async () => {
    const result = await adjustImageTransparency(samplePng, {
      opacity: 0.5,
      bgColor: 'white'
    });

    expect(result.mimeType).toBe('image/jpeg');
    const meta = await sharp(result.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(20);
  });

  it('detectBufferOutputFormat identifies webp, png, jpeg, and gif magic bytes', () => {
    expect(detectBufferOutputFormat(sampleWebp)).toBe('webp');
    expect(detectBufferOutputFormat(samplePng)).toBe('png');
    expect(detectBufferOutputFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(detectBufferOutputFormat(Buffer.from('GIF89a1234'))).toBe('gif');
    expect(detectBufferOutputFormat(Buffer.from('not-an-image'))).toBeNull();
  });

  it('transformImagePipeline and convertImageOutput pass through matching WebP buffer without re-encoding', async () => {
    const pipelineResult = await transformImagePipeline(sampleWebp, {
      format: 'webp',
      fallbackMimeType: 'image/webp'
    });
    expect(pipelineResult.buffer).toBe(sampleWebp);
    expect(pipelineResult.mimeType).toBe('image/webp');

    const convertResult = await convertImageOutput(sampleWebp, {
      format: 'webp'
    });
    expect(convertResult.buffer).toBe(sampleWebp);
    expect(convertResult.mimeType).toBe('image/webp');
  });

  it('transformImagePipeline still re-encodes matching WebP when explicit quality or resize is requested', async () => {
    const qualityResult = await transformImagePipeline(sampleWebp, {
      format: 'webp',
      quality: 50,
      fallbackMimeType: 'image/webp'
    });
    expect(qualityResult.buffer).not.toBe(sampleWebp);
    expect(qualityResult.mimeType).toBe('image/webp');

    const resizeResult = await transformImagePipeline(sampleWebp, {
      format: 'webp',
      width: 16,
      fallbackMimeType: 'image/webp'
    });
    expect(resizeResult.buffer).not.toBe(sampleWebp);
    const meta = await sharp(resizeResult.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(16);
  });
});
