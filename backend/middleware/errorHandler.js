import multer from 'multer';

export function errorHandler(err, req, res, _next) {
  if (err instanceof multer.MulterError) {
    const reqPath = String(req?.originalUrl || req?.path || '').toLowerCase();
    if (err.code === 'LIMIT_FILE_SIZE') {
      if (reqPath.includes('/images') || reqPath.includes('/upload-image')) {
        return res.status(400).json({ error: 'Image file exceeds the 4 MB maximum size.' });
      }
      if (reqPath.includes('/shortlister')) {
        return res.status(400).json({ error: 'Resume PDF exceeds the 5 MB maximum size.' });
      }
      if (reqPath.includes('/notes')) {
        return res.status(400).json({ error: 'Notes file exceeds the 10 MB maximum size.' });
      }
      if (reqPath.includes('/documents') || reqPath.includes('/tools/compare') || reqPath.includes('/tools/convert')) {
        return res.status(400).json({ error: 'Document file exceeds the 10 MB maximum size.' });
      }
      return res.status(400).json({ error: 'File exceeds the 512 KB maximum size.' });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      if (reqPath.includes('/images') || reqPath.includes('/upload-image') || reqPath.includes('/documents')) {
        return res.status(400).json({ error: 'Only 1 file can be uploaded at a time.' });
      }
      if (reqPath.includes('/tools/compare')) {
        return res.status(400).json({ error: 'Too many files uploaded at once (max 2).' });
      }
      if (reqPath.includes('/notes')) {
        return res.status(400).json({ error: 'Too many files uploaded at once (max 5).' });
      }
      if (reqPath.includes('/shortlister') || reqPath.includes('/tools/convert')) {
        return res.status(400).json({ error: 'Too many files uploaded at once (max 10).' });
      }
      return res.status(400).json({ error: 'Too many files uploaded at once (max 15).' });
    }
    return res.status(400).json({ error: 'Invalid upload request. Please verify file type, count, and size.' });
  }

  const status = err.status || 500;
  const requestId = req?.requestId || null;
  const message = status >= 500 ? 'Internal server error' : err.message;
  if (status >= 500) {
    // Log sanitized structured fields only (never headers, cookies, credentials, or raw request bodies)
    console.error('[Gnanesh AI Backend Error]', {
      requestId,
      method: req?.method || null,
      path: req?.originalUrl || req?.path || null,
      status,
      code: err?.code || null,
      name: err?.name || 'Error',
      message: String(err?.message || 'Unknown error').slice(0, 300),
    });
  }
  return res.status(status).json({
    error: message,
    ...(requestId && status >= 500 ? { requestId } : {}),
  });
}
