import crypto from 'node:crypto';
import db from '../database/db.js';

const SENSITIVE_KEY_RE = /password|secret|token|private.?key|api.?key|hash|authorization|cookie/i;

function sanitizeMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (v === undefined) continue;
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      clean[k] = v;
    } else if (typeof v === 'string') {
      clean[k] = v.slice(0, 300);
    } else if (Array.isArray(v)) {
      clean[k] = v.slice(0, 20).map((item) => String(item ?? '').slice(0, 100));
    }
  }
  return clean;
}

export async function recordAuditLog(
  {
    actor = null,
    targetType = 'system',
    targetId = null,
    targetLabel = null,
    action,
    reason = null,
    metadata = {},
  } = {},
  dbClient = db
) {
  const cleanAction = String(action || '').trim();
  if (!cleanAction) return null;

  const id = `audit_${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  const safeMeta = sanitizeMetadata(metadata);
  const cleanReason = reason ? String(reason).trim().slice(0, 500) : null;

  await dbClient.execute(
    `INSERT INTO audit_logs
      (id, actor_user_id, actor_email, actor_role, target_type, target_id, target_label, action, reason, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      actor?.id || null,
      actor?.email || null,
      actor?.role || null,
      String(targetType || 'system').slice(0, 40),
      targetId ? String(targetId).slice(0, 120) : null,
      targetLabel ? String(targetLabel).slice(0, 160) : null,
      cleanAction.slice(0, 80),
      cleanReason,
      JSON.stringify(safeMeta),
      createdAt,
    ]
  );

  return { id, action: cleanAction, createdAt };
}

export async function listAuditLogs(
  { targetType = '', action = '', search = '', page = 1, limit = 50 } = {},
  dbClient = db
) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const offset = (safePage - 1) * safeLimit;

  const whereParts = [];
  const params = [];
  const tFilter = String(targetType || '').trim().toLowerCase();
  const aFilter = String(action || '').trim().toLowerCase();
  const q = String(search || '').trim().toLowerCase();

  if (tFilter && tFilter !== 'all') {
    whereParts.push('LOWER(target_type) = ?');
    params.push(tFilter);
  }
  if (aFilter && aFilter !== 'all') {
    whereParts.push('LOWER(action) = ?');
    params.push(aFilter);
  }
  if (q) {
    const likePattern = `%${q}%`;
    whereParts.push(
      '(LOWER(COALESCE(actor_email, \'\')) LIKE ? OR LOWER(COALESCE(target_label, \'\')) LIKE ? OR LOWER(COALESCE(target_id, \'\')) LIKE ? OR LOWER(COALESCE(action, \'\')) LIKE ? OR LOWER(COALESCE(reason, \'\')) LIKE ?)'
    );
    params.push(likePattern, likePattern, likePattern, likePattern, likePattern);
  }

  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const countRow = await dbClient.queryOne(
    `SELECT COUNT(*) AS cnt FROM audit_logs ${whereSql}`,
    params
  );
  const total = Number(countRow?.cnt) || 0;

  const rows = await dbClient.query(
    `SELECT id, actor_user_id, actor_email, actor_role, target_type, target_id, target_label, action, reason, metadata_json, created_at
     FROM audit_logs
     ${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );

  const logs = (rows || []).map((r) => {
    let metadata = {};
    try {
      metadata = r.metadata_json ? JSON.parse(r.metadata_json) : {};
    } catch {
      metadata = {};
    }
    return {
      id: r.id,
      actorUserId: r.actor_user_id || null,
      actorEmail: r.actor_email || 'System',
      actorRole: r.actor_role || null,
      targetType: r.target_type,
      targetId: r.target_id || null,
      targetLabel: r.target_label || null,
      action: r.action,
      reason: r.reason || null,
      metadata,
      createdAt: r.created_at,
    };
  });

  return {
    logs,
    total,
    page: safePage,
    limit: safeLimit,
  };
}
