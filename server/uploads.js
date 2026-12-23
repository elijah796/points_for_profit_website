'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 10) * 1024 * 1024;

const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'application/pdf',
]);

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
};

function createUploader() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    fileFilter(req, file, cb) {
      const mime = String(file.mimetype || '').toLowerCase();
      const ext = path.extname(file.originalname || '').toLowerCase();
      const okMime = ALLOWED_MIME.has(mime);
      const okExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.pdf'].includes(ext);
      if (okMime || okExt) return cb(null, true);
      return cb(new Error('Receipt must be an image (JPG, PNG, WEBP, GIF, HEIC) or a PDF.'));
    },
  });
}

// Wraps multer so upload errors become a redirect with a readable message.
function uploadSingle(upload, field, site, redirectPath) {
  return (req, res, next) => {
    upload.single(field)(req, res, (err) => {
      if (!err) return next();
      let message = err.message || 'Upload failed.';
      if (err.code === 'LIMIT_FILE_SIZE') {
        message = `That file is too large. The limit is ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`;
      }
      if (req.path.startsWith('/api/')) {
        return res.status(400).json({ ok: false, error: message });
      }
      const sep = redirectPath.includes('?') ? '&' : '?';
      return res.redirect(`${redirectPath}${sep}err=${encodeURIComponent(message)}`);
    });
  };
}

function saveUploadedFile(dataDir, file) {
  if (!file || !file.buffer || !file.buffer.length) return null;
  const mime = String(file.mimetype || '').toLowerCase();
  const originalExt = path.extname(file.originalname || '').toLowerCase();
  let ext = EXT_BY_MIME[mime];
  if (!ext && ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.pdf'].includes(originalExt)) {
    ext = originalExt === '.jpeg' ? '.jpg' : originalExt;
  }
  if (!ext) ext = '.jpg';

  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filename = `${crypto.randomUUID()}${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), file.buffer);
  return {
    receipt_file: filename,
    receipt_file_name: String(file.originalname || filename).slice(0, 200),
    receipt_mime: mime || 'application/octet-stream',
  };
}

function uploadPath(dataDir, filename) {
  return path.join(dataDir, 'uploads', path.basename(filename));
}

function deleteFileIfUnused(db, dataDir, filename) {
  if (!filename) return;
  const row = db.prepare('SELECT COUNT(*) AS c FROM receipts WHERE receipt_file = ?').get(filename);
  if (row && row.c > 0) return;
  const target = uploadPath(dataDir, filename);
  fs.promises.unlink(target).catch(() => {});
}

function sendReceiptFile(res, dataDir, receipt) {
  if (!receipt || !receipt.receipt_file) {
    return res.status(404).type('text/plain').send('No receipt file is attached to this record.');
  }
  const target = uploadPath(dataDir, receipt.receipt_file);
  if (!fs.existsSync(target)) {
    return res.status(404).type('text/plain').send('Receipt file is missing from storage.');
  }
  if (receipt.receipt_file_name) {
    res.setHeader('Content-Disposition', `inline; filename="${String(receipt.receipt_file_name).replace(/["\\\r\n]/g, '_')}"`);
  }
  res.setHeader('Content-Type', receipt.receipt_mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(target);
}

module.exports = {
  MAX_UPLOAD_BYTES,
  createUploader,
  uploadSingle,
  saveUploadedFile,
  deleteFileIfUnused,
  sendReceiptFile,
  uploadPath,
};
