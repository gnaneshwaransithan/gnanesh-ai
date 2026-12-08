import multer from 'multer';

export function errorHandler(err, _req, res, _next) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File exceeds the 512 KB maximum size.' });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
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
