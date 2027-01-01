import crypto from 'node:crypto';
import db from '../database/db.js';

export function safeJsonParse(raw, fallback, context = 'projectController') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[SafeJsonParse] Malformed JSON in ${context}:`, err.message);
    return fallback;
  }
}

export async function listProjects(req, res, next) {
  try {
    const rows = await db.query(
      `SELECT id, name, description, active_file, files_json, created_at, updated_at
       FROM projects
       WHERE user_id = ?
       ORDER BY updated_at DESC
       LIMIT 100`,
      [req.user.id]
    );

    const projects = rows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      activeFile: p.active_file,
      files: safeJsonParse(p.files_json, [], `projects:${p.id}`),
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));

    res.json({ projects });
  } catch (err) {
    next(err);
  }
}

const MAX_PROJECT_FILES = 100;
const MAX_PROJECT_SERIALIZED_BYTES = 2 * 1024 * 1024;

function validateProjectFiles(files, { requireNonEmpty = false } = {}) {
  if (!Array.isArray(files)) {
    return { ok: false, error: 'Project files must be an array.' };
  }
  if (requireNonEmpty && files.length === 0) {
    return { ok: false, error: 'Project must contain at least one file.' };
  }
  if (files.length > MAX_PROJECT_FILES) {
    return { ok: false, error: `Project cannot exceed ${MAX_PROJECT_FILES} files.` };
  }
  const normalized = [];
  for (const f of files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      return { ok: false, error: 'Each project file must be an object.' };
    }
    const name = String(f.name || '').trim().slice(0, 180);
    if (!name) {
      return { ok: false, error: 'Each project file must have a valid name.' };
    }
    normalized.push({
      id: typeof f.id === 'string' && f.id.trim() ? f.id.trim().slice(0, 120) : crypto.randomUUID(),
      name,
      language: typeof f.language === 'string' ? f.language.slice(0, 40) : 'plaintext',
      content: typeof f.content === 'string' ? f.content : '',
    });
  }
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PROJECT_SERIALIZED_BYTES) {
    return { ok: false, error: 'Project exceeds the 2 MB maximum size limit.' };
  }
  return { ok: true, files: normalized, serialized };
}

function validateActiveFile(activeFile) {
  if (activeFile === null || activeFile === undefined || activeFile === '') return null;
  if (typeof activeFile !== 'string') return undefined;
  return activeFile.trim().slice(0, 180) || null;
}

export async function createProject(req, res, next) {
  try {
    const { name, description = '', activeFile = null, files = [] } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Project name is required.' });
    }
    const filesCheck = validateProjectFiles(files, { requireNonEmpty: true });
    if (!filesCheck.ok) {
      return res.status(400).json({ error: filesCheck.error });
    }
    const cleanActiveFile = validateActiveFile(activeFile);
    if (cleanActiveFile === undefined) {
      return res.status(400).json({ error: 'activeFile must be a string or null.' });
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO projects (id, user_id, name, description, active_file, files_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.user.id,
        cleanName.slice(0, 120),
        String(description).slice(0, 500),
        cleanActiveFile,
        filesCheck.serialized,
        now,
        now,
      ]
    );

    return res.status(201).json({
      project: {
        id,
        name: cleanName.slice(0, 120),
        description: String(description).slice(0, 500),
        activeFile: cleanActiveFile,
        files: filesCheck.files,
      },
    });
  } catch (err) {
    return next(err);
  }
}

export async function updateProject(req, res, next) {
  try {
    const { id } = req.params;
    const { name, description = '', activeFile = null, files = [] } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Project name is required.' });
    }
    const filesCheck = validateProjectFiles(files, { requireNonEmpty: false });
    if (!filesCheck.ok) {
      return res.status(400).json({ error: filesCheck.error });
    }
    const cleanActiveFile = validateActiveFile(activeFile);
    if (cleanActiveFile === undefined) {
      return res.status(400).json({ error: 'activeFile must be a string or null.' });
    }

    const now = new Date().toISOString();
    const result = await db.execute(
      `UPDATE projects
       SET name = ?, description = ?, active_file = ?, files_json = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [
        cleanName.slice(0, 120),
        String(description).slice(0, 500),
        cleanActiveFile,
        filesCheck.serialized,
        now,
        id,
        req.user.id,
      ]
    );

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Project not found.' });
    }
    return res.json({ updated: true, id });
  } catch (err) {
    return next(err);
  }
}

export async function deleteProject(req, res, next) {
  try {
    const { id } = req.params;
    const result = await db.execute(
      'DELETE FROM projects WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Project not found.' });
    }
    return res.json({ deleted: true, id });
  } catch (err) {
    return next(err);
  }
}
