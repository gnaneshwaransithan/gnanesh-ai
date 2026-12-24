import crypto from 'node:crypto';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import db from '../database/db.js';
import { parseUploadedDocument, sanitizeDocFilename } from './documentParser.js';
import { analyzeResumeAgainstJob, normalizeSubmittedPortfolioUrl } from './resumeAnalysisService.js';
import {
  RESUME_STORAGE_ROOT,
  SCANNED_PDF_ERROR_MESSAGE,
  getShortlistJobById,
  isPdfMagicBytes,
  listShortlistJobs,
} from './resumeShortlisterService.js';
import {
  UNCONFIGURED_JOB_ID,
  formatJobNotConfiguredMessage,
} from './roleJobMatcher.js';
import { resolveRoleRequirements } from './roleRequirementLibrary.js';
import {
  deleteResumePdf,
  readResumePdf,
  storeResumePdf,
} from './objectStorageService.js';

export const SERVICE_ACCOUNT_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
].join(' ');

export const GOOGLE_SHEETS_SYNC_SOURCE = 'google_sheets_sync';
export const MAX_SYNC_PDF_BYTES = 5 * 1024 * 1024;
const GOOGLE_API_TIMEOUT_MS = 15000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

let tokenCache = {
  email: '',
  accessToken: '',
  expiresAtMs: 0,
};

const activeConnectionSyncs = new Set();
let autoSyncTimer = null;

function isUniqueConstraintError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT' ||
    /unique constraint|duplicate key/i.test(msg)
  );
}

function createAbortSignal(timeoutMs = GOOGLE_API_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

export function clearServiceAccountTokenCache() {
  tokenCache = { email: '', accessToken: '', expiresAtMs: 0 };
}

export function getServiceAccountConfig(env = process.env) {
  const email = String(env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const rawKey = String(env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '').trim();
  const privateKey = rawKey.replace(/\\n/g, '\n');
  const configured = Boolean(email && privateKey);
  return {
    configured,
    email: configured ? email : null,
    privateKey: configured ? privateKey : null,
  };
}

export async function getServiceAccountAccessToken({
  env = process.env,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  const { configured, email, privateKey } = getServiceAccountConfig(env);
  if (!configured) {
    const err = new Error('Service Account not configured by admin.');
    err.status = 503;
    throw err;
  }

  if (
    tokenCache.accessToken &&
    tokenCache.email === email &&
    nowMs < tokenCache.expiresAtMs - 60_000
  ) {
    return tokenCache.accessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const assertion = jwt.sign(
    {
      iss: email,
      scope: SERVICE_ACCOUNT_SCOPES,
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    },
    privateKey,
    { algorithm: 'RS256' }
  );

  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
    signal: createAbortSignal(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const err = new Error(
      data.error_description || data.error || 'Failed to authenticate Google Service Account.'
    );
    err.status = res.status >= 400 ? res.status : 502;
    throw err;
  }

  const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
  tokenCache = {
    email,
    accessToken: data.access_token,
    expiresAtMs: nowMs + expiresInSec * 1000,
  };
  return data.access_token;
}

export function extractSpreadsheetId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  // Standard Google Sheets URL: https://docs.google.com/spreadsheets/d/<ID>/edit...
  const urlMatch = raw.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,80})/i);
  if (urlMatch) return urlMatch[1];
  // Direct ID fallback only if strict format matches
  if (/^[a-zA-Z0-9_-]{25,80}$/.test(raw)) return raw;
  return null;
}

export function parseGoogleFormUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return { valid: false, error: 'Google Form URL is required.' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { valid: false, error: 'Please enter a valid Google Form URL.' };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'docs.google.com') {
    return { valid: false, error: 'URL must be a valid https://docs.google.com/forms/... link.' };
  }
  // Public respondent link: /forms/d/e/<PUB_ID>/viewform
  const pubMatch = parsed.pathname.match(/^\/forms\/d\/e\/([a-zA-Z0-9_-]{15,120})(?:\/.*)?$/);
  if (pubMatch) {
    return {
      valid: true,
      url: raw,
      isPublicViewUrl: true,
      formId: null,
      publicFormId: pubMatch[1],
    };
  }
  // Editor link: /forms/d/<FORM_ID>/edit
  const editMatch = parsed.pathname.match(/^\/forms\/d\/([a-zA-Z0-9_-]{15,120})(?:\/.*)?$/);
  if (editMatch) {
    return {
      valid: true,
      url: raw,
      isPublicViewUrl: false,
      formId: editMatch[1],
      publicFormId: null,
    };
  }
  return {
    valid: false,
    error: 'Invalid Google Form URL. Expected https://docs.google.com/forms/d/...',
  };
}

export async function tryLookupLinkedSheetId(accessToken, formId, fetchImpl = fetch) {
  if (!formId || !accessToken) {
    return { linkedSheetId: null, reason: 'No form editor ID available.' };
  }
  try {
    const url = `https://forms.googleapis.com/v1/forms/${encodeURIComponent(
      formId
    )}?fields=linkedSheetId,info.title`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: createAbortSignal(10000),
    });
    if (!res.ok) {
      return {
        linkedSheetId: null,
        reason: `Google Forms API returned HTTP ${res.status}. Provide the linked Response Sheet URL once.`,
      };
    }
    const data = await res.json().catch(() => ({}));
    return {
      linkedSheetId: data?.linkedSheetId || null,
      formTitle: data?.info?.title || null,
      reason: data?.linkedSheetId
        ? null
        : 'This Google Form is not yet linked to a Response Sheet.',
    };
  } catch (err) {
    return {
      linkedSheetId: null,
      reason: err?.message || 'Unable to query Google Forms API automatically.',
    };
  }
}

export function extractDriveFileId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const pathMatch = raw.match(/\/d\/([a-zA-Z0-9_-]{10,80})/);
  if (pathMatch) return pathMatch[1];
  const queryMatch = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,80})/);
  if (queryMatch) return queryMatch[1];
  return null;
}

export function suggestColumnMapping(headers = []) {
  const pick = (patterns) => {
    for (const h of headers) {
      const clean = String(h || '').trim();
      if (!clean) continue;
      if (patterns.some((re) => re.test(clean))) return clean;
    }
    return '';
  };
  return {
    fullName: pick([/full\s*name/i, /^name$/i, /candidate\s*name/i, /applicant\s*name/i]),
    email: pick([/email/i, /e-mail/i, /mail\s*address/i]),
    phone: pick([/phone/i, /mobile/i, /contact/i, /whatsapp/i, /tel/i]),
    department: pick([/department/i, /team/i, /division/i]),
    appliedPosition: pick([/position/i, /role/i, /job\s*title/i, /applying\s*for/i, /designation/i]),
    experience: pick([/experience/i, /years/i, /yoe/i]),
    skills: pick([/skill/i, /tech\s*stack/i, /competenc/i]),
    portfolioUrl: pick([/portfolio/i, /linkedin/i, /github/i, /website/i, /behance/i]),
    resumeUrl: pick([/resume/i, /\bcv\b/i, /pdf/i, /upload/i, /drive/i]),
    appliedAt: pick([/timestamp/i, /submitted/i, /date/i, /applied/i]),
  };
}

function mapConnectionRow(row) {
  if (!row) return null;
  let columnMapping = {};
  try {
    columnMapping = row.column_mapping_json ? JSON.parse(row.column_mapping_json) : {};
  } catch {
    columnMapping = {};
  }
  const formUrl = typeof columnMapping?._formUrl === 'string' ? columnMapping._formUrl : '';
  return {
    id: row.id,
    userId: row.user_id,
    jobId: row.job_id,
    authMode: row.auth_mode || 'service_account',
    serviceAccountEmail: row.google_email || '',
    formUrl,
    spreadsheetId: row.spreadsheet_id || '',
    spreadsheetName: row.spreadsheet_name || '',
    worksheetName: row.worksheet_name || 'Form Responses 1',
    columnMapping,
    autoSyncEnabled: Boolean(row.auto_sync_enabled),
    status: row.status || 'active',
    lastSyncedAt: row.last_synced_at || null,
    lastError: row.last_error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function fetchSpreadsheetMetadata(accessToken, spreadsheetId, fetchImpl = fetch) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId
  )}?fields=properties.title,sheets.properties(title,sheetId,gridProperties)`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: createAbortSignal(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      data?.error?.message || `Unable to access Google Sheet (HTTP ${res.status}).`
    );
    err.status = res.status;
    throw err;
  }
  const tabs = Array.isArray(data?.sheets)
    ? data.sheets.map((s) => ({
        title: s?.properties?.title || 'Sheet1',
        sheetId: s?.properties?.sheetId ?? 0,
      }))
    : [{ title: 'Sheet1', sheetId: 0 }];
  return {
    spreadsheetName: data?.properties?.title || spreadsheetId,
    tabs,
  };
}

async function fetchWorksheetValues(accessToken, spreadsheetId, worksheetName, fetchImpl = fetch) {
  const range = encodeURIComponent(`'${String(worksheetName || 'Sheet1').replace(/'/g, "''")}'!A1:ZZ5000`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId
  )}/values/${range}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: createAbortSignal(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      data?.error?.message || `Unable to read worksheet rows (HTTP ${res.status}).`
    );
    err.status = res.status;
    throw err;
  }
  const values = Array.isArray(data?.values) ? data.values : [];
  const headers = Array.isArray(values[0])
    ? values[0].map((h) => String(h ?? '').trim())
    : [];
  const rows = values.slice(1);
  return { headers, rows };
}

async function downloadDrivePdf(accessToken, fileId, fetchImpl = fetch) {
  if (!fileId || !/^[a-zA-Z0-9_-]{10,80}$/.test(fileId)) {
    const err = new Error('Invalid Google Drive file ID.');
    err.status = 400;
    throw err;
  }

  // Strictly fetch only from Google Drive v3 API endpoint (prevents SSRF).
  const metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?fields=name,mimeType,size`;
  const metaRes = await fetchImpl(metaUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: createAbortSignal(),
  });
  const meta = await metaRes.json().catch(() => ({}));
  if (!metaRes.ok) {
    const msg =
      metaRes.status === 403 || metaRes.status === 404
        ? 'Drive PDF not accessible. Please share the Google Form upload folder with the Service Account email as Viewer.'
        : meta?.error?.message || `Google Drive metadata error (HTTP ${metaRes.status}).`;
    const err = new Error(msg);
    err.status = metaRes.status;
    throw err;
  }

  const declaredSize = Number(meta?.size || 0);
  if (declaredSize > MAX_SYNC_PDF_BYTES) {
    const err = new Error('Resume PDF exceeds the 5 MB size limit.');
    err.status = 400;
    throw err;
  }

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    fileId
  )}?alt=media`;
  const mediaRes = await fetchImpl(mediaUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: createAbortSignal(25000),
  });
  if (!mediaRes.ok) {
    const err = new Error(
      mediaRes.status === 403 || mediaRes.status === 404
        ? 'Drive PDF download blocked. Ensure the resume upload folder is shared with the Service Account email as Viewer.'
        : `Failed to download Drive PDF (HTTP ${mediaRes.status}).`
    );
    err.status = mediaRes.status;
    throw err;
  }

  // Stream-cap download body so oversized files without accurate metadata size cannot OOM the server
  let buffer;
  if (mediaRes.body && typeof mediaRes.body.getReader === 'function') {
    const reader = mediaRes.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_SYNC_PDF_BYTES) {
          await reader.cancel().catch(() => {});
          const err = new Error('Resume PDF exceeds the 5 MB size limit.');
          err.status = 400;
          throw err;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    buffer = Buffer.concat(chunks);
  } else {
    const arrayBuf = await mediaRes.arrayBuffer();
    buffer = Buffer.from(arrayBuf);
  }
  if (buffer.length === 0) {
    const err = new Error('Downloaded resume PDF is empty.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > MAX_SYNC_PDF_BYTES) {
    const err = new Error('Resume PDF exceeds the 5 MB size limit.');
    err.status = 400;
    throw err;
  }
  if (!isPdfMagicBytes(buffer)) {
    const err = new Error('Downloaded file is not a valid PDF (invalid signature).');
    err.status = 400;
    throw err;
  }

  let filename = sanitizeDocFilename(meta?.name || `resume-${fileId.slice(0, 8)}.pdf`);
  if (!filename.toLowerCase().endsWith('.pdf')) {
    filename = `${filename}.pdf`;
  }
  return { buffer, filename };
}

export async function listGoogleSheetConnections(
  userId,
  { jobId, centralized = false } = {},
  dbClient = db
) {
  const params = [];
  let sql = `SELECT * FROM shortlist_google_connections
             WHERE auth_mode = 'service_account' AND status != 'disconnected'`;
  if (!centralized) {
    sql += ' AND user_id = ?';
    params.push(userId);
  }
  if (jobId) {
    sql += ' AND job_id = ?';
    params.push(String(jobId));
  }
  sql += ' ORDER BY updated_at DESC';
  const rows = await dbClient.query(sql, params);
  return (rows || []).map(mapConnectionRow);
}

export async function verifyAndConnectSheet(
  userId,
  { jobId, spreadsheetUrl, formUrl = '', worksheetName, autoSyncEnabled = true } = {},
  { dbClient = db, env = process.env, fetchImpl = fetch } = {}
) {
  const config = getServiceAccountConfig(env);
  if (!config.configured) {
    const err = new Error('Service Account not configured by admin.');
    err.status = 503;
    throw err;
  }

  const cleanJobId = String(jobId || '').trim();
  if (!cleanJobId) {
    const err = new Error('Please select a target job opening.');
    err.status = 400;
    throw err;
  }
  const job = await getShortlistJobById(userId, cleanJobId, dbClient);
  if (!job) {
    const err = new Error('Target job opening not found.');
    err.status = 404;
    throw err;
  }

  const spreadsheetId = extractSpreadsheetId(spreadsheetUrl);
  if (!spreadsheetId) {
    const err = new Error(
      'Invalid Google Sheet URL. Paste a link like https://docs.google.com/spreadsheets/d/...'
    );
    err.status = 400;
    throw err;
  }

  // Enforce strict per-spreadsheet ownership lock across users
  const existingOwner = await dbClient.queryOne(
    'SELECT id, user_id, status FROM shortlist_google_connections WHERE spreadsheet_id = ?',
    [spreadsheetId]
  );
  if (existingOwner && existingOwner.user_id !== userId) {
    const err = new Error('This Google Spreadsheet is already connected to another account.');
    err.status = 403;
    throw err;
  }

  const accessToken = await getServiceAccountAccessToken({ env, fetchImpl });

  let meta;
  try {
    meta = await fetchSpreadsheetMetadata(accessToken, spreadsheetId, fetchImpl);
  } catch (err) {
    if (err.status === 403 || err.status === 404) {
      const shareErr = new Error(
        `Cannot access this spreadsheet. Please share it with ${config.email} as Viewer and try again.`
      );
      shareErr.status = err.status;
      throw shareErr;
    }
    throw err;
  }

  const selectedTab = String(worksheetName || meta.tabs[0]?.title || 'Sheet1').trim();
  const { headers } = await fetchWorksheetValues(accessToken, spreadsheetId, selectedTab, fetchImpl);
  const mapping = {
    ...suggestColumnMapping(headers),
    ...(formUrl ? { _formUrl: String(formUrl).trim().slice(0, 500) } : {}),
  };
  const now = new Date().toISOString();

  if (existingOwner && existingOwner.user_id === userId) {
    await dbClient.execute(
      `UPDATE shortlist_google_connections
       SET job_id = ?, auth_mode = 'service_account', google_email = ?,
           spreadsheet_name = ?, worksheet_name = ?, column_mapping_json = ?,
           auto_sync_enabled = ?, status = 'active', last_error = NULL, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [
        job.id,
        config.email,
        meta.spreadsheetName,
        selectedTab,
        JSON.stringify(mapping),
        autoSyncEnabled ? 1 : 0,
        now,
        existingOwner.id,
        userId,
      ]
    );
    const updated = await dbClient.queryOne(
      'SELECT * FROM shortlist_google_connections WHERE id = ? AND user_id = ?',
      [existingOwner.id, userId]
    );
    return {
      connection: mapConnectionRow(updated),
      tabs: meta.tabs,
      headers,
    };
  }

  const id = `gconn_${crypto.randomUUID()}`;
  try {
    await dbClient.execute(
      `INSERT INTO shortlist_google_connections
        (id, user_id, job_id, auth_mode, google_email, spreadsheet_id, spreadsheet_name, worksheet_name,
         column_mapping_json, auto_sync_enabled, status, created_at, updated_at)
       VALUES (?, ?, ?, 'service_account', ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [
        id,
        userId,
        job.id,
        config.email,
        spreadsheetId,
        meta.spreadsheetName,
        selectedTab,
        JSON.stringify(mapping),
        autoSyncEnabled ? 1 : 0,
        now,
        now,
      ]
    );
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const conflictErr = new Error('This Google Spreadsheet is already connected to another account.');
      conflictErr.status = 403;
      throw conflictErr;
    }
    throw err;
  }

  const inserted = await dbClient.queryOne(
    'SELECT * FROM shortlist_google_connections WHERE id = ? AND user_id = ?',
    [id, userId]
  );
  return {
    connection: mapConnectionRow(inserted),
    tabs: meta.tabs,
    headers,
  };
}

export async function connectGoogleForm(
  userId,
  { jobId, formUrl, spreadsheetUrl = '', worksheetName, autoSyncEnabled = true } = {},
  { dbClient = db, env = process.env, fetchImpl = fetch } = {}
) {
  const formCheck = parseGoogleFormUrl(formUrl);
  if (!formCheck.valid) {
    const err = new Error(formCheck.error);
    err.status = 400;
    throw err;
  }

  const config = getServiceAccountConfig(env);
  if (!config.configured) {
    const err = new Error('Service Account not configured by admin.');
    err.status = 503;
    throw err;
  }

  let resolvedSheetUrl = String(spreadsheetUrl || '').trim();
  let autoDetected = false;

  if (!resolvedSheetUrl) {
    if (formCheck.isPublicViewUrl) {
      return {
        connected: false,
        needsResponseSheetUrl: true,
        serviceAccountEmail: config.email,
        formInfo: formCheck,
        message:
          'Google does not expose the linked Response Sheet from a public /viewform link. Please paste the linked Google Response Sheet URL once below.',
      };
    }

    const accessToken = await getServiceAccountAccessToken({ env, fetchImpl });
    const lookup = await tryLookupLinkedSheetId(accessToken, formCheck.formId, fetchImpl);
    if (!lookup.linkedSheetId) {
      return {
        connected: false,
        needsResponseSheetUrl: true,
        serviceAccountEmail: config.email,
        formInfo: formCheck,
        message:
          lookup.reason ||
          'Could not automatically detect the linked Response Sheet. Please paste it once below.',
      };
    }
    resolvedSheetUrl = `https://docs.google.com/spreadsheets/d/${lookup.linkedSheetId}/edit`;
    autoDetected = true;
  }

  const connected = await verifyAndConnectSheet(
    userId,
    {
      jobId,
      spreadsheetUrl: resolvedSheetUrl,
      formUrl: formCheck.url,
      worksheetName,
      autoSyncEnabled,
    },
    { dbClient, env, fetchImpl }
  );

  return {
    connected: true,
    autoDetected,
    formInfo: formCheck,
    ...connected,
  };
}

export async function disconnectGoogleSheetConnection(
  userId,
  connectionId,
  dbClient = db,
  { centralized = false } = {}
) {
  const existing = centralized
    ? await dbClient.queryOne(
        `SELECT id, user_id FROM shortlist_google_connections
         WHERE id = ? AND auth_mode = 'service_account'`,
        [connectionId]
      )
    : await dbClient.queryOne(
        `SELECT id, user_id FROM shortlist_google_connections
         WHERE id = ? AND user_id = ? AND auth_mode = 'service_account'`,
        [connectionId, userId]
      );
  if (!existing) {
    const err = new Error('Google Sheet connection not found.');
    err.status = 404;
    throw err;
  }
  const now = new Date().toISOString();
  // Preserve spreadsheet_id so ownership lock persists even after disconnect, and never delete candidates.
  await dbClient.execute(
    `UPDATE shortlist_google_connections
     SET status = 'disconnected', auto_sync_enabled = 0, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [now, connectionId, existing.user_id]
  );
  return { disconnected: true, connectionId };
}

function mapRowValues(headers, rowArr, mapping) {
  const obj = {};
  headers.forEach((h, i) => {
    const key = String(h || '').trim();
    if (key) obj[key] = rowArr[i] !== undefined ? String(rowArr[i] ?? '').trim() : '';
  });
  const pick = (field) => {
    const col = mapping?.[field];
    return col ? String(obj[col] ?? '').trim() : '';
  };
  const department = pick('department');
  return {
    fullName: pick('fullName') || 'Unnamed Applicant',
    email: pick('email').toLowerCase(),
    phone: pick('phone'),
    department,
    appliedPosition: pick('appliedPosition') || department,
    experience: pick('experience') || 'Not specified',
    skills: pick('skills'),
    portfolioUrl: pick('portfolioUrl'),
    resumeUrl: pick('resumeUrl'),
    appliedAt: pick('appliedAt'),
  };
}

export async function syncConnectionRows(
  userId,
  connectionId,
  {
    triggerType = 'manual',
    centralized = false,
    dbClient = db,
    env = process.env,
    fetchImpl = fetch,
    storageRoot = RESUME_STORAGE_ROOT,
    parseDocImpl = parseUploadedDocument,
    analyzeImpl = analyzeResumeAgainstJob,
  } = {}
) {
  if (activeConnectionSyncs.has(connectionId)) {
    const err = new Error('Sync is already running for this Google Sheet.');
    err.status = 409;
    throw err;
  }

  const conn = centralized
    ? await dbClient.queryOne(
        `SELECT * FROM shortlist_google_connections
         WHERE id = ? AND auth_mode = 'service_account' AND status != 'disconnected'`,
        [connectionId]
      )
    : await dbClient.queryOne(
        `SELECT * FROM shortlist_google_connections
         WHERE id = ? AND user_id = ? AND auth_mode = 'service_account' AND status != 'disconnected'`,
        [connectionId, userId]
      );
  if (!conn) {
    const err = new Error('Active Google Sheet connection not found.');
    err.status = 404;
    throw err;
  }
  const ownerUserId = conn.user_id || userId;
  const allJobs = await listShortlistJobs(ownerUserId, dbClient, {
    includeAll: centralized,
  });

  activeConnectionSyncs.add(connectionId);
  const runId = `sync_${crypto.randomUUID()}`;
  const startedAt = new Date().toISOString();
  let totalRows = 0;
  let importedCount = 0;
  let skippedDuplicateCount = 0;
  let failedCount = 0;
  let lastErrorMsg = null;

  await dbClient.execute(
    `INSERT INTO shortlist_sync_runs
      (id, user_id, connection_id, trigger_type, status, total_rows, imported_count, skipped_duplicate_count, failed_count, started_at)
     VALUES (?, ?, ?, ?, 'running', 0, 0, 0, 0, ?)`,
    [runId, ownerUserId, connectionId, triggerType, startedAt]
  );

  try {
    const accessToken = await getServiceAccountAccessToken({ env, fetchImpl });
    const { headers, rows } = await fetchWorksheetValues(
      accessToken,
      conn.spreadsheet_id,
      conn.worksheet_name,
      fetchImpl
    );

    let mapping = {};
    try {
      mapping = conn.column_mapping_json ? JSON.parse(conn.column_mapping_json) : {};
    } catch {
      mapping = {};
    }
    if (!mapping || Object.values(mapping).every((v) => !v)) {
      mapping = suggestColumnMapping(headers);
    }

    totalRows = rows.length;

    for (let i = 0; i < rows.length; i += 1) {
      const rowArr = Array.isArray(rows[i]) ? rows[i] : [];
      if (rowArr.every((cell) => !String(cell ?? '').trim())) continue;

      const rowNumber = i + 2;
      const sourceRowKey = `${conn.spreadsheet_id}:${conn.worksheet_name}:row:${rowNumber}`;

      // Duplicate row prevention before downloading PDF or calling Gemini.
      // Safe retry: if a previous attempt failed (Drive 404 / missing PDF, unconfigured JD,
      // or transient AI failure — NOT scanned PDF), allow manual/initial sync to retry and
      // UPDATE that exact existing row (zero duplicates).
      const existingByRow = await dbClient.queryOne(
        `SELECT id, status, job_id, resume_storage_path, resume_filename, analysis_error
         FROM shortlist_candidates
         WHERE user_id = ? AND source_connection_id = ? AND source_row_key = ?`,
        [ownerUserId, connectionId, sourceRowKey]
      );
      const isExistingScannedPdf = /scanned or image-only pdf/i.test(
        String(existingByRow?.analysis_error || '')
      );
      const isRetryableFailedRow =
        Boolean(existingByRow) &&
        existingByRow.status === 'failed' &&
        !isExistingScannedPdf &&
        (triggerType === 'manual' || triggerType === 'initial');

      if (existingByRow && !isRetryableFailedRow) {
        skippedDuplicateCount += 1;
        continue;
      }

      const rowData = mapRowValues(headers, rowArr, mapping);
      const normalizedPortfolio = normalizeSubmittedPortfolioUrl(rowData.portfolioUrl);
      const portfolioUrlValue = normalizedPortfolio?.url || null;
      const appliedRoleLabel = String(rowData.appliedPosition || rowData.department || '').trim();
      const matchedJob = appliedRoleLabel
        ? resolveRoleRequirements(appliedRoleLabel, allJobs)
        : allJobs.find((j) => j.id === conn.job_id) || null;
      const targetJobId = matchedJob ? matchedJob.id : UNCONFIGURED_JOB_ID;
      const email = EMAIL_RE.test(rowData.email) ? rowData.email : null;
      const submittedSkills = String(rowData.skills || '')
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 40);

      let appliedAt = new Date().toISOString();
      if (rowData.appliedAt) {
        const parsedDate = new Date(rowData.appliedAt);
        if (!Number.isNaN(parsedDate.getTime())) appliedAt = parsedDate.toISOString();
      }

      const fileId = extractDriveFileId(rowData.resumeUrl);
      const candidateId = isRetryableFailedRow ? existingByRow.id : `cand_${crypto.randomUUID()}`;
      const nowIso = new Date().toISOString();

      if (!fileId) {
        failedCount += 1;
        lastErrorMsg = `Row ${rowNumber}: No valid Google Drive resume link found.`;
        if (isRetryableFailedRow) {
          await dbClient.execute(
            `UPDATE shortlist_candidates
             SET job_id = ?, applied_position = ?, portfolio_url = ?, status = 'failed', analysis_error = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
            [targetJobId, (appliedRoleLabel || 'Unspecified Role').slice(0, 120), portfolioUrlValue, lastErrorMsg, nowIso, candidateId, ownerUserId]
          );
        } else {
          await dbClient.execute(
            `INSERT INTO shortlist_candidates
              (id, user_id, job_id, full_name, email, phone, experience_label, applied_position,
               submitted_skills_json, portfolio_url, status, analysis_error, source, source_connection_id, source_row_key,
               applied_at, sheet_sync_status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?, 'synced', ?, ?)`,
            [
              candidateId,
              ownerUserId,
              targetJobId,
              rowData.fullName.slice(0, 120),
              email,
              rowData.phone || null,
              rowData.experience.slice(0, 100),
              (appliedRoleLabel || 'Unspecified Role').slice(0, 120),
              JSON.stringify(submittedSkills),
              portfolioUrlValue,
              lastErrorMsg,
              GOOGLE_SHEETS_SYNC_SOURCE,
              connectionId,
              sourceRowKey,
              appliedAt,
              nowIso,
              nowIso,
            ]
          );
        }
        continue;
      }

      let pdfData = null;
      let reusedExistingPdf = false;
      if (isRetryableFailedRow && existingByRow?.resume_storage_path) {
        try {
          const existingBuf = await readResumePdf({
            storageRef: existingByRow.resume_storage_path,
            storageRoot,
            ownerUserId,
            dbClient,
            env,
            fetchImpl,
          });
          if (existingBuf) {
            reusedExistingPdf = true;
            pdfData = {
              buffer: existingBuf,
              filename:
                existingByRow.resume_filename || path.basename(existingByRow.resume_storage_path),
            };
          }
        } catch {
          reusedExistingPdf = false;
          pdfData = null;
        }
      }
      if (!pdfData) {
        try {
          pdfData = await downloadDrivePdf(accessToken, fileId, fetchImpl);
        } catch (dlErr) {
          failedCount += 1;
          lastErrorMsg = dlErr?.message || `Row ${rowNumber}: Drive PDF download failed.`;
          if (isRetryableFailedRow) {
            await dbClient.execute(
              `UPDATE shortlist_candidates
               SET job_id = ?, applied_position = ?, portfolio_url = ?, status = 'failed', analysis_error = ?, drive_file_id = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`,
              [targetJobId, (appliedRoleLabel || 'Unspecified Role').slice(0, 120), portfolioUrlValue, lastErrorMsg, fileId, nowIso, candidateId, ownerUserId]
            );
          } else {
            await dbClient.execute(
              `INSERT INTO shortlist_candidates
                (id, user_id, job_id, full_name, email, phone, experience_label, applied_position,
                 submitted_skills_json, portfolio_url, status, analysis_error, source, source_connection_id, source_row_key,
                 applied_at, drive_file_id, sheet_sync_status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?, ?, 'synced', ?, ?)`,
              [
                candidateId,
                ownerUserId,
                targetJobId,
                rowData.fullName.slice(0, 120),
                email,
                rowData.phone || null,
                rowData.experience.slice(0, 100),
                (appliedRoleLabel || 'Unspecified Role').slice(0, 120),
                JSON.stringify(submittedSkills),
                portfolioUrlValue,
                lastErrorMsg,
                GOOGLE_SHEETS_SYNC_SOURCE,
                connectionId,
                sourceRowKey,
                appliedAt,
                fileId,
                nowIso,
                nowIso,
              ]
            );
          }
          continue;
        }
      }

      const sha256 = crypto.createHash('sha256').update(pdfData.buffer).digest('hex');
      const existingBySha = await dbClient.queryOne(
        `SELECT id FROM shortlist_candidates
         WHERE user_id = ? AND job_id = ? AND resume_sha256 = ? AND id != ?`,
        [ownerUserId, targetJobId, sha256, candidateId]
      );
      if (existingBySha) {
        skippedDuplicateCount += 1;
        continue;
      }

      const storagePath =
        reusedExistingPdf && existingByRow?.resume_storage_path
          ? existingByRow.resume_storage_path
          : await storeResumePdf({
              userId: ownerUserId,
              candidateId,
              buffer: pdfData.buffer,
              storageRoot,
              maxBytes: MAX_SYNC_PDF_BYTES,
              dbClient,
              env,
              fetchImpl,
            });

      // If no role-specific Job Description is configured, NEVER score against WordPress or another role.
      if (!matchedJob) {
        const missingMsg = formatJobNotConfiguredMessage(appliedRoleLabel);
        failedCount += 1;
        lastErrorMsg = missingMsg;
        try {
          if (isRetryableFailedRow) {
            await dbClient.execute(
              `UPDATE shortlist_candidates
               SET job_id = ?, applied_position = ?, portfolio_url = ?, resume_storage_path = ?, resume_sha256 = ?,
                   resume_size_bytes = ?, match_score = NULL, ai_summary = '', status = 'failed',
                   analysis_error = ?, drive_file_id = ?, updated_at = ?
               WHERE id = ? AND user_id = ?`,
              [
                UNCONFIGURED_JOB_ID,
                (appliedRoleLabel || 'Unspecified Role').slice(0, 120),
                portfolioUrlValue,
                storagePath,
                sha256,
                pdfData.buffer.length,
                missingMsg,
                fileId,
                nowIso,
                candidateId,
                ownerUserId,
              ]
            );
          } else {
            await dbClient.execute(
              `INSERT INTO shortlist_candidates
                (id, user_id, job_id, full_name, email, phone, experience_label, applied_position,
                 submitted_skills_json, portfolio_url, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes,
                 match_score, ai_summary, status, analysis_error, source, source_connection_id, source_row_key,
                 applied_at, drive_file_id, sheet_sync_status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', 'failed', ?, ?, ?, ?, ?, ?, 'synced', ?, ?)`,
              [
                candidateId,
                ownerUserId,
                UNCONFIGURED_JOB_ID,
                rowData.fullName.slice(0, 120),
                email,
                rowData.phone || null,
                rowData.experience.slice(0, 100),
                (appliedRoleLabel || 'Unspecified Role').slice(0, 120),
                JSON.stringify(submittedSkills),
                portfolioUrlValue,
                pdfData.filename,
                storagePath,
                sha256,
                pdfData.buffer.length,
                missingMsg,
                GOOGLE_SHEETS_SYNC_SOURCE,
                connectionId,
                sourceRowKey,
                appliedAt,
                fileId,
                nowIso,
                nowIso,
              ]
            );
          }
        } catch (insErr) {
          if (storagePath !== existingByRow?.resume_storage_path) {
            try {
              await deleteResumePdf({
                storageRef: storagePath,
                storageRoot,
                ownerUserId,
                dbClient,
                env,
                fetchImpl,
              });
            } catch {
              // ignore cleanup failure
            }
          }
          if (isUniqueConstraintError(insErr)) {
            skippedDuplicateCount += 1;
            continue;
          }
          throw insErr;
        }
        continue;
      }

      const job = matchedJob;

      try {
        if (isRetryableFailedRow) {
          await dbClient.execute(
            `UPDATE shortlist_candidates
             SET job_id = ?, full_name = ?, email = ?, phone = ?, experience_label = ?, applied_position = ?,
                 submitted_skills_json = ?, portfolio_url = ?, resume_filename = ?, resume_storage_path = ?,
                 resume_sha256 = ?, resume_size_bytes = ?, status = 'processing',
                 analysis_error = NULL, drive_file_id = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
            [
              job.id,
              rowData.fullName.slice(0, 120),
              email,
              rowData.phone || null,
              rowData.experience.slice(0, 100),
              (appliedRoleLabel || job.title).slice(0, 120),
              JSON.stringify(submittedSkills),
              portfolioUrlValue,
              pdfData.filename,
              storagePath,
              sha256,
              pdfData.buffer.length,
              fileId,
              nowIso,
              candidateId,
              ownerUserId,
            ]
          );
        } else {
          await dbClient.execute(
            `INSERT INTO shortlist_candidates
              (id, user_id, job_id, full_name, email, phone, experience_label, applied_position,
               submitted_skills_json, portfolio_url, resume_filename, resume_storage_path, resume_sha256, resume_size_bytes,
               status, source, source_connection_id, source_row_key, applied_at, drive_file_id,
               sheet_sync_status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?, ?, 'synced', ?, ?)`,
            [
              candidateId,
              ownerUserId,
              job.id,
              rowData.fullName.slice(0, 120),
              email,
              rowData.phone || null,
              rowData.experience.slice(0, 100),
              (appliedRoleLabel || job.title).slice(0, 120),
              JSON.stringify(submittedSkills),
              portfolioUrlValue,
              pdfData.filename,
              storagePath,
              sha256,
              pdfData.buffer.length,
              GOOGLE_SHEETS_SYNC_SOURCE,
              connectionId,
              sourceRowKey,
              appliedAt,
              fileId,
              nowIso,
              nowIso,
            ]
          );
        }
      } catch (insErr) {
        if (storagePath !== existingByRow?.resume_storage_path) {
          try {
            await deleteResumePdf({
              storageRef: storagePath,
              storageRoot,
              ownerUserId,
              dbClient,
              env,
              fetchImpl,
            });
          } catch {
            // ignore cleanup failure
          }
        }
        if (isUniqueConstraintError(insErr)) {
          skippedDuplicateCount += 1;
          continue;
        }
        throw insErr;
      }

      try {
        const parsed = await parseDocImpl({
          originalname: pdfData.filename,
          mimetype: 'application/pdf',
          size: pdfData.buffer.length,
          buffer: pdfData.buffer,
        });
        if (parsed?.metadata?.isScannedPdf === true) {
          const scanErr = new Error(SCANNED_PDF_ERROR_MESSAGE);
          scanErr.status = 400;
          throw scanErr;
        }
        const extractedText = String(parsed?.extractedText || '').trim();
        const analysis = await analyzeImpl({
          resumeText: extractedText,
          job,
          portfolioUrl: portfolioUrlValue,
        });
        const analyzedAt = new Date().toISOString();

        await dbClient.execute(
          `UPDATE shortlist_candidates
           SET extracted_text = ?, match_score = ?, score_breakdown_json = ?,
               matched_skills_json = ?, partial_skills_json = ?, missing_skills_json = ?,
               key_strengths_json = ?, missing_evidence_json = ?, education_summary = ?,
               ai_summary = ?, analysis_model = ?, status = ?, analysis_error = NULL,
               analyzed_at = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
          [
            extractedText,
            analysis.matchScore,
            JSON.stringify(analysis.scoreBreakdown),
            JSON.stringify(analysis.matchedSkills),
            JSON.stringify(analysis.partialSkills),
            JSON.stringify(analysis.missingSkills),
            JSON.stringify(analysis.keyStrengths),
            JSON.stringify(analysis.missingEvidence),
            analysis.educationSummary,
            analysis.aiSummary,
            analysis.analysisModel,
            analysis.recommendedStatus,
            analyzedAt,
            analyzedAt,
            candidateId,
            ownerUserId,
          ]
        );
        importedCount += 1;
      } catch (aiErr) {
        failedCount += 1;
        lastErrorMsg = aiErr?.message || 'AI resume analysis failed.';
        await dbClient.execute(
          `UPDATE shortlist_candidates
           SET status = 'failed', analysis_error = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
          [lastErrorMsg, new Date().toISOString(), candidateId, ownerUserId]
        );
      }
    }

    const finishedAt = new Date().toISOString();
    const runStatus = failedCount > 0 && importedCount === 0 ? 'failed' : 'completed';

    await dbClient.execute(
      `UPDATE shortlist_sync_runs
       SET status = ?, total_rows = ?, imported_count = ?, skipped_duplicate_count = ?,
           failed_count = ?, error_message = ?, finished_at = ?
       WHERE id = ?`,
      [runStatus, totalRows, importedCount, skippedDuplicateCount, failedCount, lastErrorMsg, finishedAt, runId]
    );
    await dbClient.execute(
      `UPDATE shortlist_google_connections
       SET last_synced_at = ?, last_error = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [finishedAt, lastErrorMsg, finishedAt, connectionId, ownerUserId]
    );

    return {
      runId,
      status: runStatus,
      totalRows,
      importedCount,
      skippedDuplicateCount,
      failedCount,
      lastError: lastErrorMsg,
      syncedAt: finishedAt,
    };
  } catch (err) {
    const finishedAt = new Date().toISOString();
    const msg = err?.message || 'Google Sheet sync failed.';
    await dbClient.execute(
      `UPDATE shortlist_sync_runs
       SET status = 'failed', total_rows = ?, imported_count = ?, skipped_duplicate_count = ?,
           failed_count = ?, error_message = ?, finished_at = ?
       WHERE id = ?`,
      [totalRows, importedCount, skippedDuplicateCount, failedCount, msg, finishedAt, runId]
    );
    await dbClient.execute(
      `UPDATE shortlist_google_connections
       SET last_error = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [msg.slice(0, 400), finishedAt, connectionId, ownerUserId]
    );
    throw err;
  } finally {
    activeConnectionSyncs.delete(connectionId);
  }
}

let autoSyncCycleInProgress = false;

export async function recoverStaleShortlisterSyncs({
  dbClient = db,
  staleAfterMs = 15 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const cutoffIso = new Date(nowMs - staleAfterMs).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const runsRes = await dbClient.execute(
    `UPDATE shortlist_sync_runs
     SET status = 'failed',
         error_message = 'Sync interrupted by server restart.',
         finished_at = ?
     WHERE status = 'running' AND started_at < ?`,
    [nowIso, cutoffIso]
  );
  const candRes = await dbClient.execute(
    `UPDATE shortlist_candidates
     SET status = 'failed',
         analysis_error = 'AI analysis interrupted by server restart. Click Retry Analysis.',
         updated_at = ?
     WHERE status = 'processing' AND updated_at < ?`,
    [nowIso, cutoffIso]
  );
  return {
    recoveredRuns: runsRes?.changes ?? 0,
    recoveredCandidates: candRes?.changes ?? 0,
  };
}

export async function runAutoSyncCycle({ dbClient = db, env = process.env, fetchImpl = fetch } = {}) {
  const { configured } = getServiceAccountConfig(env);
  if (!configured) return { skipped: true, reason: 'not_configured', syncedConnections: 0 };
  if (autoSyncCycleInProgress) return { skipped: true, reason: 'already_running', syncedConnections: 0 };

  autoSyncCycleInProgress = true;
  try {
    const active = await dbClient.query(
      `SELECT id, user_id FROM shortlist_google_connections
       WHERE auth_mode = 'service_account' AND status = 'active' AND auto_sync_enabled = 1`
    );
    let syncedConnections = 0;
    for (const conn of active || []) {
      if (activeConnectionSyncs.has(conn.id)) continue;
      try {
        await syncConnectionRows(conn.user_id, conn.id, {
          triggerType: 'auto',
          centralized: true,
          dbClient,
          env,
          fetchImpl,
        });
        syncedConnections += 1;
      } catch (err) {
        console.error(`[GoogleSheetAutoSync] Connection ${conn.id} failed:`, err?.message || 'Unknown error');
      }
    }
    return { skipped: false, syncedConnections };
  } finally {
    autoSyncCycleInProgress = false;
  }
}

export function startGoogleSheetAutoSync(intervalMs = 5 * 60 * 1000) {
  if (autoSyncTimer) return autoSyncTimer;
  if (!getServiceAccountConfig().configured) return null;

  autoSyncTimer = setInterval(() => {
    runAutoSyncCycle().catch((err) => {
      console.error('[GoogleSheetAutoSync] Cycle error:', err?.message || 'Unknown error');
    });
  }, intervalMs);
  if (typeof autoSyncTimer.unref === 'function') {
    autoSyncTimer.unref();
  }
  return autoSyncTimer;
}

export function stopGoogleSheetAutoSync() {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
}

/**
 * Read-through recovery for a Google Form candidate whose cached PDF is missing
 * from local/ephemeral/remote storage, using the stored drive_file_id and Service Account.
 * Persists the recovered PDF via storeResumePdf() and updates DB metadata atomically.
 */
export async function recoverDriveResumePdf({
  candidateRow,
  dbClient = db,
  storageRoot = RESUME_STORAGE_ROOT,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const candidateId = String(candidateRow?.id || '').trim();
  const ownerUserId = String(candidateRow?.user_id || '').trim();
  const fileId = String(candidateRow?.drive_file_id || '').trim();
  if (!candidateId || !ownerUserId || !fileId) {
    return null;
  }

  const { configured } = getServiceAccountConfig(env);
  if (!configured) {
    return null;
  }

  const accessToken = await getServiceAccountAccessToken({ env, fetchImpl });
  const pdfData = await downloadDrivePdf(accessToken, fileId, fetchImpl);
  if (!pdfData?.buffer || !isPdfMagicBytes(pdfData.buffer) || pdfData.buffer.length > MAX_SYNC_PDF_BYTES) {
    return null;
  }

  const sha256 = crypto.createHash('sha256').update(pdfData.buffer).digest('hex');
  const storagePath = await storeResumePdf({
    userId: ownerUserId,
    candidateId,
    buffer: pdfData.buffer,
    storageRoot,
    maxBytes: MAX_SYNC_PDF_BYTES,
    dbClient,
    env,
    fetchImpl,
  });

  await dbClient.execute(
    `UPDATE shortlist_candidates
     SET resume_storage_path = ?,
         resume_sha256 = ?,
         resume_size_bytes = ?,
         resume_filename = COALESCE(NULLIF(resume_filename, ''), ?),
         updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [storagePath, sha256, pdfData.buffer.length, pdfData.filename, new Date().toISOString(), candidateId, ownerUserId]
  );

  return {
    buffer: pdfData.buffer,
    storageRef: storagePath,
    filename: pdfData.filename,
    sizeBytes: pdfData.buffer.length,
    sha256,
    recovered: true,
  };
}
