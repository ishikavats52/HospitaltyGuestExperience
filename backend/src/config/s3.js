import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ENV } from './env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_UPLOADS_DIR = path.resolve(__dirname, '../../data/uploads');

const s3Config = {
  region: ENV.AWS_REGION || 'ap-south-1',
};

if (ENV.AWS_ACCESS_KEY_ID && ENV.AWS_SECRET_ACCESS_KEY) {
  s3Config.credentials = {
    accessKeyId: ENV.AWS_ACCESS_KEY_ID,
    secretAccessKey: ENV.AWS_SECRET_ACCESS_KEY,
  };
}

export const s3Client = new S3Client(s3Config);

export function isS3Configured() {
  return Boolean(ENV.AWS_S3_BUCKET && ENV.AWS_S3_BUCKET.trim());
}

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
};

const EXT_TO_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
};

const ALLOWED_FOLDERS = new Set(['kyc', 'menu', 'rooms', 'general']);

export function sanitizeFolder(folder = 'general') {
  const clean = String(folder || 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return ALLOWED_FOLDERS.has(clean) ? clean : 'general';
}

export function buildObjectKey({ folder = 'general', tenantId = 'shared', contentType = 'image/jpeg', fileName = '' }) {
  const safeFolder = sanitizeFolder(folder);
  const safeTenant = String(tenantId || 'shared').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'shared';
  const extFromName = path.extname(fileName || '').replace('.', '').toLowerCase();
  const ext = MIME_TO_EXT[contentType] || (EXT_TO_MIME[extFromName] ? extFromName : 'jpg');
  const unique = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  return `${safeFolder}/${safeTenant}/${unique}.${ext}`;
}

export function buildViewUrl(key) {
  return `/api/v1/uploads/view?key=${encodeURIComponent(key)}`;
}

export function validateSafeKey(key) {
  if (!key || typeof key !== 'string') return null;
  const normalized = key.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.includes('..') || !/^[a-zA-Z0-9/_.-]+$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function writeLocalUpload(key, buffer) {
  const safeKey = validateSafeKey(key);
  if (!safeKey) throw new Error('Invalid upload key');
  const fullPath = path.resolve(LOCAL_UPLOADS_DIR, safeKey);
  if (!fullPath.startsWith(LOCAL_UPLOADS_DIR)) {
    throw new Error('Unsafe upload path');
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buffer);
  return fullPath;
}

export function readLocalUpload(key) {
  const safeKey = validateSafeKey(key);
  if (!safeKey) return null;
  const fullPath = path.resolve(LOCAL_UPLOADS_DIR, safeKey);
  if (!fullPath.startsWith(LOCAL_UPLOADS_DIR) || !fs.existsSync(fullPath)) {
    return null;
  }
  const ext = path.extname(fullPath).replace('.', '').toLowerCase();
  return {
    filePath: fullPath,
    contentType: EXT_TO_MIME[ext] || 'application/octet-stream',
  };
}

/**
 * Upload a binary Buffer to S3 (with server-side AES256 encryption).
 * Falls back cleanly to durable local disk if AWS_S3_BUCKET is not yet set or S3 errors.
 */
export async function uploadBufferToStorage({ buffer, key, contentType = 'image/jpeg' }) {
  const safeKey = validateSafeKey(key);
  if (!safeKey) throw new Error('Invalid storage key');

  if (isS3Configured()) {
    try {
      await s3Client.send(
        new PutObjectCommand({
          Bucket: ENV.AWS_S3_BUCKET.trim(),
          Key: safeKey,
          Body: buffer,
          ContentType: contentType,
          ServerSideEncryption: 'AES256',
          CacheControl: 'private, max-age=31536000',
        })
      );
      return {
        storage: 's3',
        bucket: ENV.AWS_S3_BUCKET.trim(),
        key: safeKey,
        url: buildViewUrl(safeKey),
      };
    } catch (err) {
      console.warn('[S3 Upload Fallback] Failed to upload to S3, saving locally:', err.message);
    }
  }

  writeLocalUpload(safeKey, buffer);
  return {
    storage: 'local',
    bucket: null,
    key: safeKey,
    url: buildViewUrl(safeKey),
  };
}

/**
 * If value is a base64 data URI (`data:...;base64,...`), decode and upload to S3/storage
 * and return the compact view URL. Non-data URLs (http/https/relative) are returned as-is.
 */
export async function uploadDataUrlToStorage(value, { folder = 'general', tenantId = 'shared', fileName = '' } = {}) {
  if (!value || typeof value !== 'string') return value || null;
  if (!value.startsWith('data:')) return value;

  const match = value.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
  if (!match) return value;

  const contentType = match[1].toLowerCase();
  const base64Data = match[2];
  const buffer = Buffer.from(base64Data, 'base64');

  const key = buildObjectKey({ folder, tenantId, contentType, fileName });
  const uploaded = await uploadBufferToStorage({ buffer, key, contentType });
  return uploaded.url;
}

export async function getSignedDownloadUrl(key, expiresIn = 3600) {
  const safeKey = validateSafeKey(key);
  if (!safeKey || !isS3Configured()) return null;

  const cmd = new GetObjectCommand({
    Bucket: ENV.AWS_S3_BUCKET.trim(),
    Key: safeKey,
  });
  return getSignedUrl(s3Client, cmd, { expiresIn });
}

export async function getSignedUploadUrl({ key, contentType = 'image/jpeg', expiresIn = 300 }) {
  const safeKey = validateSafeKey(key);
  if (!safeKey || !isS3Configured()) return null;

  const cmd = new PutObjectCommand({
    Bucket: ENV.AWS_S3_BUCKET.trim(),
    Key: safeKey,
    ContentType: contentType,
    ServerSideEncryption: 'AES256',
  });
  return getSignedUrl(s3Client, cmd, { expiresIn });
}
