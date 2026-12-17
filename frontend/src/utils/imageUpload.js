import api from '../services/api.js';

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read selected file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Resize and compress an image File or data URL using Canvas so mobile camera photos
 * shrink from 3-12 MB down to ~60-180 KB JPEG before upload.
 */
export async function compressImageToDataUrl(fileOrDataUrl, { maxDim = 1200, quality = 0.74 } = {}) {
  if (!fileOrDataUrl) return null;

  if (typeof fileOrDataUrl !== 'string' && fileOrDataUrl.type === 'application/pdf') {
    return readFileAsDataUrl(fileOrDataUrl);
  }

  const sourceUrl =
    typeof fileOrDataUrl === 'string' ? fileOrDataUrl : await readFileAsDataUrl(fileOrDataUrl);

  if (typeof sourceUrl !== 'string' || !sourceUrl.startsWith('data:image/')) {
    return sourceUrl;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width || 640;
      canvas.height = height || 480;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      // Keep transparent PNGs (like digital signatures) as compact PNG; photos as JPEG
      const outputMime = sourceUrl.startsWith('data:image/png') && maxDim <= 600 ? 'image/png' : 'image/jpeg';
      resolve(canvas.toDataURL(outputMime, quality));
    };
    img.onerror = () => resolve(sourceUrl);
    img.src = sourceUrl;
  });
}

/**
 * Uploads a File or data URL to S3 (via presigned URL for large PDFs or compressed
 * base64 upload via /api/v1/uploads/base64). Returns the compact stored URL.
 */
export async function uploadAssetToS3(
  fileOrDataUrl,
  { folder = 'general', maxDim = 1200, quality = 0.74, fileName = 'upload.jpg' } = {}
) {
  if (!fileOrDataUrl) return null;

  // Already a persisted URL (S3 / relative view URL / HTTP URL)
  if (typeof fileOrDataUrl === 'string' && !fileOrDataUrl.startsWith('data:')) {
    return fileOrDataUrl;
  }

  // Handle PDF Files via direct-to-S3 presigned PUT when available
  if (typeof fileOrDataUrl !== 'string' && fileOrDataUrl.type === 'application/pdf') {
    const pdfName = fileOrDataUrl.name || fileName || 'document.pdf';
    try {
      const presignRes = await api.post('/uploads/presign', {
        folder,
        fileName: pdfName,
        contentType: 'application/pdf',
      });
      const presign = presignRes?.data;
      if (presign?.mode === 's3' && presign?.uploadUrl) {
        const putRes = await fetch(presign.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/pdf' },
          body: fileOrDataUrl,
        });
        if (!putRes.ok) {
          throw new Error(`Direct S3 PDF upload failed (${putRes.status})`);
        }
        return presign.viewUrl || presign.url;
      }
    } catch (presignErr) {
      if (fileOrDataUrl.size > 700 * 1024) {
        throw new Error('PDF exceeds 700 KB. Please upload a photo (JPG/PNG) of your document.');
      }
    }

    const pdfDataUrl = await readFileAsDataUrl(fileOrDataUrl);
    const res = await api.post('/uploads/base64', {
      dataUrl: pdfDataUrl,
      folder,
      fileName: pdfName,
    });
    return res?.data?.url;
  }

  // Compress image down to ~80-180 KB before sending to backend -> S3
  const compactDataUrl = await compressImageToDataUrl(fileOrDataUrl, { maxDim, quality });
  const targetName = (typeof fileOrDataUrl !== 'string' && fileOrDataUrl.name) || fileName;

  const res = await api.post('/uploads/base64', {
    dataUrl: compactDataUrl,
    folder,
    fileName: targetName,
  });

  return res?.data?.url;
}
