import {
  createNoteFolder,
  createNoteItem,
  deleteNoteFolder,
  deleteNoteItem,
  getNoteItem,
  getNotesSummaryCounts,
  listNoteFolders,
  listNoteItems,
  readNoteFileBlob,
  updateNoteFolder,
  updateNoteItem,
  uploadNoteFile,
} from '../services/notesService.js';

export async function bootstrapNotesHandler(req, res, next) {
  try {
    const folders = await listNoteFolders(req.user.id, { ensureDefaults: true });
    const [allItems, counts] = await Promise.all([
      listNoteItems(req.user.id, {
        sortBy: 'updated_at',
        sortDir: 'desc',
        limit: 200,
        includeFullContent: false,
      }),
      getNotesSummaryCounts(req.user.id),
    ]);
    const recentItems = allItems.slice(0, 8);
    return res.json({
      folders,
      items: allItems,
      recentItems,
      summary: {
        totalFolders: folders.length,
        totalItems: counts.totalItems,
        favorites: counts.favorites,
        prompts: counts.prompts,
        totalBytes: counts.totalBytes,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function listNoteFoldersHandler(req, res, next) {
  try {
    const folders = await listNoteFolders(req.user.id, { ensureDefaults: true });
    return res.json({ folders });
  } catch (err) {
    return next(err);
  }
}

export async function createNoteFolderHandler(req, res, next) {
  try {
    const folder = await createNoteFolder(req.user.id, {
      name: req.body?.name,
      parentId: req.body?.parentId || null,
      icon: req.body?.icon,
    });
    return res.status(201).json({ folder });
  } catch (err) {
    return next(err);
  }
}

export async function updateNoteFolderHandler(req, res, next) {
  try {
    const folder = await updateNoteFolder(req.user.id, req.params.id, req.body || {});
    return res.json({ folder });
  } catch (err) {
    return next(err);
  }
}

export async function deleteNoteFolderHandler(req, res, next) {
  try {
    const result = await deleteNoteFolder(req.user.id, req.params.id);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

export async function listNoteItemsHandler(req, res, next) {
  try {
    const items = await listNoteItems(req.user.id, {
      folderId: req.query.folderId || null,
      recursive: req.query.recursive === 'true',
      search: req.query.search || '',
      itemType: req.query.itemType || '',
      favoritesOnly: req.query.favoritesOnly === 'true',
      sortBy: req.query.sortBy || 'updated_at',
      sortDir: req.query.sortDir || 'desc',
      limit: req.query.limit,
      offset: req.query.offset,
      includeFullContent: req.query.includeContent === 'true',
    });
    return res.json({ items });
  } catch (err) {
    return next(err);
  }
}

export async function getNoteItemHandler(req, res, next) {
  try {
    const item = await getNoteItem(req.user.id, req.params.id);
    return res.json({ item });
  } catch (err) {
    return next(err);
  }
}

export async function createNoteItemHandler(req, res, next) {
  try {
    const item = await createNoteItem(req.user.id, req.body || {});
    return res.status(201).json({ item });
  } catch (err) {
    return next(err);
  }
}

export async function updateNoteItemHandler(req, res, next) {
  try {
    const item = await updateNoteItem(req.user.id, req.params.id, req.body || {});
    return res.json({ item });
  } catch (err) {
    return next(err);
  }
}

export async function deleteNoteItemHandler(req, res, next) {
  try {
    const result = await deleteNoteItem(req.user.id, req.params.id);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

export async function uploadNoteFilesHandler(req, res, next) {
  try {
    const files = Array.isArray(req.files)
      ? req.files
      : req.file
        ? [req.file]
        : [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Please select at least one file to upload.' });
    }
    const folderId = req.body?.folderId || null;
    const tags = req.body?.tags || '';
    const title = files.length === 1 ? req.body?.title || '' : '';
    const items = [];
    const errors = [];
    for (const file of files) {
      try {
        const created = await uploadNoteFile(req.user.id, {
          folderId,
          file,
          title,
          tags,
        });
        items.push(created);
      } catch (err) {
        errors.push({
          filename: file?.originalname || 'file',
          error: err?.message || 'Upload failed.',
          status: Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 400,
        });
      }
    }
    if (items.length === 0 && errors.length > 0) {
      const allQuota = errors.every((e) => e.status === 413);
      const httpStatus = allQuota ? 413 : errors[0].status || 400;
      return res.status(httpStatus).json({
        error: errors[0].error,
        errors: errors.map(({ filename, error, status }) => ({ filename, error, status })),
      });
    }
    return res.status(201).json({ items, errors });
  } catch (err) {
    return next(err);
  }
}

export async function downloadNoteFileHandler(req, res, next) {
  try {
    const file = await readNoteFileBlob(req.user.id, req.params.id);
    const wantsInline = req.query.inline === '1' || req.query.inline === 'true';
    const disposition = wantsInline && file.canInline ? 'inline' : 'attachment';
    const asciiSafe = file.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encodedName = encodeURIComponent(file.filename);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${asciiSafe}"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(file.buffer);
  } catch (err) {
    return next(err);
  }
}
