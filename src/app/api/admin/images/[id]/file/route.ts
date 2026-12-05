/**
 * Admin 图片文件代理（同源下载/预览）
 * 主要用于解决 tgState / Telegram 等跨域资源在浏览器侧 fetch 失败（CORS/鉴权/过期链接）的问题。
 *
 * GET /api/admin/images/:id/file?disposition=attachment|inline
 */
import { NextRequest } from 'next/server';
import { withAdminAuth } from '@/lib/auth';
import { withSecurity } from '@/lib/security';
import { withErrorHandler } from '@/lib/error-handler';
import { IdSchema } from '@/types/schemas';
import { serveAdminImageFileFromOwner } from '@/lib/admin-image-file-service';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;
export const runtime = 'nodejs';

async function getAdminImageFile(
  request: NextRequest,
  { params }: { params: { id: string } }
): Promise<Response> {
  const imageId = IdSchema.parse(params.id);
  return serveAdminImageFileFromOwner(request, imageId);
}

export const GET = withErrorHandler(
  withSecurity({
    rateLimit: 'admin',
    allowedMethods: ['GET'],
    enableAccessLog: false,
  })(withAdminAuth(getAdminImageFile))
);
