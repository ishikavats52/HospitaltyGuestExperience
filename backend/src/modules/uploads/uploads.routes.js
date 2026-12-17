import { Router } from 'express';
import { ApiResponse } from '../../utils/apiResponse.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { ENV } from '../../config/env.js';
import {
  isS3Configured,
  buildObjectKey,
  buildViewUrl,
  uploadBufferToStorage,
  getSignedDownloadUrl,
  getSignedUploadUrl,
  readLocalUpload,
  validateSafeKey,
} from '../../config/s3.js';

const router = Router();

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MB decoded ceiling

/**
 * GET /api/v1/uploads/status
 * Reports S3 bucket readiness for diagnostics
 */
router.get('/status', authenticate, (req, res) => {
  return ApiResponse.success(res, 'Storage status retrieved', {
    s3Configured: isS3Configured(),
    bucket: ENV.AWS_S3_BUCKET || null,
    region: ENV.AWS_REGION || 'ap-south-1',
  });
});

/**
 * POST /api/v1/uploads/presign
 * Issues a direct-to-S3 pre-signed PUT URL for larger files (e.g. e-Aadhaar PDFs)
 */
router.post('/presign', authenticate, async (req, res, next) => {
  try {
    const { folder = 'general', fileName = 'upload.jpg', contentType = 'image/jpeg' } = req.body;
    const tenantId = req.user?.hotelId || req.user?.stayId || req.user?.id || 'shared';

    if (!isS3Configured()) {
      return ApiResponse.success(res, 'S3 bucket not configured; use direct endpoint upload', {
        mode: 'local',
        s3Configured: false,
      });
    }

    const key = buildObjectKey({ folder, tenantId, contentType, fileName });
    const uploadUrl = await getSignedUploadUrl({ key, contentType, expiresIn: 300 });
    const viewUrl = buildViewUrl(key);

    return ApiResponse.success(res, 'Pre-signed S3 upload URL generated', {
      mode: 's3',
      s3Configured: true,
      key,
      uploadUrl,
      url: viewUrl,
      viewUrl,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/uploads/base64
 * Accepts compressed base64 image/PDF payload and persists to S3 (with local disk fallback)
 */
router.post('/base64', authenticate, async (req, res, next) => {
  try {
    const { dataUrl, folder = 'general', fileName = 'asset' } = req.body;
    if (!dataUrl || typeof dataUrl !== 'string') {
      return ApiResponse.error(res, 'A valid dataUrl payload is required', 400);
    }

    const match = dataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
    if (!match) {
      return ApiResponse.error(res, 'Invalid base64 data URI format', 400);
    }

    const contentType = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], 'base64');

    if (buffer.length > MAX_UPLOAD_BYTES) {
      return ApiResponse.error(res, 'Uploaded file exceeds maximum 8 MB limit', 413);
    }

    const tenantId = req.user?.hotelId || req.user?.stayId || req.user?.id || 'shared';
    const key = buildObjectKey({ folder, tenantId, contentType, fileName });
    const stored = await uploadBufferToStorage({ buffer, key, contentType });

    return ApiResponse.success(res, 'File uploaded securely', stored, 201);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/uploads/view?key=...
 * Resolves uploaded media cleanly:
 * - Serves local fallback file if present
 * - Otherwise redirects (302) directly to a temporary signed S3 URL (works even with Block Public Access ON)
 */
router.get('/view', async (req, res, next) => {
  try {
    const safeKey = validateSafeKey(req.query.key);
    if (!safeKey) {
      return ApiResponse.error(res, 'Invalid media key', 400);
    }

    const localFile = readLocalUpload(safeKey);
    if (localFile) {
      res.setHeader('Content-Type', localFile.contentType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.sendFile(localFile.filePath);
    }

    if (isS3Configured()) {
      const signedUrl = await getSignedDownloadUrl(safeKey, 3600);
      if (signedUrl) {
        return res.redirect(302, signedUrl);
      }
    }

    return ApiResponse.error(res, 'Media asset not found', 404);
  } catch (err) {
    next(err);
  }
});

export default router;
