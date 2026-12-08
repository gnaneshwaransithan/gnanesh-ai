import crypto from 'node:crypto';
import db from '../database/db.js';

export function listProjects(_req, res) {
  const rows = db
    .prepare(
      `SELECT id, name, description, active_file, files_json, created_at, updated_at
       FROM projects
       ORDER BY datetime(updated_at) DESC`
    )
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      activeFile: p.active_file,
      files: JSON.parse(p.files_json),
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));

  res.json({ projects: rows });
}

export function createProject(req, res) {
  const { name, description = '', activeFile = null, files = [] } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return res.status(400).json({ error: 'Project name is required.' });
  }
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'Project must contain at least one file.' });
  }

  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO projects (id, name, description, active_file, files_json)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, cleanName.slice(0, 120), String(description).slice(0, 500), activeFile, JSON.stringify(files));

  return res.status(201).json({
    project: {
      id,
      name: cleanName.slice(0, 120),
      description: String(description).slice(0, 500),
      activeFile,
      files,
    },
  });
}

export function updateProject(req, res) {
  const { id } = req.params;
  const { name, description = '', activeFile = null, files = [] } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return res.status(400).json({ error: 'Project name is required.' });
  }

  const result = db
    .prepare(
      `UPDATE projects
       SET name = ?, description = ?, active_file = ?, files_json = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(cleanName.slice(0, 120), String(description).slice(0, 500), activeFile, JSON.stringify(files), id);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Project not found.' });
  }
  return res.json({ updated: true, id });
}

export function deleteProject(req, res) {
  const { id } = req.params;
  const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Project not found.' });
  }
  return res.json({ deleted: true, id });
}
