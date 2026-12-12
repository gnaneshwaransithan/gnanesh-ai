import multer from 'multer';

export function errorHandler(err, req, res, _next) {
  if (err instanceof multer.MulterError) {
    const reqPath = String(req?.originalUrl || req?.path || '').toLowerCase();
    if (err.code === 'LIMIT_FILE_SIZE') {
      if (reqPath.includes('/images') || reqPath.includes('/upload-image')) {
        return res.status(400).json({ error: 'Image file exceeds the 4 MB maximum size.' });
      }
      if (reqPath.includes('/documents')) {
        return res.status(400).json({ error: 'Document file exceeds the 10 MB maximum size.' });
      }
      return res.status(400).json({ error: 'File exceeds the 512 KB maximum size.' });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      if (reqPath.includes('/images') || reqPath.includes('/upload-image') || reqPath.includes('/documents')) {
        return res.status(400).json({ error: 'Only 1 file can be uploaded at a time.' });
      }
      return res.status(400).json({ error: 'Too many files uploaded at once (max 15).' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }

  const status = err.status || 500;
  const message = status >= 500 ? 'Internal server error' : err.message;
  if (status >= 500) {
    console.error('[CodeMate Backend Error]', err);
  }
  return res.status(status).json({ error: message });
}
