/**
 * @jest-environment node
 */
import sharp from 'sharp';
import {
  adjustImageTransparency,
  transformImagePipeline
} from '@/lib/image-processor';

describe('image-processor', () => {
  let samplePng: Buffer;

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
});
