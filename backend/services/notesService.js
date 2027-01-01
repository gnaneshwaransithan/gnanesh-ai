import crypto from 'node:crypto';
import path from 'node:path';
import db, { DATA_DIR } from '../database/db.js';
import {
  deleteCategoryFile,
  readCategoryFile,
  storeCategoryFile,
} from './objectStorageService.js';

export const NOTES_STORAGE_CATEGORY = 'notes-files';
export const NOTES_LOCAL_DIR = path.join(DATA_DIR, NOTES_STORAGE_CATEGORY);
export const MAX_NOTE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per uploaded file
export const MAX_NOTES_USER_BYTES = Number(process.env.MAX_NOTES_USER_BYTES) || 250 * 1024 * 1024; // 250 MB per user

const notesUserUploadQueues = new Map();

async function withNotesUserUploadLock(userId, fn) {
  const key = String(userId || '');
  const prev = notesUserUploadQueues.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current, () => current);
  notesUserUploadQueues.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (notesUserUploadQueues.get(key) === chained) {
      notesUserUploadQueues.delete(key);
    }
  }
}
export const MAX_NOTE_TEXT_CHARS = 250_000;
export const MAX_TEXT_PREVIEW_BYTES = 200 * 1024;

export const DEFAULT_NOTE_FOLDERS = Object.freeze([
  Object.freeze({ name: 'Prompts', slug: 'prompts', icon: 'sparkles', sortOrder: 1 }),
  Object.freeze({ name: 'Images', slug: 'images', icon: 'image', sortOrder: 2 }),
  Object.freeze({ name: 'Documents', slug: 'documents', icon: 'file-text', sortOrder: 3 }),
  Object.freeze({ name: 'Code Snippets', slug: 'code-snippets', icon: 'code', sortOrder: 4 }),
  Object.freeze({ name: 'Ideas', slug: 'ideas', icon: 'lightbulb', sortOrder: 5 }),
  Object.freeze({ name: 'Others', slug: 'others', icon: 'folder', sortOrder: 6 }),
]);

export const VALID_ITEM_TYPES = new Set([
  'note',
  'prompt',
  'link',
  'image',
  'document',
  'code',
  'archive',
  'file',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const DOC_EXTS = new Set([
  '.pdf',
  '.docx',
  '.doc',
  '.txt',
  '.md',
  '.csv',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.rtf',
  '.odt',
]);
const CODE_EXTS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.php',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.json',
  '.sql',
  '.xml',
  '.yaml',
  '.yml',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.go',
  '.rb',
  '.rs',
  '.sh',
  '.vue',
  '.svelte',
  '.env.example',
]);
const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.7z', '.rar']);

export const ALLOWED_UPLOAD_EXTS = new Set([
  ...IMAGE_EXTS,
  ...DOC_EXTS,
  ...CODE_EXTS,
  ...ARCHIVE_EXTS,
]);

const TEXT_EXTRACT_EXTS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  ...Array.from(CODE_EXTS),
]);

const INLINE_SAFE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

const EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8',
  '.htm': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8',
  '.sass': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rb': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.vue': 'text/plain; charset=utf-8',
  '.svelte': 'text/plain; charset=utf-8',
  '.env.example': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
});

function httpError(status, message, code = undefined) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function sanitizeFolderName(raw) {
  const name = String(raw || '').replace(/[\r\n\0]+/g, ' ').trim();
  if (!name) throw httpError(400, 'Folder name is required.');
  if (name.length > 80) throw httpError(400, 'Folder name must be 80 characters or fewer.');
  return name;
}

function sanitizeTitle(raw, fallback = 'Untitled') {
  const title = String(raw || '').replace(/[\r\n\0]+/g, ' ').trim() || fallback;
  return title.slice(0, 180);
}

export function sanitizeOriginalFilename(raw) {
  const base = path.basename(String(raw || 'file').replace(/\\/g, '/'));
  const clean = base
    .replace(/[\r\n\0"<>|:*?]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'file').slice(0, 160);
}

export function normalizeTags(rawTags) {
  let list = [];
  if (Array.isArray(rawTags)) {
    list = rawTags;
  } else if (typeof rawTags === 'string') {
    const trimmed = rawTags.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = trimmed.split(',');
      }
    } else if (trimmed) {
      list = trimmed.split(',');
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

export function validateLinkUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw httpError(400, 'A valid URL is required for link items.');
  if (trimmed.length > 2000) throw httpError(400, 'URL is too long (max 2000 characters).');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw httpError(400, 'Please enter a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpError(400, 'Only http:// and https:// URLs are allowed.');
  }
  return parsed.href;
}

function getNormalizedExt(filename) {
  const name = String(filename || '').toLowerCase();
  if (name.endsWith('.env.example')) return '.env.example';
  return path.extname(name).toLowerCase();
}

export function classifyUploadedFile(filename) {
  const ext = getNormalizedExt(filename);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (CODE_EXTS.has(ext)) return 'code';
  if (DOC_EXTS.has(ext)) return 'document';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  return 'file';
}

function hasValidImageMagic(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (ext === '.png') {
    return buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (ext === '.gif') {
    const hdr = buffer.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  if (ext === '.webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return true;
}

function mapFolderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    parentId: row.parent_id || null,
    name: row.name,
    slug: row.slug || null,
    icon: row.icon || 'folder',
    isDefault: Boolean(row.is_default),
    sortOrder: Number(row.sort_order ?? 100),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseTagsJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t) => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function mapItemRow(row) {
  if (!row) return null;
  const content = row.content || '';
  const contentLength =
    row.content_length !== undefined && row.content_length !== null
      ? Number(row.content_length)
      : content.length;
  const contentTruncated = Boolean(
    row.content_length !== undefined && row.content_length !== null && contentLength > content.length
  );
  return {
    id: row.id,
    userId: row.user_id,
    folderId: row.folder_id || null,
    title: row.title,
    itemType: row.item_type || 'note',
    content,
    contentLength,
    contentTruncated,
    url: row.url || null,
    tags: parseTagsJson(row.tags_json),
    isFavorite: Boolean(row.is_favorite),
    filename: row.filename || null,
    hasFile: Boolean(row.storage_filename),
    mimeType: row.mime_type || null,
    fileExt: row.file_ext || null,
    sizeBytes: Number(row.size_bytes) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Idempotently create the 6 default folders for an authenticated user.
 * Protected by partial unique index uq_note_folders_user_default_slug so concurrent
 * first visits can never create duplicates.
 */
export async function ensureDefaultFoldersForUser(userId, dbClient = db) {
  const cleanUserId = String(userId || '').trim();
  if (!cleanUserId) throw httpError(401, 'Authentication required.');

  const existingDefaults = await dbClient.query(
    `SELECT slug FROM note_folders WHERE user_id = ? AND slug IS NOT NULL`,
    [cleanUserId]
  );
  const existingSlugs = new Set((existingDefaults || []).map((r) => r.slug));
  const missing = DEFAULT_NOTE_FOLDERS.filter((f) => !existingSlugs.has(f.slug));
  if (missing.length === 0) return { created: 0 };

  const now = new Date().toISOString();
  let created = 0;
  for (const def of missing) {
    const id = `nfld_${crypto.randomUUID()}`;
    const res = await dbClient.execute(
      `INSERT INTO note_folders
        (id, user_id, parent_id, name, slug, icon, is_default, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT (user_id, slug) WHERE slug IS NOT NULL DO NOTHING`,
      [id, cleanUserId, def.name, def.slug, def.icon, def.sortOrder, now, now]
    );
    created += Number(res?.changes ?? res?.rowCount ?? 0);
  }
  return { created };
}

async function assertOwnedFolder(userId, folderId, dbClient = db) {
  const cleanId = String(folderId || '').trim();
  if (!cleanId) return null;
  const row = await dbClient.queryOne(
    'SELECT * FROM note_folders WHERE id = ? AND user_id = ?',
    [cleanId, userId]
  );
  if (!row) {
    throw httpError(404, 'Folder not found.');
  }
  return row;
}

export async function listNoteFolders(userId, { dbClient = db, ensureDefaults = true } = {}) {
  if (ensureDefaults) {
    await ensureDefaultFoldersForUser(userId, dbClient);
  }
  const [folders, itemCounts] = await Promise.all([
    dbClient.query(
      `SELECT * FROM note_folders
       WHERE user_id = ?
       ORDER BY sort_order ASC, LOWER(name) ASC`,
      [userId]
    ),
    dbClient.query(
      `SELECT folder_id, COUNT(*) AS cnt
       FROM note_items
       WHERE user_id = ?
       GROUP BY folder_id`,
      [userId]
    ),
  ]);

  const countByFolder = new Map();
  for (const row of itemCounts || []) {
    countByFolder.set(row.folder_id || '__root__', Number(row.cnt) || 0);
  }

  return (folders || []).map((f) => ({
    ...mapFolderRow(f),
    itemCount: countByFolder.get(f.id) || 0,
  }));
}

export async function createNoteFolder(
  userId,
  { name, parentId = null, icon = 'folder' } = {},
  { dbClient = db } = {}
) {
  await ensureDefaultFoldersForUser(userId, dbClient);
  const cleanName = sanitizeFolderName(name);
  let resolvedParentId = null;
  if (parentId) {
    const parent = await assertOwnedFolder(userId, parentId, dbClient);
    resolvedParentId = parent.id;
  }
  const safeIcon = String(icon || 'folder').replace(/[^a-z0-9-]/gi, '').slice(0, 32) || 'folder';
  const id = `nfld_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  await dbClient.execute(
    `INSERT INTO note_folders
      (id, user_id, parent_id, name, slug, icon, is_default, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 0, 100, ?, ?)`,
    [id, userId, resolvedParentId, cleanName, safeIcon, now, now]
  );

  const row = await dbClient.queryOne(
    'SELECT * FROM note_folders WHERE id = ? AND user_id = ?',
    [id, userId]
  );
  return { ...mapFolderRow(row), itemCount: 0 };
}

function collectDescendantIds(allFolders, rootId) {
  const byParent = new Map();
  for (const f of allFolders) {
    const p = f.parent_id || '__root__';
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(f.id);
  }
  const result = new Set();
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop();
    const children = byParent.get(current) || [];
    for (const cid of children) {
      if (!result.has(cid)) {
        result.add(cid);
        stack.push(cid);
      }
    }
  }
  return result;
}

export async function updateNoteFolder(
  userId,
  folderId,
  updates = {},
  { dbClient = db } = {}
) {
  const existing = await assertOwnedFolder(userId, folderId, dbClient);
  const nextName = updates.name !== undefined ? sanitizeFolderName(updates.name) : existing.name;
  const nextIcon =
    updates.icon !== undefined
      ? String(updates.icon || 'folder').replace(/[^a-z0-9-]/gi, '').slice(0, 32) || 'folder'
      : existing.icon;

  let nextParentId = existing.parent_id || null;
  if (updates.parentId !== undefined) {
    if (updates.parentId === null || updates.parentId === '') {
      nextParentId = null;
    } else {
      const targetParent = await assertOwnedFolder(userId, updates.parentId, dbClient);
      if (targetParent.id === existing.id) {
        throw httpError(400, 'A folder cannot be moved inside itself.');
      }
      const allUserFolders = await dbClient.query(
        'SELECT id, parent_id FROM note_folders WHERE user_id = ?',
        [userId]
      );
      const descendants = collectDescendantIds(allUserFolders || [], existing.id);
      if (descendants.has(targetParent.id)) {
        throw httpError(400, 'A folder cannot be moved inside one of its own subfolders.');
      }
      nextParentId = targetParent.id;
    }
  }

  const now = new Date().toISOString();
  await dbClient.execute(
    `UPDATE note_folders
     SET name = ?, parent_id = ?, icon = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [nextName, nextParentId, nextIcon, now, existing.id, userId]
  );

  const row = await dbClient.queryOne(
    'SELECT * FROM note_folders WHERE id = ? AND user_id = ?',
    [existing.id, userId]
  );
  return mapFolderRow(row);
}

export async function deleteNoteFolder(
  userId,
  folderId,
  { dbClient = db, localDir = NOTES_LOCAL_DIR, env = process.env, fetchImpl = fetch } = {}
) {
  const existing = await assertOwnedFolder(userId, folderId, dbClient);
  let itemsToDelete = [];
  let folderIdsToDelete = [existing.id];

  const runDelete = async (tx) => {
    const allUserFolders = await tx.query(
      'SELECT id, parent_id FROM note_folders WHERE user_id = ?',
      [userId]
    );
    const descendants = collectDescendantIds(allUserFolders || [], existing.id);
    folderIdsToDelete = [existing.id, ...Array.from(descendants)];

    const placeholders = folderIdsToDelete.map(() => '?').join(', ');
    itemsToDelete = await tx.query(
      `SELECT id, storage_filename FROM note_items
       WHERE user_id = ? AND folder_id IN (${placeholders})`,
      [userId, ...folderIdsToDelete]
    );
    await tx.execute(
      `DELETE FROM note_items WHERE user_id = ? AND folder_id IN (${placeholders})`,
      [userId, ...folderIdsToDelete]
    );
    await tx.execute(
      `DELETE FROM note_folders WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...folderIdsToDelete]
    );
  };

  if (typeof dbClient.transaction === 'function') {
    await dbClient.transaction(runDelete);
  } else {
    await runDelete(dbClient);
  }

  // Best-effort cleanup of stored binary blobs after DB commit
  for (const item of itemsToDelete || []) {
    if (!item.storage_filename) continue;
    await deleteCategoryFile({
      category: NOTES_STORAGE_CATEGORY,
      filename: item.storage_filename,
      localDir,
      ownerUserId: userId,
      dbClient,
      env,
      fetchImpl,
    }).catch(() => {});
  }

  return {
    deleted: true,
    folderId: existing.id,
    deletedFolders: folderIdsToDelete.length,
    deletedItems: (itemsToDelete || []).length,
  };
}

export async function listNoteItems(
  userId,
  {
    folderId = null,
    recursive = false,
    search = '',
    itemType = '',
    favoritesOnly = false,
    sortBy = 'updated_at',
    sortDir = 'desc',
    limit = 200,
    offset = 0,
    includeFullContent = true,
  } = {},
  { dbClient = db } = {}
) {
  const params = [userId];
  let where = 'WHERE user_id = ?';

  if (folderId === 'root') {
    where += ' AND folder_id IS NULL';
  } else if (folderId && folderId !== 'all') {
    const folder = await assertOwnedFolder(userId, folderId, dbClient);
    if (recursive) {
      const allUserFolders = await dbClient.query(
        'SELECT id, parent_id FROM note_folders WHERE user_id = ?',
        [userId]
      );
      const ids = [folder.id, ...Array.from(collectDescendantIds(allUserFolders || [], folder.id))];
      where += ` AND folder_id IN (${ids.map(() => '?').join(', ')})`;
      params.push(...ids);
    } else {
      where += ' AND folder_id = ?';
      params.push(folder.id);
    }
  }

  if (favoritesOnly) {
    where += ' AND is_favorite = 1';
  }

  const cleanType = String(itemType || '').trim().toLowerCase();
  if (cleanType && cleanType !== 'all' && VALID_ITEM_TYPES.has(cleanType)) {
    where += ' AND item_type = ?';
    params.push(cleanType);
  }

  const q = String(search || '').trim().toLowerCase();
  if (q) {
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const likePattern = `%${escaped}%`;
    where += ` AND (
      LOWER(COALESCE(title, '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(content, '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(filename, '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(url, '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(item_type, '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(tags_json, '')) LIKE ? ESCAPE '\\'
    )`;
    params.push(likePattern, likePattern, likePattern, likePattern, likePattern, likePattern);
  }

  const safeDir = String(sortDir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  let orderClause = `ORDER BY updated_at ${safeDir}, id DESC`;
  if (sortBy === 'name' || sortBy === 'title') {
    orderClause = `ORDER BY LOWER(title) ${safeDir}, updated_at DESC, id DESC`;
  } else if (sortBy === 'type' || sortBy === 'itemType') {
    orderClause = `ORDER BY item_type ${safeDir}, LOWER(title) ASC, id DESC`;
  }

  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const selectCols = includeFullContent
    ? '*'
    : `id, user_id, folder_id, title, item_type,
       SUBSTR(COALESCE(content, ''), 1, 280) AS content,
       LENGTH(COALESCE(content, '')) AS content_length,
       url, tags_json, is_favorite, filename, storage_filename,
       mime_type, file_ext, size_bytes, created_at, updated_at`;
  const sql =
    safeOffset > 0
      ? `SELECT ${selectCols} FROM note_items ${where} ${orderClause} LIMIT ? OFFSET ?`
      : `SELECT ${selectCols} FROM note_items ${where} ${orderClause} LIMIT ?`;
  const queryParams = safeOffset > 0 ? [...params, safeLimit, safeOffset] : [...params, safeLimit];
  const rows = await dbClient.query(sql, queryParams);

  return (rows || []).map(mapItemRow);
}

export async function getNotesSummaryCounts(userId, { dbClient = db } = {}) {
  const row = await dbClient.queryOne(
    `SELECT
       COUNT(*) AS total_items,
       SUM(CASE WHEN is_favorite = 1 THEN 1 ELSE 0 END) AS favorites,
       SUM(CASE WHEN item_type = 'prompt' THEN 1 ELSE 0 END) AS prompts,
       COALESCE(SUM(size_bytes), 0) AS total_bytes
     FROM note_items
     WHERE user_id = ?`,
    [userId]
  );
  return {
    totalItems: Number(row?.total_items) || 0,
    favorites: Number(row?.favorites) || 0,
    prompts: Number(row?.prompts) || 0,
    totalBytes: Number(row?.total_bytes) || 0,
  };
}

export async function getNoteItem(userId, itemId, { dbClient = db } = {}) {
  const row = await dbClient.queryOne(
    'SELECT * FROM note_items WHERE id = ? AND user_id = ?',
    [String(itemId || '').trim(), userId]
  );
  if (!row) throw httpError(404, 'Note or file not found.');
  return mapItemRow(row);
}

export async function createNoteItem(
  userId,
  {
    folderId = null,
    title,
    itemType = 'note',
    content = '',
    url = null,
    tags = [],
    isFavorite = false,
  } = {},
  { dbClient = db } = {}
) {
  await ensureDefaultFoldersForUser(userId, dbClient);
  const type = String(itemType || 'note').trim().toLowerCase();
  if (!['note', 'prompt', 'link', 'code'].includes(type)) {
    throw httpError(400, 'Invalid item type. Use note, prompt, code, or link.');
  }

  let resolvedFolderId = null;
  if (folderId) {
    const folder = await assertOwnedFolder(userId, folderId, dbClient);
    resolvedFolderId = folder.id;
  } else if (type === 'prompt') {
    const promptFolder = await dbClient.queryOne(
      `SELECT id FROM note_folders WHERE user_id = ? AND slug = 'prompts' LIMIT 1`,
      [userId]
    );
    resolvedFolderId = promptFolder?.id || null;
  } else if (type === 'code') {
    const codeFolder = await dbClient.queryOne(
      `SELECT id FROM note_folders WHERE user_id = ? AND slug = 'code-snippets' LIMIT 1`,
      [userId]
    );
    resolvedFolderId = codeFolder?.id || null;
  }

  const safeUrl = type === 'link' ? validateLinkUrl(url) : url ? validateLinkUrl(url) : null;
  const safeContent = String(content ?? '').slice(0, MAX_NOTE_TEXT_CHARS);
  const safeTitle = sanitizeTitle(title, type === 'prompt' ? 'Untitled Prompt' : type === 'link' ? safeUrl : 'Untitled Note');
  const cleanTags = normalizeTags(tags);
  const id = `nitem_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const contentBytes = Buffer.byteLength(safeContent, 'utf8');

  await dbClient.execute(
    `INSERT INTO note_items
      (id, user_id, folder_id, title, item_type, content, url, tags_json, is_favorite,
       size_bytes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      userId,
      resolvedFolderId,
      safeTitle,
      type,
      safeContent,
      safeUrl,
      JSON.stringify(cleanTags),
      isFavorite ? 1 : 0,
      contentBytes,
      now,
      now,
    ]
  );

  return getNoteItem(userId, id, { dbClient });
}

export async function updateNoteItem(
  userId,
  itemId,
  updates = {},
  { dbClient = db } = {}
) {
  const existing = await dbClient.queryOne(
    'SELECT * FROM note_items WHERE id = ? AND user_id = ?',
    [String(itemId || '').trim(), userId]
  );
  if (!existing) throw httpError(404, 'Note or file not found.');

  let nextFolderId = existing.folder_id || null;
  if (updates.folderId !== undefined) {
    if (updates.folderId === null || updates.folderId === '') {
      nextFolderId = null;
    } else {
      const folder = await assertOwnedFolder(userId, updates.folderId, dbClient);
      nextFolderId = folder.id;
    }
  }

  const nextTitle =
    updates.title !== undefined ? sanitizeTitle(updates.title, existing.title) : existing.title;
  const nextContent =
    updates.content !== undefined
      ? String(updates.content ?? '').slice(0, MAX_NOTE_TEXT_CHARS)
      : existing.content || '';
  const nextUrl =
    updates.url !== undefined
      ? updates.url
        ? validateLinkUrl(updates.url)
        : null
      : existing.url || null;
  const nextTagsJson =
    updates.tags !== undefined ? JSON.stringify(normalizeTags(updates.tags)) : existing.tags_json || '[]';
  const nextFav =
    updates.isFavorite !== undefined ? (updates.isFavorite ? 1 : 0) : existing.is_favorite ? 1 : 0;
  const nextSize = existing.storage_filename
    ? Number(existing.size_bytes) || 0
    : Buffer.byteLength(nextContent, 'utf8');
  const now = new Date().toISOString();

  await dbClient.execute(
    `UPDATE note_items
     SET folder_id = ?, title = ?, content = ?, url = ?, tags_json = ?,
         is_favorite = ?, size_bytes = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [nextFolderId, nextTitle, nextContent, nextUrl, nextTagsJson, nextFav, nextSize, now, existing.id, userId]
  );

  return getNoteItem(userId, existing.id, { dbClient });
}

export async function uploadNoteFile(
  userId,
  { folderId = null, file, title = '', tags = [], content = '' } = {},
  { dbClient = db, localDir = NOTES_LOCAL_DIR, env = process.env, fetchImpl = fetch } = {}
) {
  await ensureDefaultFoldersForUser(userId, dbClient);
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw httpError(400, 'A non-empty file is required.');
  }
  if (file.buffer.length > MAX_NOTE_FILE_BYTES) {
    throw httpError(400, `File exceeds the ${Math.round(MAX_NOTE_FILE_BYTES / (1024 * 1024))} MB limit.`);
  }

  const safeFilename = sanitizeOriginalFilename(file.originalname || 'file');
  const ext = getNormalizedExt(safeFilename);
  if (!ext || !ALLOWED_UPLOAD_EXTS.has(ext)) {
    throw httpError(
      400,
      `File type "${ext || 'unknown'}" is not supported. Upload images, PDF/DOCX/TXT/office docs, code files, or ZIP archives.`
    );
  }
  if (IMAGE_EXTS.has(ext) && !hasValidImageMagic(file.buffer, ext)) {
    throw httpError(400, 'Uploaded file content does not match its image extension.');
  }
  if (ext === '.pdf' && file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw httpError(400, 'Invalid PDF file signature.');
  }

  const itemType = classifyUploadedFile(safeFilename);
  let resolvedFolderId = null;
  if (folderId) {
    const folder = await assertOwnedFolder(userId, folderId, dbClient);
    resolvedFolderId = folder.id;
  } else {
    const defaultSlug =
      itemType === 'image'
        ? 'images'
        : itemType === 'document'
          ? 'documents'
          : itemType === 'code'
            ? 'code-snippets'
            : 'others';
    const defFolder = await dbClient.queryOne(
      'SELECT id FROM note_folders WHERE user_id = ? AND slug = ? LIMIT 1',
      [userId, defaultSlug]
    );
    resolvedFolderId = defFolder?.id || null;
  }

  return withNotesUserUploadLock(userId, async () => {
    const usageRow = await dbClient.queryOne(
      'SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM note_items WHERE user_id = ?',
      [userId]
    );
    const currentBytes = Number(usageRow?.total_bytes) || 0;
    if (currentBytes + file.buffer.length > MAX_NOTES_USER_BYTES) {
      throw httpError(
        413,
        `Notes storage quota exceeded (${Math.round(MAX_NOTES_USER_BYTES / (1024 * 1024))} MB per user). Delete unused files to upload more.`
      );
    }

    const id = `nitem_${crypto.randomUUID()}`;
    const storageFilename = `${id}${ext}`;
    const mimeType = EXT_TO_MIME[ext] || 'application/octet-stream';
    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

    let textContent = String(content || '').trim();
    if (!textContent && TEXT_EXTRACT_EXTS.has(ext) && file.buffer.length <= MAX_TEXT_PREVIEW_BYTES) {
      const decoded = file.buffer.toString('utf8');
      if (!decoded.includes('\0')) {
        textContent = decoded.slice(0, MAX_NOTE_TEXT_CHARS);
      }
    }

    await storeCategoryFile({
      category: NOTES_STORAGE_CATEGORY,
      filename: storageFilename,
      buffer: file.buffer,
      contentType: mimeType,
      maxBytes: MAX_NOTE_FILE_BYTES,
      localDir,
      ownerUserId: userId,
      dbClient,
      env,
      fetchImpl,
    });

    const now = new Date().toISOString();
    try {
      const runInsert = async (tx) => {
        const txUsage = await tx.queryOne(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM note_items WHERE user_id = ?',
          [userId]
        );
        const txBytes = Number(txUsage?.total_bytes) || 0;
        if (txBytes + file.buffer.length > MAX_NOTES_USER_BYTES) {
          throw httpError(
            413,
            `Notes storage quota exceeded (${Math.round(MAX_NOTES_USER_BYTES / (1024 * 1024))} MB per user). Delete unused files to upload more.`
          );
        }
        await tx.execute(
          `INSERT INTO note_items
            (id, user_id, folder_id, title, item_type, content, url, tags_json, is_favorite,
             filename, storage_filename, mime_type, file_ext, size_bytes, sha256, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            userId,
            resolvedFolderId,
            sanitizeTitle(title, safeFilename),
            itemType,
            textContent,
            JSON.stringify(normalizeTags(tags)),
            safeFilename,
            storageFilename,
            mimeType,
            ext,
            file.buffer.length,
            sha256,
            now,
            now,
          ]
        );
      };
      if (typeof dbClient.transaction === 'function') {
        await dbClient.transaction(runInsert);
      } else {
        await runInsert(dbClient);
      }
    } catch (dbErr) {
      await deleteCategoryFile({
        category: NOTES_STORAGE_CATEGORY,
        filename: storageFilename,
        localDir,
        ownerUserId: userId,
        dbClient,
        env,
        fetchImpl,
      }).catch(() => {});
      throw dbErr;
    }

    return getNoteItem(userId, id, { dbClient });
  });
}

export async function readNoteFileBlob(
  userId,
  itemId,
  { dbClient = db, localDir = NOTES_LOCAL_DIR, env = process.env, fetchImpl = fetch } = {}
) {
  const row = await dbClient.queryOne(
    'SELECT * FROM note_items WHERE id = ? AND user_id = ?',
    [String(itemId || '').trim(), userId]
  );
  if (!row || !row.storage_filename) {
    throw httpError(404, 'File not found.');
  }

  const blob = await readCategoryFile({
    category: NOTES_STORAGE_CATEGORY,
    filename: row.storage_filename,
    localDir,
    ownerUserId: userId,
    dbClient,
    env,
    fetchImpl,
  });
  if (!blob?.buffer) {
    throw httpError(404, 'Stored file content is unavailable.');
  }

  const safeMime = row.mime_type || blob.contentType || 'application/octet-stream';
  const baseMime = safeMime.split(';')[0].trim().toLowerCase();
  const canInline = INLINE_SAFE_MIME_TYPES.has(baseMime);

  return {
    buffer: blob.buffer,
    filename: sanitizeOriginalFilename(row.filename || row.title || 'download'),
    mimeType: safeMime,
    canInline,
  };
}

export async function deleteNoteItem(
  userId,
  itemId,
  { dbClient = db, localDir = NOTES_LOCAL_DIR, env = process.env, fetchImpl = fetch } = {}
) {
  const existing = await dbClient.queryOne(
    'SELECT id, storage_filename FROM note_items WHERE id = ? AND user_id = ?',
    [String(itemId || '').trim(), userId]
  );
  if (!existing) throw httpError(404, 'Note or file not found.');

  await dbClient.execute('DELETE FROM note_items WHERE id = ? AND user_id = ?', [
    existing.id,
    userId,
  ]);

  if (existing.storage_filename) {
    await deleteCategoryFile({
      category: NOTES_STORAGE_CATEGORY,
      filename: existing.storage_filename,
      localDir,
      ownerUserId: userId,
      dbClient,
      env,
      fetchImpl,
    }).catch(() => {});
  }

  return { deleted: true, itemId: existing.id };
}
