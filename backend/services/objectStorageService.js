import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import db from '../database/db.js';

export const R2_REF_PREFIX = 'r2://';
export const PG_REF_PREFIX = 'pg://';
export const DEFAULT_PG_STORAGE_WARN_BYTES = 700 * 1024 * 1024; // 700 MB warning for 1 GB Neon Free
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const DEFAULT_R2_REGION = 'auto';
const DEFAULT_SIGNED_URL_TTL_SECONDS = 300;
const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

function createTimeoutSignal(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return controller.signal;
}

export function sanitizeKeySegment(segment) {
  return String(segment || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Validate an object key strictly to prevent path traversal and malformed keys.
 */
export function validateObjectKey(key) {
  const clean = String(key || '').trim();
  if (!clean) {
    const err = new Error('Storage object key is required.');
    err.status = 400;
    throw err;
  }
  if (
    clean.startsWith('/') ||
    clean.includes('\\') ||
    clean.includes('\0') ||
    clean.includes('//')
  ) {
    const err = new Error('Invalid storage object key.');
    err.status = 400;
    throw err;
  }
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !/^[a-zA-Z0-9._-]+$/.test(seg)) {
      const err = new Error('Invalid storage object key segment.');
      err.status = 400;
      throw err;
    }
  }
  return clean;
}

export function buildObjectKey(category, ...segments) {
  const safeCat = sanitizeKeySegment(category);
  const safeSegs = segments.map((s) => sanitizeKeySegment(s)).filter(Boolean);
  return validateObjectKey([safeCat, ...safeSegs].join('/'));
}

export function isR2Ref(storageRef) {
  return typeof storageRef === 'string' && storageRef.startsWith(R2_REF_PREFIX);
}

export function toR2Ref(key) {
  return `${R2_REF_PREFIX}${validateObjectKey(key)}`;
}

export function parseR2Ref(storageRef) {
  if (!isR2Ref(storageRef)) return null;
  return validateObjectKey(storageRef.slice(R2_REF_PREFIX.length));
}

export function isPgRef(storageRef) {
  return typeof storageRef === 'string' && storageRef.startsWith(PG_REF_PREFIX);
}

export function toPgRef(key) {
  return `${PG_REF_PREFIX}${validateObjectKey(key)}`;
}

export function parsePgRef(storageRef) {
  if (!isPgRef(storageRef)) return null;
  return validateObjectKey(storageRef.slice(PG_REF_PREFIX.length));
}

export function getPostgresStorageWarnBytes(env = process.env) {
  const raw = Number(env.POSTGRES_STORAGE_WARN_BYTES || DEFAULT_PG_STORAGE_WARN_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : DEFAULT_PG_STORAGE_WARN_BYTES;
}

export function getR2Config(env = process.env) {
  const accountId = String(env.R2_ACCOUNT_ID || '').trim();
  const rawEndpoint = String(env.R2_ENDPOINT || '').trim().replace(/\/+$/, '');
  const endpoint = rawEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const bucket = String(env.R2_BUCKET_NAME || '').trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || '').trim();
  const region = String(env.R2_REGION || DEFAULT_R2_REGION).trim() || DEFAULT_R2_REGION;
  const ttlRaw = Number(env.R2_SIGNED_URL_TTL_SECONDS || DEFAULT_SIGNED_URL_TTL_SECONDS);
  const signedUrlTtlSeconds = Number.isFinite(ttlRaw)
    ? Math.min(3600, Math.max(60, Math.round(ttlRaw)))
    : DEFAULT_SIGNED_URL_TTL_SECONDS;

  const missing = [];
  if (!endpoint) missing.push('R2_ACCOUNT_ID or R2_ENDPOINT');
  if (!bucket) missing.push('R2_BUCKET_NAME');
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');

  let parsedEndpoint = null;
  if (endpoint) {
    try {
      parsedEndpoint = new URL(endpoint);
      if (parsedEndpoint.protocol !== 'https:' && env.NODE_ENV === 'production') {
        missing.push('R2_ENDPOINT (must use https:// in production)');
      }
    } catch {
      missing.push('R2_ENDPOINT (invalid URL)');
    }
  }

  return {
    configured: missing.length === 0,
    missing,
    accountId,
    endpoint,
    host: parsedEndpoint?.host || '',
    basePath: parsedEndpoint?.pathname?.replace(/\/+$/, '') || '',
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    signedUrlTtlSeconds,
  };
}

export function isR2Configured(env = process.env) {
  return getR2Config(env).configured;
}

export function getActiveStorageProvider(env = process.env) {
  const explicit = String(env.STORAGE_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'r2') return 'r2';
  if (explicit === 'postgres' || explicit === 'pg' || explicit === 'postgresql') return 'postgres';
  if (explicit === 'local') return 'local';
  if (isR2Configured(env)) return 'r2';
  return 'local';
}

export function isUsingR2(env = process.env) {
  return getActiveStorageProvider(env) === 'r2';
}

export function isUsingPostgresStorage(env = process.env) {
  return getActiveStorageProvider(env) === 'postgres';
}

/**
 * Fail fast in production so Gnanesh AI never silently falls back to ephemeral disk storage.
 */
export function assertProductionStorageConfigured(env = process.env) {
  const provider = getActiveStorageProvider(env);
  const isProd = env.NODE_ENV === 'production';

  if (provider === 'r2') {
    const cfg = getR2Config(env);
    if (!cfg.configured) {
      throw new Error(
        `[Storage] FATAL: STORAGE_PROVIDER=r2 is set, but missing Cloudflare R2 configuration: ${cfg.missing.join(', ')}.`
      );
    }
    return { provider: 'r2', persistent: true };
  }

  if (provider === 'postgres') {
    const hasDbUrl = Boolean(String(env.DATABASE_URL || '').trim());
    if (isProd && !hasDbUrl) {
      throw new Error(
        '[Storage] FATAL: STORAGE_PROVIDER=postgres requires DATABASE_URL to be configured in production.'
      );
    }
    return { provider: 'postgres', persistent: true };
  }

  if (isProd) {
    const explicitEphemeral = String(env.ALLOW_EPHEMERAL_STORAGE || '').trim().toLowerCase() === 'true';
    if (!explicitEphemeral) {
      throw new Error(
        '[Storage] FATAL: NODE_ENV=production requires persistent storage (set STORAGE_PROVIDER=postgres with DATABASE_URL, or STORAGE_PROVIDER=r2 with R2 credentials). Refusing to silently fall back to ephemeral filesystem storage.'
      );
    }
    console.warn(
      '[Storage] WARNING: ALLOW_EPHEMERAL_STORAGE=true is enabled in production. Uploaded files will be LOST on container restart/redeploy.'
    );
  }

  return { provider: 'local', persistent: false };
}

export function getStorageHealth(env = process.env) {
  const provider = getActiveStorageProvider(env);
  const cfg = getR2Config(env);
  if (provider === 'r2') {
    return {
      provider: 'r2',
      configured: cfg.configured,
      persistent: cfg.configured,
      bucketConfigured: Boolean(cfg.bucket),
    };
  }
  if (provider === 'postgres') {
    return {
      provider: 'postgres',
      configured: true,
      persistent: true,
      bucketConfigured: false,
      warnThresholdBytes: getPostgresStorageWarnBytes(env),
    };
  }
  return {
    provider: 'local',
    configured: true,
    persistent: env.NODE_ENV !== 'production',
    bucketConfigured: false,
  };
}

export async function getPostgresStorageUsage({ dbClient = db, env = process.env } = {}) {
  const warnThresholdBytes = getPostgresStorageWarnBytes(env);
  try {
    const row = await dbClient.queryOne(
      'SELECT COUNT(*) AS blob_count, COALESCE(SUM(size_bytes), 0) AS blob_bytes FROM file_blobs'
    );
    const blobCount = Number(row?.blob_count || 0);
    const blobBytes = Number(row?.blob_bytes || 0);
    return {
      blobCount,
      blobBytes,
      warnThresholdBytes,
      nearLimit: blobBytes >= warnThresholdBytes,
    };
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('no such table') || msg.includes('does not exist')) {
      return { blobCount: 0, blobBytes: 0, warnThresholdBytes, nearLimit: false };
    }
    throw err;
  }
}

export async function pgPutObject({
  key,
  buffer,
  contentType = 'application/octet-stream',
  category = '',
  ownerUserId = null,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  dbClient = db,
  env = process.env,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Cannot store an empty file in PostgreSQL storage.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > maxBytes) {
    const err = new Error(`File exceeds maximum storage size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    err.status = 400;
    throw err;
  }

  const safeKey = validateObjectKey(key);
  const resolvedCategory = sanitizeKeySegment(category || safeKey.split('/')[0] || 'general');
  const computedSha = sha256Hex(buffer);
  const now = new Date().toISOString();

  await dbClient.execute(
    `INSERT INTO file_blobs (object_key, user_id, category, content_type, size_bytes, sha256, data, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (object_key) DO UPDATE SET
       user_id = COALESCE(EXCLUDED.user_id, file_blobs.user_id),
       category = EXCLUDED.category,
       content_type = EXCLUDED.content_type,
       size_bytes = EXCLUDED.size_bytes,
       sha256 = EXCLUDED.sha256,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at`,
    [safeKey, ownerUserId || null, resolvedCategory, contentType, buffer.length, computedSha, buffer, now, now]
  );

  // Best-effort storage warning if approaching threshold
  getPostgresStorageUsage({ dbClient, env })
    .then((usage) => {
      if (usage.nearLimit) {
        console.warn('[Storage] WARNING: PostgreSQL file_blobs nearing configured threshold', {
          blobBytes: usage.blobBytes,
          warnThresholdBytes: usage.warnThresholdBytes,
          blobCount: usage.blobCount,
        });
      }
    })
    .catch(() => {});

  return { key: safeKey, ref: toPgRef(safeKey), sizeBytes: buffer.length, sha256: computedSha };
}

export async function pgGetObject({ key, ownerUserId = null, dbClient = db }) {
  const safeKey = validateObjectKey(key);
  const row = await dbClient.queryOne(
    'SELECT object_key, user_id, category, content_type, size_bytes, sha256, data FROM file_blobs WHERE object_key = ?',
    [safeKey]
  );
  if (!row) return null;

  if (ownerUserId && row.user_id && String(row.user_id) !== String(ownerUserId)) {
    const err = new Error('Stored file ownership mismatch.');
    err.status = 403;
    throw err;
  }

  const buffer = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data || []);
  const actualSha = sha256Hex(buffer);
  if (row.sha256 && actualSha !== row.sha256) {
    const err = new Error('Stored file failed integrity verification.');
    err.status = 500;
    err.code = 'STORAGE_INTEGRITY_MISMATCH';
    throw err;
  }

  return {
    key: safeKey,
    buffer,
    contentType: row.content_type || 'application/octet-stream',
    contentLength: buffer.length,
    sha256: actualSha,
    userId: row.user_id || null,
  };
}

export async function pgHeadObject({ key, ownerUserId = null, dbClient = db }) {
  const safeKey = validateObjectKey(key);
  const row = await dbClient.queryOne(
    'SELECT object_key, user_id, content_type, size_bytes, sha256 FROM file_blobs WHERE object_key = ?',
    [safeKey]
  );
  if (!row) {
    return { exists: false, contentLength: 0, contentType: '', sha256: '' };
  }
  if (ownerUserId && row.user_id && String(row.user_id) !== String(ownerUserId)) {
    return { exists: false, contentLength: 0, contentType: '', sha256: '' };
  }
  return {
    exists: true,
    contentLength: Number(row.size_bytes || 0),
    contentType: row.content_type || '',
    sha256: row.sha256 || '',
  };
}

export async function pgDeleteObject({ key, ownerUserId = null, dbClient = db }) {
  const safeKey = validateObjectKey(key);
  if (ownerUserId) {
    const existing = await dbClient.queryOne(
      'SELECT user_id FROM file_blobs WHERE object_key = ?',
      [safeKey]
    );
    if (!existing) return { deleted: false, key: safeKey };
    if (existing.user_id && String(existing.user_id) !== String(ownerUserId)) {
      const err = new Error('Stored file ownership mismatch.');
      err.status = 403;
      throw err;
    }
  }
  const result = await dbClient.execute('DELETE FROM file_blobs WHERE object_key = ?', [safeKey]);
  return { deleted: Number(result?.changes || result?.rowCount || 0) > 0, key: safeKey };
}

function getSigningKey(secretAccessKey, dateStamp, region, service = 's3') {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function buildCanonicalUri(cfg, key) {
  const safeKey = validateObjectKey(key);
  const parts = [];
  if (cfg.basePath) {
    parts.push(...cfg.basePath.split('/').filter(Boolean).map(rfc3986Encode));
  }
  parts.push(rfc3986Encode(cfg.bucket));
  parts.push(...safeKey.split('/').map(rfc3986Encode));
  return `/${parts.join('/')}`;
}

export function signR2Request({
  method,
  key,
  payloadBuffer = null,
  contentType = '',
  env = process.env,
  now = new Date(),
}) {
  const cfg = getR2Config(env);
  if (!cfg.configured) {
    const err = new Error(
      `Cloudflare R2 storage is not configured (missing: ${cfg.missing.join(', ')}).`
    );
    err.status = 503;
    err.code = 'STORAGE_NOT_CONFIGURED';
    throw err;
  }

  const upperMethod = String(method || 'GET').toUpperCase();
  const payloadHash = payloadBuffer ? sha256Hex(payloadBuffer) : EMPTY_SHA256;
  const { amzDate, dateStamp } = formatAmzDate(now);
  const canonicalUri = buildCanonicalUri(cfg, key);

  const headerMap = {
    host: cfg.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) {
    headerMap['content-type'] = String(contentType);
  }

  const sortedNames = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedNames.map((k) => `${k}:${headerMap[k]}\n`).join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    upperMethod,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders = { ...headerMap, Authorization: authHeader };
  delete requestHeaders.host;

  return {
    url: `https://${cfg.host}${canonicalUri}`.replace(/^https:\/\//, new URL(cfg.endpoint).protocol + '//'),
    headers: requestHeaders,
  };
}

/**
 * Generate a short-lived SigV4 presigned GET URL for a private R2 object.
 */
export function getR2SignedReadUrl({
  key,
  expiresInSeconds,
  filename = '',
  inline = false,
  env = process.env,
  now = new Date(),
}) {
  const cfg = getR2Config(env);
  if (!cfg.configured) {
    const err = new Error('Cloudflare R2 storage is not configured.');
    err.status = 503;
    err.code = 'STORAGE_NOT_CONFIGURED';
    throw err;
  }

  const ttl = Number.isFinite(Number(expiresInSeconds))
    ? Math.min(3600, Math.max(60, Math.round(Number(expiresInSeconds))))
    : cfg.signedUrlTtlSeconds;

  const { amzDate, dateStamp } = formatAmzDate(now);
  const canonicalUri = buildCanonicalUri(cfg, key);
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;

  const queryParams = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(ttl),
    'X-Amz-SignedHeaders': 'host',
  };

  if (filename) {
    const cleanName = path.basename(String(filename)).replace(/["\r\n]/g, '_');
    const disp = inline ? 'inline' : 'attachment';
    queryParams['response-content-disposition'] = `${disp}; filename="${cleanName}"`;
  }

  const canonicalQueryString = Object.keys(queryParams)
    .sort()
    .map((k) => `${rfc3986Encode(k)}=${rfc3986Encode(queryParams[k])}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQueryString,
    `host:${cfg.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  const protocol = new URL(cfg.endpoint).protocol;
  return `${protocol}//${cfg.host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

function buildSafeR2Error(action, status) {
  const err = new Error(
    status === 403
      ? `Cloudflare R2 ${action} denied (HTTP 403). Verify bucket access key permissions.`
      : status === 404
        ? `Stored file not found in Cloudflare R2 (HTTP 404).`
        : `Cloudflare R2 ${action} failed (HTTP ${status}).`
  );
  err.status = status === 404 ? 404 : status === 403 ? 502 : 502;
  err.code = status === 404 ? 'STORAGE_NOT_FOUND' : 'STORAGE_ERROR';
  return err;
}

function normalizeEtag(rawEtag) {
  if (!rawEtag) return '';
  return String(rawEtag).trim().replace(/^W\//i, '').replace(/^"|"$/g, '').toLowerCase();
}

export async function r2PutObject({
  key,
  buffer,
  contentType = 'application/octet-stream',
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Cannot upload an empty file to storage.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > maxBytes) {
    const err = new Error(`File exceeds maximum storage size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    err.status = 400;
    throw err;
  }

  const safeKey = validateObjectKey(key);
  const { url, headers } = signR2Request({
    method: 'PUT',
    key: safeKey,
    payloadBuffer: buffer,
    contentType,
    env,
  });

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'PUT',
      headers,
      body: buffer,
      signal: createTimeoutSignal(),
    });
  } catch (networkErr) {
    const err = new Error(
      networkErr?.name === 'AbortError' || networkErr?.name === 'TimeoutError'
        ? 'Cloudflare R2 upload timed out.'
        : 'Unable to reach Cloudflare R2 storage for upload.'
    );
    err.status = 502;
    err.code = 'STORAGE_UNAVAILABLE';
    throw err;
  }

  if (!res.ok) {
    throw buildSafeR2Error('upload', res.status);
  }
  const etag = normalizeEtag(res.headers?.get?.('etag'));
  return { key: safeKey, ref: toR2Ref(safeKey), sizeBytes: buffer.length, etag };
}

export async function r2GetObject({ key, env = process.env, fetchImpl = fetch }) {
  const safeKey = validateObjectKey(key);
  const { url, headers } = signR2Request({ method: 'GET', key: safeKey, env });

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: createTimeoutSignal(),
    });
  } catch (networkErr) {
    const err = new Error(
      networkErr?.name === 'AbortError' || networkErr?.name === 'TimeoutError'
        ? 'Cloudflare R2 download timed out.'
        : 'Unable to reach Cloudflare R2 storage for download.'
    );
    err.status = 502;
    err.code = 'STORAGE_UNAVAILABLE';
    throw err;
  }

  if (res.status === 404) return null;
  if (!res.ok) {
    throw buildSafeR2Error('download', res.status);
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  return {
    key: safeKey,
    buffer,
    contentType: res.headers?.get?.('content-type') || 'application/octet-stream',
    contentLength: buffer.length,
  };
}

export async function r2HeadObject({ key, env = process.env, fetchImpl = fetch }) {
  const safeKey = validateObjectKey(key);
  const { url, headers } = signR2Request({ method: 'HEAD', key: safeKey, env });

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'HEAD',
      headers,
      signal: createTimeoutSignal(10000),
    });
  } catch {
    return { exists: false, contentLength: 0, contentType: '', etag: '' };
  }

  if (res.status === 404 || !res.ok) {
    return { exists: false, contentLength: 0, contentType: '', etag: '' };
  }
  return {
    exists: true,
    contentLength: Number(res.headers?.get?.('content-length') || 0),
    contentType: res.headers?.get?.('content-type') || '',
    etag: normalizeEtag(res.headers?.get?.('etag')),
  };
}

export async function r2DeleteObject({ key, env = process.env, fetchImpl = fetch }) {
  const safeKey = validateObjectKey(key);
  const { url, headers } = signR2Request({ method: 'DELETE', key: safeKey, env });

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'DELETE',
      headers,
      signal: createTimeoutSignal(15000),
    });
  } catch (networkErr) {
    const err = new Error(
      networkErr?.name === 'AbortError' || networkErr?.name === 'TimeoutError'
        ? 'Cloudflare R2 delete timed out.'
        : 'Unable to reach Cloudflare R2 storage for deletion.'
    );
    err.status = 502;
    err.code = 'STORAGE_UNAVAILABLE';
    throw err;
  }

  if (res.status === 404) return { deleted: false, key: safeKey };
  if (!res.ok) {
    throw buildSafeR2Error('delete', res.status);
  }
  return { deleted: true, key: safeKey };
}

/* -------------------------------------------------------------------------- */
/* High-level category helpers (seamlessly support R2 + local filesystem)     */
/* -------------------------------------------------------------------------- */

function resolveSafeLocalPath(localDir, filename) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
    const err = new Error('Invalid local filename.');
    err.status = 400;
    throw err;
  }
  const resolvedRoot = path.resolve(localDir);
  const resolvedPath = path.resolve(resolvedRoot, safeName);
  if (!resolvedPath.startsWith(resolvedRoot + path.sep)) {
    const err = new Error('Path traversal blocked.');
    err.status = 400;
    throw err;
  }
  return resolvedPath;
}

export async function storeCategoryFile({
  category,
  filename,
  buffer,
  contentType = 'application/octet-stream',
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  localDir,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Cannot store an empty file.');
    err.status = 400;
    throw err;
  }
  if (buffer.length > maxBytes) {
    const err = new Error(`File exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    err.status = 400;
    throw err;
  }

  const key = buildObjectKey(category, filename);
  if (isUsingR2(env)) {
    return r2PutObject({ key, buffer, contentType, maxBytes, env, fetchImpl });
  }
  if (isUsingPostgresStorage(env)) {
    return pgPutObject({ key, buffer, contentType, category, ownerUserId, maxBytes, dbClient, env });
  }

  await fs.promises.mkdir(localDir, { recursive: true });
  const filePath = resolveSafeLocalPath(localDir, filename);
  await fs.promises.writeFile(filePath, buffer);
  return { key, ref: filePath, sizeBytes: buffer.length };
}

export async function readCategoryFile({
  category,
  filename,
  localDir,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  const key = buildObjectKey(category, filename);
  if (isUsingR2(env)) {
    const obj = await r2GetObject({ key, env, fetchImpl });
    if (obj) return obj;
    // Allow seamless read fallback only during local development migrations
    if (env.NODE_ENV !== 'production' && localDir) {
      try {
        const localPath = resolveSafeLocalPath(localDir, filename);
        if (fs.existsSync(localPath)) {
          const buffer = await fs.promises.readFile(localPath);
          return { key, buffer, contentType: 'application/octet-stream', contentLength: buffer.length };
        }
      } catch {
        // ignore fallback errors
      }
    }
    return null;
  }
  if (isUsingPostgresStorage(env)) {
    const obj = await pgGetObject({ key, ownerUserId, dbClient });
    if (obj) return obj;
    if (env.NODE_ENV !== 'production' && localDir) {
      try {
        const localPath = resolveSafeLocalPath(localDir, filename);
        if (fs.existsSync(localPath)) {
          const buffer = await fs.promises.readFile(localPath);
          return { key, buffer, contentType: 'application/octet-stream', contentLength: buffer.length };
        }
      } catch {
        // ignore fallback errors
      }
    }
    return null;
  }

  const filePath = resolveSafeLocalPath(localDir, filename);
  if (!fs.existsSync(filePath)) return null;
  const buffer = await fs.promises.readFile(filePath);
  return { key, buffer, contentType: 'application/octet-stream', contentLength: buffer.length };
}

export async function categoryFileExists({
  category,
  filename,
  localDir,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  const key = buildObjectKey(category, filename);
  if (isUsingR2(env)) {
    const head = await r2HeadObject({ key, env, fetchImpl });
    if (head.exists) return true;
    // Match readCategoryFile() local fallback strictly outside production
    if (env.NODE_ENV !== 'production' && localDir) {
      try {
        const localPath = resolveSafeLocalPath(localDir, filename);
        return fs.existsSync(localPath);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (isUsingPostgresStorage(env)) {
    const head = await pgHeadObject({ key, ownerUserId, dbClient });
    if (head.exists) return true;
    if (env.NODE_ENV !== 'production' && localDir) {
      try {
        const localPath = resolveSafeLocalPath(localDir, filename);
        return fs.existsSync(localPath);
      } catch {
        return false;
      }
    }
    return false;
  }
  const filePath = resolveSafeLocalPath(localDir, filename);
  return fs.existsSync(filePath);
}

export async function deleteCategoryFile({
  category,
  filename,
  localDir,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  const key = buildObjectKey(category, filename);
  if (isUsingR2(env)) {
    return r2DeleteObject({ key, env, fetchImpl });
  }
  if (isUsingPostgresStorage(env)) {
    return pgDeleteObject({ key, ownerUserId, dbClient });
  }
  const filePath = resolveSafeLocalPath(localDir, filename);
  if (!fs.existsSync(filePath)) return { deleted: false, key };
  await fs.promises.unlink(filePath);
  return { deleted: true, key };
}

export async function getCategoryFileSize({
  category,
  filename,
  localDir,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  const key = buildObjectKey(category, filename);
  if (isUsingR2(env)) {
    const head = await r2HeadObject({ key, env, fetchImpl });
    return head.exists ? head.contentLength : 0;
  }
  if (isUsingPostgresStorage(env)) {
    const head = await pgHeadObject({ key, ownerUserId, dbClient });
    return head.exists ? head.contentLength : 0;
  }
  try {
    const filePath = resolveSafeLocalPath(localDir, filename);
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() ? Number(stat.size || 0) : 0;
  } catch {
    return 0;
  }
}

export async function storeResumePdf({
  userId,
  candidateId,
  buffer,
  storageRoot,
  maxBytes = 5 * 1024 * 1024,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  const safeUser = sanitizeKeySegment(userId);
  const safeCand = sanitizeKeySegment(candidateId);
  const key = buildObjectKey('resumes', safeUser, `${safeCand}.pdf`);

  if (isUsingR2(env)) {
    const res = await r2PutObject({
      key,
      buffer,
      contentType: 'application/pdf',
      maxBytes,
      env,
      fetchImpl,
    });
    return res.ref; // r2://resumes/<userId>/<candidateId>.pdf
  }
  if (isUsingPostgresStorage(env)) {
    const res = await pgPutObject({
      key,
      buffer,
      contentType: 'application/pdf',
      category: 'resumes',
      ownerUserId: userId,
      maxBytes,
      dbClient,
      env,
    });
    return res.ref; // pg://resumes/<userId>/<candidateId>.pdf
  }

  const userDir = path.join(storageRoot, safeUser);
  await fs.promises.mkdir(userDir, { recursive: true });
  const absPath = path.resolve(userDir, `${safeCand}.pdf`);
  if (!absPath.startsWith(path.resolve(storageRoot) + path.sep)) {
    const err = new Error('Resume path traversal blocked.');
    err.status = 400;
    throw err;
  }
  await fs.promises.writeFile(absPath, buffer);
  return absPath;
}

export async function readResumePdf({
  storageRef,
  storageRoot,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!storageRef) return null;
  if (isR2Ref(storageRef)) {
    const key = parseR2Ref(storageRef);
    // Defense-in-depth: enforce owner prefix when ownerUserId is supplied
    if (ownerUserId) {
      const expectedPrefix = `resumes/${sanitizeKeySegment(ownerUserId)}/`;
      if (!key.startsWith(expectedPrefix)) {
        const err = new Error('Resume ownership mismatch.');
        err.status = 403;
        throw err;
      }
    }
    const obj = await r2GetObject({ key, env, fetchImpl });
    return obj ? obj.buffer : null;
  }
  if (isPgRef(storageRef)) {
    const key = parsePgRef(storageRef);
    if (ownerUserId) {
      const expectedPrefix = `resumes/${sanitizeKeySegment(ownerUserId)}/`;
      if (!key.startsWith(expectedPrefix)) {
        const err = new Error('Resume ownership mismatch.');
        err.status = 403;
        throw err;
      }
    }
    const obj = await pgGetObject({ key, ownerUserId, dbClient });
    return obj ? obj.buffer : null;
  }

  const resolvedRoot = path.resolve(storageRoot);
  const resolvedPath = path.resolve(storageRef);
  if (!resolvedPath.startsWith(resolvedRoot + path.sep) || !fs.existsSync(resolvedPath)) {
    return null;
  }
  return fs.promises.readFile(resolvedPath);
}

export async function deleteResumePdf({
  storageRef,
  storageRoot,
  ownerUserId = null,
  dbClient = db,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!storageRef) return false;
  if (isR2Ref(storageRef)) {
    const key = parseR2Ref(storageRef);
    if (ownerUserId) {
      const expectedPrefix = `resumes/${sanitizeKeySegment(ownerUserId)}/`;
      if (!key.startsWith(expectedPrefix)) {
        const err = new Error('Resume ownership mismatch.');
        err.status = 403;
        throw err;
      }
    }
    const res = await r2DeleteObject({ key, env, fetchImpl });
    return Boolean(res.deleted);
  }
  if (isPgRef(storageRef)) {
    const key = parsePgRef(storageRef);
    if (ownerUserId) {
      const expectedPrefix = `resumes/${sanitizeKeySegment(ownerUserId)}/`;
      if (!key.startsWith(expectedPrefix)) {
        const err = new Error('Resume ownership mismatch.');
        err.status = 403;
        throw err;
      }
    }
    const res = await pgDeleteObject({ key, ownerUserId, dbClient });
    return Boolean(res.deleted);
  }

  const resolvedRoot = path.resolve(storageRoot);
  const resolvedPath = path.resolve(storageRef);
  if (resolvedPath.startsWith(resolvedRoot + path.sep) && fs.existsSync(resolvedPath)) {
    await fs.promises.unlink(resolvedPath);
    return true;
  }
  return false;
}
