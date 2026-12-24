import JSZip from 'jszip';

export const DEFAULT_MAX_ZIP_ENTRIES = 200;
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 35 * 1024 * 1024; // 35 MB
export const DEFAULT_MAX_ZIP_RATIO = 100;
export const DEFAULT_MAX_PDF_PAGES = 150;

/**
 * Inspect an Office/ZIP archive (.docx, .xlsx, .zip) before passing it to mammoth/ExcelJS
 * to block ZIP bombs, excessive entry counts, encrypted payloads, and path traversal entries.
 */
export async function assertSafeZipArchive(
  buffer,
  {
    maxEntries = DEFAULT_MAX_ZIP_ENTRIES,
    maxUncompressedBytes = DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
    maxRatio = DEFAULT_MAX_ZIP_RATIO,
    label = 'archive',
  } = {}
) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    const err = new Error(`Invalid or corrupted ${label} file (not a valid ZIP container).`);
    err.status = 400;
    throw err;
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    const err = new Error(`Invalid or corrupted ${label} file.`);
    err.status = 400;
    throw err;
  }

  const entries = Object.values(zip.files);
  if (entries.length > maxEntries) {
    const err = new Error(
      `${label} contains too many internal entries (${entries.length}; max ${maxEntries}).`
    );
    err.status = 400;
    throw err;
  }

  let totalUncompressed = 0;
  for (const entry of entries) {
    const name = String(entry.name || '');
    if (name.includes('\0') || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) {
      const err = new Error(`${label} rejected due to unsafe internal file path.`);
      err.status = 400;
      throw err;
    }
    if (entry.dir) continue;

    // Inspect declared uncompressed size header first
    const declared = Number(entry._data?.uncompressedSize ?? 0);
    if (Number.isFinite(declared) && declared > 0) {
      totalUncompressed += declared;
      if (totalUncompressed > maxUncompressedBytes) {
        const err = new Error(
          `${label} exceeds safe uncompressed size limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB).`
        );
        err.status = 400;
        throw err;
      }
      if (
        buffer.length >= 64 &&
        totalUncompressed > 1024 * 1024 &&
        totalUncompressed / buffer.length > maxRatio
      ) {
        const err = new Error(`${label} rejected due to suspicious compression ratio (ZIP bomb guard).`);
        err.status = 400;
        throw err;
      }
    }
  }

  // Also stream-measure actual decompressed bytes to guard against spoofed ZIP headers
  let measuredTotal = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    await new Promise((resolve, reject) => {
      const stream = entry.nodeStream('nodebuffer');
      stream.on('data', (chunk) => {
        measuredTotal += chunk.length;
        if (measuredTotal > maxUncompressedBytes) {
          stream.destroy();
          const err = new Error(
            `${label} exceeds safe uncompressed size limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB).`
          );
          err.status = 400;
          reject(err);
          return;
        }
        if (
          buffer.length >= 64 &&
          measuredTotal > 1024 * 1024 &&
          measuredTotal / buffer.length > maxRatio
        ) {
          stream.destroy();
          const err = new Error(`${label} rejected due to suspicious compression ratio (ZIP bomb guard).`);
          err.status = 400;
          reject(err);
        }
      });
      stream.on('end', resolve);
      stream.on('error', (err) => {
        if (err?.status === 400) return reject(err);
        const safeErr = new Error(`Failed to safely read ${label} entry.`);
        safeErr.status = 400;
        return reject(safeErr);
      });
    });
  }

  return { entryCount: entries.length, uncompressedBytes: measuredTotal };
}

/**
 * Validate PDF page count against a maximum ceiling before expensive rendering/parsing.
 */
export function assertSafePdfPageCount(pageCount, maxPages = DEFAULT_MAX_PDF_PAGES) {
  const n = Number(pageCount || 0);
  if (Number.isFinite(n) && n > maxPages) {
    const err = new Error(`PDF has too many pages (${n}; max ${maxPages}).`);
    err.status = 400;
    throw err;
  }
}
