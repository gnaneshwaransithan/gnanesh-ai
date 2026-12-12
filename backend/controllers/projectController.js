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
       ORDER BY updated_at DESC`,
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

export async function createProject(req, res, next) {
  try {
    const { name, description = '', activeFile = null, files = [] } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Project name is required.' });
    }
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Project must contain at least one file.' });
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
        activeFile,
        JSON.stringify(files),
        now,
        now,
      ]
    );

    return res.status(201).json({
      project: {
        id,
        name: cleanName.slice(0, 120),
        description: String(description).slice(0, 500),
        activeFile,
        files,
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

    const now = new Date().toISOString();
    const result = await db.execute(
      `UPDATE projects
       SET name = ?, description = ?, active_file = ?, files_json = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [
        cleanName.slice(0, 120),
        String(description).slice(0, 500),
        activeFile,
        JSON.stringify(files),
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
