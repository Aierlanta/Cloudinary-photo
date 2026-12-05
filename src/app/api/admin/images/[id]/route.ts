/**
 * 单个图片管理API端点
 * DELETE /api/admin/images/[id] - 删除指定图片
 * PATCH /api/admin/images/[id] - 更新指定图片信息
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { databaseService } from '@/lib/database';
import { CloudinaryService } from '@/lib/cloudinary';
import { withAdminAuth } from '@/lib/auth';
import { withSecurity } from '@/lib/security';
import { withErrorHandler } from '@/lib/error-handler';
import { isStorageEnabled, StorageProvider } from '@/lib/storage';
import { AppError, ErrorType } from '@/types/errors';
import { IdSchema } from '@/types/schemas';
import { APIResponse, ImageDeleteResponse } from '@/types/api';

// 强制动态渲染
export const dynamic = 'force-dynamic';

const ImagePatchRequestSchema = z.object({
  groupId: z.string().nullable().optional(),
  tags: z.array(z.string().max(50)).max(20).optional()
});

/**
 * DELETE /api/admin/images/[id]
 * 删除指定图片
 */
async function deleteImageHandler(
  _request: NextRequest,
  { params }: { params: { id: string } }
): Promise<Response> {
  // 验证图片ID
  const imageId = IdSchema.parse(params.id);

  // 获取图片信息
  const image = await databaseService.getImage(imageId);
  if (!image) {
    throw new AppError(
      ErrorType.NOT_FOUND,
      `图片 ${imageId} 不存在`,
      404
    );
  }

  // 根据存储提供商删除图片（延迟获取 CloudinaryService 并检查是否已启用）
  if (image.primaryProvider === 'cloudinary' && isStorageEnabled(StorageProvider.CLOUDINARY)) {
    try {
      const cloudinaryService = CloudinaryService.getInstance();
      await cloudinaryService.deleteImage(image.publicId);
      console.log('图片删除成功:', image.publicId);
    } catch (error) {
      console.warn('从Cloudinary删除图片失败，继续删除数据库记录:', error);
      // 即使Cloudinary删除失败，也继续删除数据库记录
    }
  } else if (image.primaryProvider === 'tgstate') {
    // tgState 图片不需要主动删除，只删除数据库记录
    console.log('tgState 图片，仅删除数据库记录:', image.publicId);
  }

  // 从数据库删除图片记录
  await databaseService.deleteImage(imageId);

  const response: APIResponse<ImageDeleteResponse> = {
    success: true,
    data: {
      message: '图片删除成功',
      deletedId: imageId
    },
    timestamp: new Date()
  };

  return NextResponse.json(response);
}

/**
 * PATCH /api/admin/images/[id]
 * 更新指定图片的信息
 */
async function patchImageHandler(
  request: NextRequest,
  { params }: { params: { id: string } }
): Promise<Response> {
  // 验证图片ID
  const imageId = IdSchema.parse(params.id);

  // 解析并校验请求体
  const body = await request.json();
  const parsed = ImagePatchRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(
      ErrorType.VALIDATION_ERROR,
      parsed.error.issues[0]?.message || '请求参数无效',
      400,
      { issues: parsed.error.issues }
    );
  }

  const updates = {
    groupId: parsed.data.groupId === null ? undefined : parsed.data.groupId,
    tags: parsed.data.tags
  };

  // 获取图片信息
  const image = await databaseService.getImage(imageId);
  if (!image) {
    throw new AppError(
      ErrorType.NOT_FOUND,
      `图片 ${imageId} 不存在`,
      404
    );
  }

  // 如果指定了分组，验证分组是否存在
  if (updates.groupId) {
    const group = await databaseService.getGroup(updates.groupId);
    if (!group) {
      throw new AppError(
        ErrorType.VALIDATION_ERROR,
        `分组 ${updates.groupId} 不存在`,
        400
      );
    }
  }

  // 更新图片信息（保留 null 清空分组语义）
  const updatedImage = await databaseService.updateImage(imageId, {
    groupId: parsed.data.groupId as string | undefined,
    tags: parsed.data.tags
  });

  const response: APIResponse = {
    success: true,
    data: {
      image: updatedImage,
      message: '图片更新成功'
    },
    timestamp: new Date()
  };

  return NextResponse.json(response);
}

export const DELETE = withErrorHandler(
  withSecurity({
    rateLimit: 'admin',
    allowedMethods: ['DELETE'],
    enableAccessLog: false
  })(withAdminAuth(deleteImageHandler))
);

export const PATCH = withErrorHandler(
  withSecurity({
    rateLimit: 'admin',
    allowedMethods: ['PATCH'],
    allowedContentTypes: ['application/json'],
    maxRequestSize: 1024 * 1024,
    enableAccessLog: false
  })(withAdminAuth(patchImageHandler))
);