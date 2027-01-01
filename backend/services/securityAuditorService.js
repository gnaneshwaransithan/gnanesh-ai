import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import * as cheerio from 'cheerio';
import db from '../database/db.js';
import {
  buildPinnedRequestOptions,
  normalizeHostnameForValidation,
  validateAndResolveUrl,
} from './webFetchService.js';

const MAX_SCAN_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 8000;
const TLS_TIMEOUT_MS = 6000;
const DNS_TIMEOUT_MS = 4500;
const GLOBAL_SCAN_TIMEOUT_MS = 45000;
const MAX_RESPONSE_BYTES = 1 * 1024 * 1024; // 1 MB
const MAX_URL_LENGTH = 2048;

function createGlobalScanSignal(callerSignal, timeoutMs = GLOBAL_SCAN_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  let timerId = null;

  const onCallerAbort = () => {
    const abortErr = new Error('Security scan cancelled.');
    abortErr.name = 'AbortError';
    controller.abort(abortErr);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (Number(timeoutMs) > 0 && !controller.signal.aborted) {
    timerId = setTimeout(() => {
      timedOut = true;
      const tErr = new Error(`Security scan timed out after ${Math.round(timeoutMs / 1000)}s.`);
      tErr.name = 'TimeoutError';
      controller.abort(tErr);
    }, Number(timeoutMs));
    timerId.unref?.();
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      if (timerId) clearTimeout(timerId);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    },
  };
}

export const SCORING_METHODOLOGY = Object.freeze({
  baseScore: 100,
  deductions: {
    critical: 25,
    high: 15,
    medium: 7,
    low: 3,
  },
  note:
    'Starts at 100 points and deducts points only for failed checks based on severity. Unavailable, blocked, timed-out, or unchecked items are marked "not_checked" or "inconclusive" and are never treated as passed.',
});

export const SCAN_LIMITATIONS = Object.freeze([
  'Non-intrusive passive checks only: no exploitation, brute-force, credential testing, port scanning, or restricted-file probing is performed.',
  'Only publicly accessible responses on standard ports (80/443) are inspected.',
  'Cookie values are never stored, logged, or sent to AI; only attribute flags (Secure, HttpOnly, SameSite) are audited.',
  'DKIM is only evaluated when a selector is explicitly supplied; otherwise it is reported as not_checked.',
  'A high score does not guarantee a website is completely free of vulnerabilities.',
]);

function makeId(prefix = 'sec') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function sanitizeShortText(value, maxLen = 400) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeDkimSelector(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const trimmed = String(raw).trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/.test(trimmed)) {
    const err = new Error('Invalid DKIM selector. Use letters, numbers, dots, underscores, or hyphens only.');
    err.status = 400;
    throw err;
  }
  return trimmed;
}

function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms.`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function runWithSignal(promiseFactory, signal) {
  if (signal?.aborted) {
    const err = signal.reason instanceof Error ? signal.reason : new Error('Security scan cancelled.');
    if (!err.name || err.name === 'Error') err.name = 'AbortError';
    throw err;
  }
  if (!signal) return promiseFactory();
  let onAbort;
  try {
    return await Promise.race([
      promiseFactory(),
      new Promise((_, reject) => {
        onAbort = () => {
          const err = signal.reason instanceof Error ? signal.reason : new Error('Security scan cancelled.');
          if (!err.name || err.name === 'Error') err.name = 'AbortError';
          reject(err);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isAllowedPort(parsed) {
  if (!parsed.port) return true;
  if (parsed.protocol === 'http:' && parsed.port === '80') return true;
  if (parsed.protocol === 'https:' && parsed.port === '443') return true;
  return false;
}

/**
 * Strictly validate and normalize a user-provided target URL for security scanning,
 * reusing webFetchService IPv4/IPv6 SSRF BlockLists while additionally enforcing
 * standard ports (80/443 only) and length/scheme limits.
 */
export async function validateSecurityTargetUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    const err = new Error('Please enter a valid website URL (e.g. https://example.com).');
    err.status = 400;
    throw err;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    const err = new Error('URL is too long (maximum 2048 characters).');
    err.status = 400;
    throw err;
  }

  // Immediately reject non-HTTP/HTTPS explicit schemes (including javascript:, data:, file:, ftp:)
  if (
    (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https?:\/\//i.test(trimmed)) ||
    /^(javascript|data|vbscript|file|ftp|gopher|mailto|tel|ldap|dict):/i.test(trimmed)
  ) {
    const err = new Error('Only http:// and https:// URLs are allowed.');
    err.status = 400;
    throw err;
  }

  const normalizedInput = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let preParsed;
  try {
    preParsed = new URL(normalizedInput);
  } catch {
    const err = new Error('Please enter a valid website URL (e.g. https://example.com).');
    err.status = 400;
    throw err;
  }

  if (preParsed.protocol !== 'http:' && preParsed.protocol !== 'https:') {
    const err = new Error('Only http:// and https:// URLs are allowed.');
    err.status = 400;
    throw err;
  }

  if (!isAllowedPort(preParsed)) {
    const err = new Error('Custom ports are blocked for security reasons. Only standard ports 80 (HTTP) and 443 (HTTPS) are allowed.');
    err.status = 400;
    throw err;
  }

  try {
    const resolved = await validateAndResolveUrl(preParsed.href, options);
    // Double-check port after URL parsing
    if (!isAllowedPort(resolved.parsed)) {
      const err = new Error('Custom ports are blocked for security reasons. Only standard ports 80 and 443 are allowed.');
      err.status = 400;
      throw err;
    }
    return {
      parsed: resolved.parsed,
      hostname: normalizeHostnameForValidation(resolved.parsed.hostname),
      pinnedIp: resolved.pinnedIp,
    };
  } catch (err) {
    if (!err.status) err.status = 400;
    throw err;
  }
}

function requestSecurityPinned({ parsed, pinnedIp, signal, timeoutMs = REQUEST_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Security scan cancelled.');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const reqOpts = buildPinnedRequestOptions(parsed, pinnedIp, 'GET');
    reqOpts.headers = {
      ...reqOpts.headers,
      'User-Agent': 'GnaneshAI-SecurityAuditor/1.0 (passive-readonly)',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5',
    };
    reqOpts.timeout = timeoutMs;
    if (isHttps) {
      reqOpts.rejectUnauthorized = true;
    }

    let settled = false;
    let deadlineTimer = null;
    let req = null;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(val);
    };

    const onAbort = () => {
      const abortErr = new Error('Security scan cancelled.');
      abortErr.name = 'AbortError';
      if (req) req.destroy(abortErr);
      done(reject, abortErr);
    };

    req = transport.request(reqOpts, (res) => {
      res.on('error', (err) => done(reject, err));
      const statusCode = res.statusCode || 0;
      const headers = res.headers || {};
      const location = headers.location;

      if (statusCode >= 300 && statusCode < 400 && location) {
        res.resume();
        done(resolve, { redirectLocation: location, statusCode, headers });
        return;
      }

      const contentType = String(headers['content-type'] || '').toLowerCase();
      const shouldReadBody =
        !contentType ||
        contentType.includes('text/html') ||
        contentType.includes('application/xhtml') ||
        contentType.includes('text/plain');

      if (!shouldReadBody) {
        res.resume();
        done(resolve, { statusCode, headers, body: '', truncated: false, byteLength: 0 });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let truncated = false;

      res.on('data', (chunk) => {
        if (totalBytes + chunk.length > maxBytes) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          totalBytes = maxBytes;
          truncated = true;
          res.destroy();
          return;
        }
        totalBytes += chunk.length;
        chunks.push(chunk);
      });

      res.on('end', () => {
        done(resolve, {
          statusCode,
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
          byteLength: totalBytes,
        });
      });
      res.on('close', () => {
        done(resolve, {
          statusCode,
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
          byteLength: totalBytes,
        });
      });
    });

    req.on('error', (err) => done(reject, err));

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    deadlineTimer = setTimeout(() => {
      const timeoutErr = new Error('Request timed out while contacting target website.');
      timeoutErr.name = 'TimeoutError';
      req.destroy(timeoutErr);
    }, timeoutMs);
    deadlineTimer.unref?.();

    req.on('timeout', () => {
      const timeoutErr = new Error('Request timed out while contacting target website.');
      timeoutErr.name = 'TimeoutError';
      req.destroy(timeoutErr);
    });
    req.end();
  });
}

/**
 * Passive zero-payload TLS certificate inspection against the already-validated pinned IP.
 * Sets rejectUnauthorized: false ONLY on this read-only certificate-metadata socket so expired,
 * self-signed, or hostname-mismatched certificates are reported accurately as findings.
 */
export function defaultInspectTlsCertificate({ hostname, pinnedIp, timeoutMs = TLS_TIMEOUT_MS, signal = null }) {
  return new Promise((resolve) => {
    const isIpLiteral = net.isIP(hostname) !== 0;
    let settled = false;
    let deadlineTimer = null;
    const onAbort = () => {
      socket.destroy();
      finish({ reachable: false, error: 'TLS check cancelled.' });
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const socket = tls.connect({
      host: pinnedIp.address,
      port: 443,
      servername: isIpLiteral ? undefined : hostname,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    });

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    deadlineTimer = setTimeout(() => {
      socket.destroy();
      finish({ reachable: false, error: 'TLS handshake timed out.' });
    }, timeoutMs);
    deadlineTimer.unref?.();

    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(false);
        const protocol = socket.getProtocol ? socket.getProtocol() : null;
        const authorized = Boolean(socket.authorized);
        const authorizationError = socket.authorizationError ? String(socket.authorizationError) : null;
        let hostnameMatch = null;
        if (!isIpLiteral && peer && Object.keys(peer).length > 0) {
          hostnameMatch = !tls.checkServerIdentity(hostname, peer);
        }
        const validFrom = peer?.valid_from ? new Date(peer.valid_from).toISOString() : null;
        const validTo = peer?.valid_to ? new Date(peer.valid_to).toISOString() : null;
        const daysUntilExpiry =
          validTo && !Number.isNaN(new Date(validTo).getTime())
            ? Math.floor((new Date(validTo).getTime() - Date.now()) / (24 * 60 * 60 * 1000))
            : null;
        const issuer = peer?.issuer?.O || peer?.issuer?.CN || null;
        const subject = peer?.subject?.CN || null;

        socket.destroy();
        finish({
          reachable: true,
          authorized,
          authorizationError,
          protocol: protocol ? sanitizeShortText(protocol, 32) : null,
          validFrom,
          validTo,
          daysUntilExpiry,
          hostnameMatch,
          issuer: issuer ? sanitizeShortText(issuer, 120) : null,
          subject: subject ? sanitizeShortText(subject, 120) : null,
          error: null,
        });
      } catch (err) {
        socket.destroy();
        finish({
          reachable: false,
          error: sanitizeShortText(err?.message || 'Unable to parse TLS certificate.', 200),
        });
      }
    });

    socket.once('timeout', () => {
      socket.destroy();
      finish({ reachable: false, error: 'TLS handshake timed out.' });
    });

    socket.once('error', (err) => {
      socket.destroy();
      finish({
        reachable: false,
        error: sanitizeShortText(err?.message || 'TLS connection failed.', 200),
      });
    });
  });
}

/**
 * Parse Set-Cookie headers strictly for security attributes.
 * Cookie VALUES are NEVER stored, logged, returned, or forwarded to AI.
 */
export function parseCookieAttributes(setCookieHeader) {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const results = [];
  for (const raw of list.slice(0, 30)) {
    const parts = String(raw || '').split(';').map((p) => p.trim());
    const namePart = parts[0] || '';
    const eqIdx = namePart.indexOf('=');
    const rawName = eqIdx !== -1 ? namePart.slice(0, eqIdx).trim() : namePart.trim();
    const name = sanitizeShortText(rawName.replace(/[^a-zA-Z0-9._-]/g, ''), 64) || 'cookie';
    const attrs = parts.slice(1);
    let secure = false;
    let httpOnly = false;
    let sameSite = null;
    for (const a of attrs) {
      const lower = a.toLowerCase();
      if (lower === 'secure') secure = true;
      else if (lower === 'httponly') httpOnly = true;
      else if (lower.startsWith('samesite=')) {
        const val = a.slice(9).trim().toLowerCase();
        if (val === 'strict' || val === 'lax' || val === 'none') {
          sameSite = val.charAt(0).toUpperCase() + val.slice(1);
        } else {
          sameSite = 'Invalid';
        }
      }
    }
    results.push({ name, secure, httpOnly, sameSite });
  }
  return results;
}

function getRegistrableDomain(hostname) {
  const clean = normalizeHostnameForValidation(hostname);
  if (net.isIP(clean)) return null;
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) return clean;
  const twoPartTlds = new Set(['co.uk', 'org.uk', 'ac.uk', 'co.in', 'org.in', 'gov.in', 'com.au', 'net.au', 'co.jp', 'com.br']);
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (twoPartTlds.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

function flattenTxtRecords(records) {
  if (!Array.isArray(records)) return [];
  return records
    .map((entry) => (Array.isArray(entry) ? entry.join('') : String(entry || '')))
    .map((s) => sanitizeShortText(s, 320))
    .filter(Boolean);
}

function addFinding(findings, { category, checkKey, title, severity, status, evidence = '', explanation = '', recommendation = '' }) {
  findings.push({
    id: makeId('fnd'),
    category,
    checkKey,
    title: sanitizeShortText(title, 180),
    severity, // critical | high | medium | low | info
    status,   // passed | failed | inconclusive | not_checked
    evidence: sanitizeShortText(evidence, 450),
    explanation: sanitizeShortText(explanation, 500),
    recommendation: sanitizeShortText(recommendation, 500),
  });
}

function evaluateTls(findings, { finalUrl, tlsResult, tlsErrorDowngrade }) {
  const isHttps = finalUrl.startsWith('https://');
  if (tlsErrorDowngrade) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'https_downgrade',
      title: 'Redirect downgraded from HTTPS to HTTP',
      severity: 'high',
      status: 'failed',
      evidence: `Final URL after redirect uses HTTP: ${finalUrl}`,
      explanation: 'Redirecting from HTTPS to plain HTTP strips transport encryption and exposes visitors to interception.',
      recommendation: 'Ensure all redirects terminate on HTTPS (port 443) and enable HSTS.',
    });
  }

  if (!isHttps) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'https_availability',
      title: 'HTTPS is not enforced on final destination',
      severity: 'high',
      status: 'failed',
      evidence: `Final URL protocol is HTTP (${finalUrl})`,
      explanation: 'Unencrypted HTTP traffic can be intercepted or modified in transit.',
      recommendation: 'Install a valid TLS certificate and permanently redirect all HTTP traffic to HTTPS.',
    });
  }

  if (!tlsResult) {
    return {
      status: isHttps ? 'inconclusive' : 'not_checked',
      details: null,
    };
  }

  if (!tlsResult.reachable) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_certificate',
      title: 'TLS certificate check could not complete',
      severity: 'info',
      status: 'inconclusive',
      evidence: tlsResult.error || 'TLS handshake did not succeed.',
      explanation: 'The TLS check could not reach port 443 or timed out; this is not counted as passed.',
      recommendation: 'Confirm port 443 is reachable with a valid TLS configuration and retry.',
    });
    return { status: 'inconclusive', details: tlsResult };
  }

  if (isHttps) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'https_availability',
      title: 'HTTPS available on port 443',
      severity: 'info',
      status: 'passed',
      evidence: `Protocol: ${tlsResult.protocol || 'TLS'}, Issuer: ${tlsResult.issuer || 'Unknown'}`,
      explanation: 'The website serves traffic over an encrypted HTTPS connection.',
      recommendation: 'Keep TLS enabled across all pages and subdomains.',
    });
  }

  // Expiry check
  if (typeof tlsResult.daysUntilExpiry === 'number') {
    if (tlsResult.daysUntilExpiry < 0) {
      addFinding(findings, {
        category: 'ssl_tls',
        checkKey: 'tls_expiry',
        title: 'TLS certificate has expired',
        severity: 'critical',
        status: 'failed',
        evidence: `Expired ${Math.abs(tlsResult.daysUntilExpiry)} day(s) ago (validTo: ${tlsResult.validTo})`,
        explanation: 'Browsers block expired certificates and warn users against visiting the site.',
        recommendation: 'Renew and deploy a valid TLS certificate immediately (e.g., automated Let’s Encrypt renewal).',
      });
    } else if (tlsResult.daysUntilExpiry <= 30) {
      addFinding(findings, {
        category: 'ssl_tls',
        checkKey: 'tls_expiry',
        title: `TLS certificate expires soon (${tlsResult.daysUntilExpiry} days)`,
        severity: 'medium',
        status: 'failed',
        evidence: `Expires on ${tlsResult.validTo} (${tlsResult.daysUntilExpiry} days remaining)`,
        explanation: 'Certificates close to expiry risk unexpected downtime if auto-renewal fails.',
        recommendation: 'Renew the certificate and verify automated renewal monitoring.',
      });
    } else {
      addFinding(findings, {
        category: 'ssl_tls',
        checkKey: 'tls_expiry',
        title: 'TLS certificate expiry is healthy',
        severity: 'info',
        status: 'passed',
        evidence: `Valid until ${tlsResult.validTo} (${tlsResult.daysUntilExpiry} days remaining)`,
        explanation: 'The certificate has more than 30 days remaining before expiration.',
        recommendation: 'Continue automated certificate renewal.',
      });
    }
  }

  // Hostname match
  if (tlsResult.hostnameMatch === false) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_hostname_match',
      title: 'TLS certificate hostname mismatch',
      severity: 'critical',
      status: 'failed',
      evidence: `Certificate subject "${tlsResult.subject || 'unknown'}" does not match target hostname.`,
      explanation: 'A hostname mismatch causes browser security warnings and breaks TLS authentication.',
      recommendation: 'Issue a certificate containing the exact domain name (and www variant) in Subject Alternative Names.',
    });
  } else if (tlsResult.hostnameMatch === true) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_hostname_match',
      title: 'TLS certificate hostname matches',
      severity: 'info',
      status: 'passed',
      evidence: `Subject: ${tlsResult.subject || 'matched'}, Issuer: ${tlsResult.issuer || 'Unknown'}`,
      explanation: 'The certificate identity matches the scanned domain.',
      recommendation: 'No action needed.',
    });
  }

  // Chain validity
  if (!tlsResult.authorized) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_validity',
      title: 'TLS certificate chain is not trusted',
      severity: 'critical',
      status: 'failed',
      evidence: `TLS authorization error: ${tlsResult.authorizationError || 'UNTRUSTED_CERT'}`,
      explanation: 'Self-signed, incomplete, or untrusted certificate chains trigger browser warnings.',
      recommendation: 'Deploy a full certificate chain signed by a publicly trusted Certificate Authority.',
    });
  } else {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_validity',
      title: 'TLS certificate chain is trusted',
      severity: 'info',
      status: 'passed',
      evidence: `Verified by CA (${tlsResult.issuer || 'Trusted CA'})`,
      explanation: 'The TLS certificate chain validated against standard root trust stores.',
      recommendation: 'No action needed.',
    });
  }

  // Deprecated TLS version
  if (tlsResult.protocol === 'TLSv1' || tlsResult.protocol === 'TLSv1.1') {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_protocol',
      title: `Deprecated TLS protocol negotiated (${tlsResult.protocol})`,
      severity: 'medium',
      status: 'failed',
      evidence: `Negotiated protocol: ${tlsResult.protocol}`,
      explanation: 'TLS 1.0 and 1.1 are deprecated due to known cryptographic weaknesses.',
      recommendation: 'Disable TLS 1.0/1.1 and enable TLS 1.2 and TLS 1.3 only.',
    });
  } else if (tlsResult.protocol) {
    addFinding(findings, {
      category: 'ssl_tls',
      checkKey: 'tls_protocol',
      title: `Modern TLS protocol active (${tlsResult.protocol})`,
      severity: 'info',
      status: 'passed',
      evidence: `Negotiated protocol: ${tlsResult.protocol}`,
      explanation: 'The server negotiated a modern TLS protocol version.',
      recommendation: 'Prefer TLS 1.3 where supported.',
    });
  }

  return {
    status: tlsResult.authorized && tlsResult.hostnameMatch !== false && (tlsResult.daysUntilExpiry === null || tlsResult.daysUntilExpiry > 0) ? 'passed' : 'failed',
    details: tlsResult,
  };
}

function getHeader(headers, name) {
  if (!headers) return '';
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(', ');
  return val ? String(val) : '';
}

function evaluateSecurityHeaders(findings, headers, isHttps) {
  const headerChecks = [];

  // 1. Strict-Transport-Security
  const hsts = getHeader(headers, 'strict-transport-security');
  if (!isHttps) {
    headerChecks.push({ header: 'Strict-Transport-Security', status: 'not_checked', present: Boolean(hsts) });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_hsts',
      title: 'HSTS check skipped (HTTP destination)',
      severity: 'info',
      status: 'not_checked',
      evidence: 'Final destination did not use HTTPS.',
      explanation: 'Browsers only honor Strict-Transport-Security over HTTPS connections.',
      recommendation: 'Enable HTTPS first, then add Strict-Transport-Security: max-age=31536000; includeSubDomains.',
    });
  } else if (!hsts) {
    headerChecks.push({ header: 'Strict-Transport-Security', status: 'failed', present: false });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_hsts',
      title: 'Missing Strict-Transport-Security (HSTS) header',
      severity: 'high',
      status: 'failed',
      evidence: 'Header not present in response.',
      explanation: 'Without HSTS, first-time or downgraded connections may be susceptible to SSL-stripping attacks.',
      recommendation: 'Add: Strict-Transport-Security: max-age=31536000; includeSubDomains',
    });
  } else {
    const maxAgeMatch = hsts.match(/max-age=(\d+)/i);
    const maxAge = maxAgeMatch ? Number(maxAgeMatch[1]) : 0;
    if (maxAge < 15552000) {
      headerChecks.push({ header: 'Strict-Transport-Security', status: 'failed', present: true });
      addFinding(findings, {
        category: 'headers',
        checkKey: 'header_hsts',
        title: 'Weak HSTS max-age value',
        severity: 'medium',
        status: 'failed',
        evidence: `Strict-Transport-Security: ${sanitizeShortText(hsts, 120)}`,
        explanation: 'An HSTS max-age below 6 months (15552000 seconds) weakens protection against downgrade attacks.',
        recommendation: 'Increase max-age to at least 31536000 (1 year) and consider includeSubDomains.',
      });
    } else {
      headerChecks.push({ header: 'Strict-Transport-Security', status: 'passed', present: true });
      addFinding(findings, {
        category: 'headers',
        checkKey: 'header_hsts',
        title: 'Strict-Transport-Security (HSTS) configured',
        severity: 'info',
        status: 'passed',
        evidence: `max-age=${maxAge}${/includesubdomains/i.test(hsts) ? '; includeSubDomains' : ''}`,
        explanation: 'Browsers are instructed to enforce HTTPS connections.',
        recommendation: 'Consider enabling includeSubDomains and preload after verifying all subdomains support HTTPS.',
      });
    }
  }

  // 2. Content-Security-Policy
  const csp = getHeader(headers, 'content-security-policy');
  if (!csp) {
    headerChecks.push({ header: 'Content-Security-Policy', status: 'failed', present: false });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_csp',
      title: 'Missing Content-Security-Policy (CSP) header',
      severity: 'high',
      status: 'failed',
      evidence: 'Header not present in response.',
      explanation: 'CSP reduces Cross-Site Scripting (XSS) and unauthorized script-loading risks.',
      recommendation: "Define a strict CSP starting with default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'.",
    });
  } else {
    const lowerCsp = csp.toLowerCase();
    const weakBits = [];
    const hasScriptSrc = /(?:^|;)\s*script-src(?:-elem)?\s+/i.test(lowerCsp);
    if (lowerCsp.includes("'unsafe-eval'")) weakBits.push("'unsafe-eval'");
    if (/(?:^|;)\s*script-src(?:-elem)?[^;]*'unsafe-inline'/i.test(lowerCsp)) {
      weakBits.push("script-src 'unsafe-inline'");
    } else if (!hasScriptSrc && /(?:^|;)\s*default-src[^;]*'unsafe-inline'/i.test(lowerCsp)) {
      weakBits.push("default-src 'unsafe-inline'");
    }
    if (/(?:^|;)\s*default-src\s+\*(?:\s|;|$)/i.test(lowerCsp)) weakBits.push('default-src *');
    if (weakBits.length > 0) {
      headerChecks.push({ header: 'Content-Security-Policy', status: 'failed', present: true });
      addFinding(findings, {
        category: 'headers',
        checkKey: 'header_csp',
        title: 'Content-Security-Policy uses permissive directives',
        severity: 'medium',
        status: 'failed',
        evidence: `Permissive directive(s) found: ${weakBits.join(', ')}`,
        explanation: 'Using unsafe-inline, unsafe-eval, or wildcard sources weakens XSS mitigation.',
        recommendation: 'Replace unsafe directives with nonces/hashes and explicit trusted origins.',
      });
    } else {
      headerChecks.push({ header: 'Content-Security-Policy', status: 'passed', present: true });
      addFinding(findings, {
        category: 'headers',
        checkKey: 'header_csp',
        title: 'Content-Security-Policy (CSP) present',
        severity: 'info',
        status: 'passed',
        evidence: sanitizeShortText(csp, 160),
        explanation: 'A Content-Security-Policy header is configured without obvious broad wildcards or unsafe-eval.',
        recommendation: 'Periodically audit allowed origins and tighten directives where possible.',
      });
    }
  }

  // 3. X-Content-Type-Options
  const xcto = getHeader(headers, 'x-content-type-options').toLowerCase().trim();
  if (xcto === 'nosniff') {
    headerChecks.push({ header: 'X-Content-Type-Options', status: 'passed', present: true });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_xcto',
      title: 'X-Content-Type-Options set to nosniff',
      severity: 'info',
      status: 'passed',
      evidence: 'X-Content-Type-Options: nosniff',
      explanation: 'Prevents browsers from MIME-sniffing responses away from the declared Content-Type.',
      recommendation: 'No action needed.',
    });
  } else {
    headerChecks.push({ header: 'X-Content-Type-Options', status: 'failed', present: Boolean(xcto) });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_xcto',
      title: 'Missing or invalid X-Content-Type-Options header',
      severity: 'medium',
      status: 'failed',
      evidence: xcto ? `Unexpected value: ${sanitizeShortText(xcto, 80)}` : 'Header not present in response.',
      explanation: 'Without nosniff, browsers may misinterpret untrusted files as executable scripts.',
      recommendation: 'Add: X-Content-Type-Options: nosniff',
    });
  }

  // 4. X-Frame-Options (also accepts restrictive CSP frame-ancestors)
  const xfo = getHeader(headers, 'x-frame-options').toUpperCase().trim();
  const frameAncestorsMatch = csp.match(/(?:^|;)\s*frame-ancestors\s+([^;]+)/i);
  const frameAncestorsTokens = frameAncestorsMatch
    ? frameAncestorsMatch[1].trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  const hasPermissiveFrameAncestors = frameAncestorsTokens.some(
    (tok) => tok === '*' || tok === 'http:' || tok === 'https:' || tok.includes('*')
  );
  const hasFrameAncestors = frameAncestorsTokens.length > 0 && !hasPermissiveFrameAncestors;
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN' || hasFrameAncestors) {
    headerChecks.push({ header: 'X-Frame-Options', status: 'passed', present: Boolean(xfo) || hasFrameAncestors });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_xfo',
      title: 'Clickjacking protection configured',
      severity: 'info',
      status: 'passed',
      evidence: xfo ? `X-Frame-Options: ${xfo}` : 'Protected via restrictive CSP frame-ancestors directive.',
      explanation: 'Browsers are restricted from embedding this site inside unauthorized iframes.',
      recommendation: 'No action needed.',
    });
  } else {
    headerChecks.push({ header: 'X-Frame-Options', status: 'failed', present: Boolean(xfo) || frameAncestorsTokens.length > 0 });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_xfo',
      title: hasPermissiveFrameAncestors
        ? 'Permissive CSP frame-ancestors directive allows clickjacking'
        : 'Missing clickjacking protection (X-Frame-Options / frame-ancestors)',
      severity: 'medium',
      status: 'failed',
      evidence: hasPermissiveFrameAncestors
        ? `Permissive frame-ancestors value: ${sanitizeShortText(frameAncestorsMatch[1].trim(), 100)}`
        : xfo
          ? `Invalid value: ${sanitizeShortText(xfo, 80)}`
          : 'Neither X-Frame-Options nor restrictive CSP frame-ancestors found.',
      explanation: 'Attackers may embed the page in a hidden iframe to trick users into clicking unintended actions.',
      recommendation: "Add X-Frame-Options: SAMEORIGIN (or DENY) and CSP frame-ancestors 'self'.",
    });
  }

  // 5. Referrer-Policy (per W3C spec, the LAST recognized valid token wins)
  const rp = getHeader(headers, 'referrer-policy').toLowerCase().trim();
  const knownRpTokens = new Set([
    'no-referrer',
    'no-referrer-when-downgrade',
    'same-origin',
    'origin',
    'strict-origin',
    'origin-when-cross-origin',
    'strict-origin-when-cross-origin',
    'unsafe-url',
  ]);
  const strongRp = new Set([
    'no-referrer',
    'same-origin',
    'strict-origin',
    'strict-origin-when-cross-origin',
    'no-referrer-when-downgrade',
  ]);
  const effectiveRpTokens = rp
    ? rp.split(',').map((tok) => tok.trim()).filter((tok) => knownRpTokens.has(tok))
    : [];
  const effectiveRp = effectiveRpTokens.length > 0
    ? effectiveRpTokens[effectiveRpTokens.length - 1]
    : '';
  if (effectiveRp && strongRp.has(effectiveRp)) {
    headerChecks.push({ header: 'Referrer-Policy', status: 'passed', present: true });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_referrer',
      title: 'Referrer-Policy configured',
      severity: 'info',
      status: 'passed',
      evidence: `Referrer-Policy: ${sanitizeShortText(rp, 100)}`,
      explanation: 'Controls how much referrer information is shared during navigation.',
      recommendation: 'No action needed.',
    });
  } else {
    headerChecks.push({ header: 'Referrer-Policy', status: 'failed', present: Boolean(rp) });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_referrer',
      title: rp ? 'Weak Referrer-Policy header' : 'Missing Referrer-Policy header',
      severity: 'low',
      status: 'failed',
      evidence: rp ? `Value: ${sanitizeShortText(rp, 100)}` : 'Header not present in response.',
      explanation: 'Missing or unsafe referrer policies can leak internal URL paths or parameters to third-party sites.',
      recommendation: 'Add: Referrer-Policy: strict-origin-when-cross-origin',
    });
  }

  // 6. Permissions-Policy
  const pp = getHeader(headers, 'permissions-policy');
  if (pp) {
    headerChecks.push({ header: 'Permissions-Policy', status: 'passed', present: true });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_permissions',
      title: 'Permissions-Policy header present',
      severity: 'info',
      status: 'passed',
      evidence: sanitizeShortText(pp, 160),
      explanation: 'Explicitly restricts access to browser features such as camera, microphone, and geolocation.',
      recommendation: 'Keep unused browser features restricted to ().',
    });
  } else {
    headerChecks.push({ header: 'Permissions-Policy', status: 'failed', present: false });
    addFinding(findings, {
      category: 'headers',
      checkKey: 'header_permissions',
      title: 'Missing Permissions-Policy header',
      severity: 'low',
      status: 'failed',
      evidence: 'Header not present in response.',
      explanation: 'Without Permissions-Policy, embedded scripts may request sensitive browser APIs unnecessarily.',
      recommendation: 'Add: Permissions-Policy: camera=(), microphone=(), geolocation=()',
    });
  }

  return headerChecks;
}

function evaluateCookies(findings, headers, isHttps) {
  const cookies = parseCookieAttributes(headers?.['set-cookie']);
  if (cookies.length === 0) {
    addFinding(findings, {
      category: 'cookies',
      checkKey: 'cookie_attributes',
      title: 'No public Set-Cookie headers observed',
      severity: 'info',
      status: 'not_checked',
      evidence: 'The initial unauthenticated response did not set cookies.',
      explanation: 'No cookies were returned to audit. Session cookies created after login require separate review.',
      recommendation: 'When issuing cookies, always set Secure, HttpOnly (for session cookies), and SameSite=Lax or Strict.',
    });
    return { count: 0, cookies: [], status: 'not_checked' };
  }

  const missingSecure = cookies.filter((c) => !c.secure);
  const missingHttpOnly = cookies.filter((c) => !c.httpOnly);
  const missingSameSite = cookies.filter((c) => !c.sameSite || c.sameSite === 'Invalid');

  if (missingSecure.length > 0 && isHttps) {
    addFinding(findings, {
      category: 'cookies',
      checkKey: 'cookie_secure',
      title: `${missingSecure.length} cookie(s) missing Secure attribute`,
      severity: 'high',
      status: 'failed',
      evidence: `Cookie name(s): ${missingSecure.map((c) => c.name).slice(0, 8).join(', ')} (values excluded)`,
      explanation: 'Cookies without Secure may be transmitted over unencrypted HTTP connections.',
      recommendation: 'Add the Secure attribute to all cookies on HTTPS websites.',
    });
  }
  if (missingHttpOnly.length > 0) {
    addFinding(findings, {
      category: 'cookies',
      checkKey: 'cookie_httponly',
      title: `${missingHttpOnly.length} cookie(s) missing HttpOnly attribute`,
      severity: 'medium',
      status: 'failed',
      evidence: `Cookie name(s): ${missingHttpOnly.map((c) => c.name).slice(0, 8).join(', ')} (values excluded)`,
      explanation: 'Cookies without HttpOnly are accessible to client-side JavaScript, increasing XSS theft risk.',
      recommendation: 'Set HttpOnly on session and authentication cookies unless JavaScript access is strictly required.',
    });
  }
  if (missingSameSite.length > 0) {
    addFinding(findings, {
      category: 'cookies',
      checkKey: 'cookie_samesite',
      title: `${missingSameSite.length} cookie(s) missing valid SameSite attribute`,
      severity: 'medium',
      status: 'failed',
      evidence: `Cookie name(s): ${missingSameSite.map((c) => c.name).slice(0, 8).join(', ')} (values excluded)`,
      explanation: 'Missing SameSite attributes can leave cookies exposed to Cross-Site Request Forgery (CSRF).',
      recommendation: 'Add SameSite=Lax or SameSite=Strict (use None only with Secure when cross-site embedding is required).',
    });
  }

  const allSafe = missingSecure.length === 0 && missingHttpOnly.length === 0 && missingSameSite.length === 0;
  if (allSafe) {
    addFinding(findings, {
      category: 'cookies',
      checkKey: 'cookie_attributes',
      title: 'Observed public cookies use Secure, HttpOnly, and SameSite',
      severity: 'info',
      status: 'passed',
      evidence: `Checked ${cookies.length} cookie(s); values not stored or logged.`,
      explanation: 'All observed cookies in the public response include recommended security attributes.',
      recommendation: 'Maintain these flags on authenticated session cookies as well.',
    });
  }

  return { count: cookies.length, cookies, status: allSafe ? 'passed' : 'failed' };
}

function evaluateMixedContent(findings, html, finalUrl) {
  if (!finalUrl.startsWith('https://')) {
    return { status: 'not_checked', active: [], passive: [] };
  }
  if (!html || !/<[a-z][\s\S]*>/i.test(html)) {
    return { status: 'not_checked', active: [], passive: [] };
  }

  const $ = cheerio.load(html);
  const active = [];
  const passive = [];

  const checkAttr = (selector, attr, bucket) => {
    $(selector).each((_, el) => {
      const raw = String($(el).attr(attr) || '').trim();
      if (/^http:\/\//i.test(raw)) {
        bucket.push(sanitizeShortText(raw, 180));
      }
    });
  };

  checkAttr('script[src]', 'src', active);
  checkAttr('iframe[src]', 'src', active);
  checkAttr('link[rel="stylesheet"][href]', 'href', active);
  checkAttr('object[data]', 'data', active);
  checkAttr('embed[src]', 'src', active);
  checkAttr('form[action]', 'action', active);

  checkAttr('img[src]', 'src', passive);
  checkAttr('audio[src]', 'src', passive);
  checkAttr('video[src]', 'src', passive);
  checkAttr('source[src]', 'src', passive);

  const uniqActive = [...new Set(active)].slice(0, 10);
  const uniqPassive = [...new Set(passive)].slice(0, 10);

  if (uniqActive.length > 0) {
    addFinding(findings, {
      category: 'mixed_content',
      checkKey: 'mixed_content_active',
      title: `Active mixed content detected (${uniqActive.length} HTTP resource(s))`,
      severity: 'high',
      status: 'failed',
      evidence: uniqActive.slice(0, 3).join(', '),
      explanation: 'Loading scripts, iframes, stylesheets, or form actions over HTTP on an HTTPS page weakens encryption and allows tampering.',
      recommendation: 'Update all resource URLs and form actions to HTTPS.',
    });
  }
  if (uniqPassive.length > 0) {
    addFinding(findings, {
      category: 'mixed_content',
      checkKey: 'mixed_content_passive',
      title: `Passive mixed content detected (${uniqPassive.length} HTTP media resource(s))`,
      severity: 'medium',
      status: 'failed',
      evidence: uniqPassive.slice(0, 3).join(', '),
      explanation: 'HTTP images or media loaded on HTTPS pages trigger browser warnings and privacy leaks.',
      recommendation: 'Serve all images, audio, and video over HTTPS.',
    });
  }
  if (uniqActive.length === 0 && uniqPassive.length === 0) {
    addFinding(findings, {
      category: 'mixed_content',
      checkKey: 'mixed_content',
      title: 'No mixed HTTP content detected on scanned page',
      severity: 'info',
      status: 'passed',
      evidence: 'Scanned static HTML tags (script, iframe, stylesheet, form, img, media).',
      explanation: 'No hardcoded http:// resource URLs were observed in the initial HTML.',
      recommendation: 'Consider adding CSP upgrade-insecure-requests to enforce HTTPS for dynamic resources too.',
    });
  }

  return {
    status: uniqActive.length > 0 || uniqPassive.length > 0 ? 'failed' : 'passed',
    active: uniqActive,
    passive: uniqPassive,
  };
}

function evaluateConfigurationAndWordPress(findings, headers, html, isHttps) {
  const server = getHeader(headers, 'server');
  const poweredBy = getHeader(headers, 'x-powered-by');
  const aspNet = getHeader(headers, 'x-aspnet-version');
  const acao = getHeader(headers, 'access-control-allow-origin').trim();
  const acac = getHeader(headers, 'access-control-allow-credentials').trim().toLowerCase();

  const disclosures = [];
  if (/\d+\.\d+/.test(server)) disclosures.push(`Server: ${sanitizeShortText(server, 80)}`);
  if (poweredBy) disclosures.push(`X-Powered-By: ${sanitizeShortText(poweredBy, 80)}`);
  if (aspNet) disclosures.push(`X-AspNet-Version: ${sanitizeShortText(aspNet, 80)}`);

  if (disclosures.length > 0) {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'config_version_headers',
      title: 'Server or runtime version header disclosed',
      severity: 'low',
      status: 'failed',
      evidence: disclosures.join('; '),
      explanation: 'Exposing exact server or framework versions helps attackers profile known software issues.',
      recommendation: 'Remove X-Powered-By / X-AspNet-Version and disable detailed Server version tokens.',
    });
  } else {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'config_version_headers',
      title: 'No detailed server/runtime version disclosed in headers',
      severity: 'info',
      status: 'passed',
      evidence: server ? `Server: ${sanitizeShortText(server, 60)}` : 'No version-bearing Server/X-Powered-By header observed.',
      explanation: 'Responses avoid exposing detailed backend software version strings.',
      recommendation: 'Keep verbose server tokens disabled.',
    });
  }

  if (acao === '*' && acac === 'true') {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'config_cors',
      title: 'Overly permissive CORS header combination',
      severity: 'high',
      status: 'failed',
      evidence: 'Access-Control-Allow-Origin: * with Access-Control-Allow-Credentials: true',
      explanation: 'Allowing credentials alongside wildcard origins is unsafe and misconfigured.',
      recommendation: 'Return an explicit allowlisted origin instead of * when credentials are enabled.',
    });
  }

  // Passive WordPress detection (zero sensitive-file probing)
  const safeHtml = String(html || '');
  const linkHeader = getHeader(headers, 'link');
  const wpIndicators = [];
  if (/\/wp-content\//i.test(safeHtml)) wpIndicators.push('wp-content path');
  if (/\/wp-includes\//i.test(safeHtml)) wpIndicators.push('wp-includes path');
  if (/api\.w\.org/i.test(linkHeader)) wpIndicators.push('wp-json Link header');
  const genMatch = safeHtml.match(/<meta[^>]*name=["']generator["'][^>]*content=["']([^"']*wordpress[^"']*)["']/i);
  let wpVersion = null;
  if (genMatch) {
    wpIndicators.push('WordPress generator meta tag');
    const verMatch = genMatch[1].match(/wordpress\s+([0-9]+(?:\.[0-9]+){1,3})/i);
    if (verMatch) wpVersion = verMatch[1];
  }

  if (wpIndicators.length === 0) {
    return {
      detected: false,
      version: null,
      plugins: [],
      themes: [],
      indicators: [],
      status: 'not_checked',
    };
  }

  const pluginMatches = new Set();
  const themeMatches = new Set();
  for (const m of safeHtml.matchAll(/\/wp-content\/plugins\/([a-zA-Z0-9_-]{1,64})\//g)) {
    pluginMatches.add(m[1]);
  }
  for (const m of safeHtml.matchAll(/\/wp-content\/themes\/([a-zA-Z0-9_-]{1,64})\//g)) {
    themeMatches.add(m[1]);
  }
  const plugins = [...pluginMatches].slice(0, 15);
  const themes = [...themeMatches].slice(0, 10);

  if (wpVersion) {
    addFinding(findings, {
      category: 'wordpress',
      checkKey: 'wp_version_exposed',
      title: `WordPress version exposed publicly (${wpVersion})`,
      severity: 'low',
      status: 'failed',
      evidence: `Detected via generator meta tag: WordPress ${wpVersion}`,
      explanation: 'Publicly displaying the exact WordPress version aids automated targeting of outdated installs.',
      recommendation: 'Remove the generator meta tag and keep WordPress core updated automatically.',
    });
  } else {
    addFinding(findings, {
      category: 'wordpress',
      checkKey: 'wp_version_exposed',
      title: 'WordPress version not disclosed in generator tag',
      severity: 'info',
      status: 'passed',
      evidence: `Detected via: ${wpIndicators.join(', ')}`,
      explanation: 'WordPress was detected from public markup without exposing an exact version number.',
      recommendation: 'Continue hiding version indicators and apply core/plugin updates promptly.',
    });
  }

  if (!isHttps) {
    addFinding(findings, {
      category: 'wordpress',
      checkKey: 'wp_https',
      title: 'WordPress site is not enforcing HTTPS',
      severity: 'high',
      status: 'failed',
      evidence: 'Detected WordPress site served over HTTP.',
      explanation: 'WordPress logins and cookies are exposed without HTTPS.',
      recommendation: 'Update WordPress Site/Home URL to https:// and force SSL redirection.',
    });
  }

  if (plugins.length > 0 || themes.length > 0) {
    addFinding(findings, {
      category: 'wordpress',
      checkKey: 'wp_public_assets',
      title: `Public WordPress plugin/theme asset paths visible (${plugins.length} plugin(s), ${themes.length} theme(s))`,
      severity: 'low',
      status: 'inconclusive',
      evidence: `Plugins: ${plugins.slice(0, 6).join(', ') || 'none'}; Themes: ${themes.slice(0, 4).join(', ') || 'none'}`,
      explanation: 'Asset paths are normal on WordPress sites, but outdated public plugins/themes are a common risk vector. No vulnerability exploitation or version probing was performed.',
      recommendation: 'Audit installed plugins/themes, remove unused ones, and enable automatic security updates.',
    });
  }

  return {
    detected: true,
    version: wpVersion,
    plugins,
    themes,
    indicators: wpIndicators,
    status: wpVersion || !isHttps ? 'failed' : 'passed',
  };
}

export async function runDnsSecurityChecks(hostname, { dkimSelector = null, dnsResolver = dns, signal = null } = {}) {
  const domain = getRegistrableDomain(hostname);
  const findings = [];
  if (!domain) {
    addFinding(findings, {
      category: 'dns',
      checkKey: 'dns_records',
      title: 'DNS checks skipped for IP address target',
      severity: 'info',
      status: 'not_checked',
      evidence: `Target is an IP literal (${hostname}).`,
      explanation: 'Domain-level records (MX, NS, SPF, DMARC, DKIM) do not apply to raw IP addresses.',
      recommendation: 'Scan using the website domain name to evaluate DNS email and routing security.',
    });
    return {
      findings,
      records: { domain: null, a: [], aaaa: [], mx: [], ns: [], txt: [], spf: null, dmarc: null, dkim: null },
      status: 'not_checked',
    };
  }

  const safeResolve = async (fn, arg) => {
    if (signal?.aborted) {
      const abortErr = new Error('Security scan cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    let onAbort = null;
    try {
      const lookupPromise = withTimeout(fn(arg), DNS_TIMEOUT_MS, 'DNS lookup');
      const val = signal
        ? await Promise.race([
            lookupPromise,
            new Promise((_, reject) => {
              onAbort = () => {
                const abortErr = new Error('Security scan cancelled.');
                abortErr.name = 'AbortError';
                reject(abortErr);
              };
              signal.addEventListener('abort', onAbort, { once: true });
            }),
          ])
        : await lookupPromise;
      return { ok: true, value: val, error: null };
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        const abortErr = new Error('Security scan cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const code = err?.code || err?.name || 'DNS_ERROR';
      if (code === 'ENODATA' || code === 'ENOTFOUND') {
        return { ok: true, value: [], error: null, empty: true };
      }
      return { ok: false, value: [], error: sanitizeShortText(code, 40) };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  };

  const [aRes, aaaaRes, mxRes, nsRes, txtRes, dmarcRes] = await Promise.all([
    safeResolve((h) => dnsResolver.resolve4(h), hostname),
    safeResolve((h) => dnsResolver.resolve6(h), hostname),
    safeResolve((d) => dnsResolver.resolveMx(d), domain),
    safeResolve((d) => dnsResolver.resolveNs(d), domain),
    safeResolve((d) => dnsResolver.resolveTxt(d), domain),
    safeResolve((d) => dnsResolver.resolveTxt(`_dmarc.${d}`), domain),
  ]);

  const a = Array.isArray(aRes.value) ? aRes.value.slice(0, 10) : [];
  const aaaa = Array.isArray(aaaaRes.value) ? aaaaRes.value.slice(0, 10) : [];
  const mx = Array.isArray(mxRes.value)
    ? mxRes.value.slice(0, 10).map((m) => ({ exchange: sanitizeShortText(m.exchange, 120), priority: Number(m.priority) || 0 }))
    : [];
  const ns = Array.isArray(nsRes.value) ? nsRes.value.slice(0, 10).map((s) => sanitizeShortText(s, 120)) : [];
  const txt = flattenTxtRecords(txtRes.value).slice(0, 20);
  const dmarcTxt = flattenTxtRecords(dmarcRes.value);

  // SPF analysis
  let spfRecord = null;
  let spfStatus = 'inconclusive';
  if (!txtRes.ok) {
    addFinding(findings, {
      category: 'dns',
      checkKey: 'dns_spf',
      title: 'SPF lookup inconclusive',
      severity: 'info',
      status: 'inconclusive',
      evidence: `DNS TXT lookup failed (${txtRes.error}).`,
      explanation: 'Could not query TXT records to check SPF. This is not counted as passed.',
      recommendation: 'Retry the scan or verify DNS resolver availability.',
    });
  } else {
    spfRecord = txt.find((t) => /^v=spf1\b/i.test(t)) || null;
    if (!spfRecord) {
      spfStatus = 'failed';
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_spf',
        title: 'Missing SPF record',
        severity: mx.length > 0 ? 'medium' : 'low',
        status: 'failed',
        evidence: `No v=spf1 TXT record found on ${domain}.`,
        explanation: 'SPF helps receiving mail servers detect forged senders spoofing your domain.',
        recommendation: mx.length > 0
          ? 'Publish a TXT record such as "v=spf1 include:<mail-provider> ~all" (or "-all").'
          : 'If this domain does not send email, publish "v=spf1 -all" to prevent spoofing.',
      });
    } else if (/\+all\b/i.test(spfRecord)) {
      spfStatus = 'failed';
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_spf',
        title: 'Permissive SPF record allows any sender (+all)',
        severity: 'high',
        status: 'failed',
        evidence: spfRecord,
        explanation: 'Using +all permits anyone on the Internet to send mail claiming to be from your domain.',
        recommendation: 'Replace +all with ~all (soft fail) or -all (hard fail).',
      });
    } else if (/\?all\b/i.test(spfRecord)) {
      spfStatus = 'failed';
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_spf',
        title: 'Neutral SPF record (?all)',
        severity: 'low',
        status: 'failed',
        evidence: spfRecord,
        explanation: 'A neutral ?all policy offers weak protection against email spoofing.',
        recommendation: 'Move to ~all or -all after confirming legitimate sending servers.',
      });
    } else {
      spfStatus = 'passed';
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_spf',
        title: 'SPF record configured',
        severity: 'info',
        status: 'passed',
        evidence: spfRecord,
        explanation: 'A restrictive SPF policy is published for this domain.',
        recommendation: 'Review included senders periodically and stay within the 10-DNS-lookup SPF limit.',
      });
    }
  }

  // DMARC analysis
  let dmarcRecord = null;
  let dmarcStatus = 'inconclusive';
  if (!dmarcRes.ok) {
    addFinding(findings, {
      category: 'dns',
      checkKey: 'dns_dmarc',
      title: 'DMARC lookup inconclusive',
      severity: 'info',
      status: 'inconclusive',
      evidence: `DNS TXT lookup for _dmarc.${domain} failed (${dmarcRes.error}).`,
      explanation: 'Could not query DMARC record; this is not counted as passed.',
      recommendation: 'Retry the scan or verify DNS resolver availability.',
    });
  } else {
    dmarcRecord = dmarcTxt.find((t) => /^v=dmarc1\b/i.test(t)) || null;
    if (!dmarcRecord) {
      dmarcStatus = 'failed';
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_dmarc',
        title: 'Missing DMARC record',
        severity: mx.length > 0 ? 'medium' : 'low',
        status: 'failed',
        evidence: `No v=DMARC1 TXT record found at _dmarc.${domain}.`,
        explanation: 'DMARC instructs receiving mail servers how to handle spoofed or unauthenticated emails.',
        recommendation: `Add a TXT record at _dmarc.${domain}: "v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}" (progress to p=reject).`,
      });
    } else {
      const pMatch = dmarcRecord.match(/\bp=([a-z]+)/i);
      const policy = pMatch ? pMatch[1].toLowerCase() : 'none';
      if (policy === 'none') {
        dmarcStatus = 'failed';
        addFinding(findings, {
          category: 'dns',
          checkKey: 'dns_dmarc',
          title: 'DMARC record is in monitor-only mode (p=none)',
          severity: 'low',
          status: 'failed',
          evidence: dmarcRecord,
          explanation: 'p=none reports spoofing attempts without blocking or quarantining them.',
          recommendation: 'After reviewing aggregate reports, enforce p=quarantine or p=reject.',
        });
      } else {
        dmarcStatus = 'passed';
        addFinding(findings, {
          category: 'dns',
          checkKey: 'dns_dmarc',
          title: `DMARC enforced (p=${policy})`,
          severity: 'info',
          status: 'passed',
          evidence: dmarcRecord,
          explanation: 'DMARC policy actively protects the domain against email spoofing.',
          recommendation: 'Monitor aggregate reports periodically.',
        });
      }
    }
  }

  // DKIM — NEVER claim missing unless a selector was explicitly supplied and checked!
  let dkimInfo = { checked: false, selector: null, record: null, status: 'not_checked' };
  if (!dkimSelector) {
    addFinding(findings, {
      category: 'dns',
      checkKey: 'dns_dkim',
      title: 'DKIM not checked (no selector provided)',
      severity: 'info',
      status: 'not_checked',
      evidence: 'DKIM requires a selector (e.g., default, google, selector1).',
      explanation: 'Because DKIM selectors are private to each mail provider, DKIM cannot be declared missing without checking the exact selector.',
      recommendation: 'Supply your mail provider DKIM selector in the optional field to verify it.',
    });
  } else {
    const dkimHost = `${dkimSelector}._domainkey.${domain}`;
    const dkimRes = await safeResolve((h) => dnsResolver.resolveTxt(h), dkimHost);
    if (!dkimRes.ok) {
      dkimInfo = { checked: true, selector: dkimSelector, record: null, status: 'inconclusive' };
      addFinding(findings, {
        category: 'dns',
        checkKey: 'dns_dkim',
        title: `DKIM lookup inconclusive for selector "${dkimSelector}"`,
        severity: 'info',
        status: 'inconclusive',
        evidence: `Lookup failed for ${dkimHost} (${dkimRes.error}).`,
        explanation: 'DNS query failed before confirming whether the DKIM record exists.',
        recommendation: 'Retry later or verify the selector name with your email provider.',
      });
    } else {
      const dkimTxt = flattenTxtRecords(dkimRes.value);
      const found = dkimTxt.find((t) => /v=dkim1\b/i.test(t) || /\bp=/i.test(t)) || null;
      if (found) {
        dkimInfo = { checked: true, selector: dkimSelector, record: sanitizeShortText(found, 200), status: 'passed' };
        addFinding(findings, {
          category: 'dns',
          checkKey: 'dns_dkim',
          title: `DKIM record found for selector "${dkimSelector}"`,
          severity: 'info',
          status: 'passed',
          evidence: `${dkimHost} -> valid DKIM TXT record present`,
          explanation: 'The specified DKIM public key record is published in DNS.',
          recommendation: 'Rotate DKIM keys periodically according to your mail provider guidance.',
        });
      } else {
        dkimInfo = { checked: true, selector: dkimSelector, record: null, status: 'failed' };
        addFinding(findings, {
          category: 'dns',
          checkKey: 'dns_dkim',
          title: `No DKIM record found for selector "${dkimSelector}"`,
          severity: 'medium',
          status: 'failed',
          evidence: `Checked ${dkimHost} and no DKIM TXT record was returned.`,
          explanation: 'The supplied selector does not currently publish a DKIM record.',
          recommendation: 'Double-check the selector name or publish the DKIM TXT record provided by your email service.',
        });
      }
    }
  }

  const overallDnsStatus =
    spfStatus === 'failed' || dmarcStatus === 'failed' || dkimInfo.status === 'failed'
      ? 'failed'
      : spfStatus === 'inconclusive' && dmarcStatus === 'inconclusive'
        ? 'inconclusive'
        : 'passed';

  return {
    findings,
    records: {
      domain,
      a,
      aaaa,
      mx,
      ns,
      txt: txt.slice(0, 10),
      spf: spfRecord,
      dmarc: dmarcRecord,
      dkim: dkimInfo,
    },
    status: overallDnsStatus,
  };
}

export function computeSecurityScore(findings = []) {
  const counts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    passed: 0,
    failed: 0,
    inconclusive: 0,
    not_checked: 0,
  };

  let deduction = 0;
  for (const f of findings) {
    if (f.status === 'passed') counts.passed += 1;
    else if (f.status === 'failed') {
      counts.failed += 1;
      if (f.severity === 'critical') { counts.critical += 1; deduction += SCORING_METHODOLOGY.deductions.critical; }
      else if (f.severity === 'high') { counts.high += 1; deduction += SCORING_METHODOLOGY.deductions.high; }
      else if (f.severity === 'medium') { counts.medium += 1; deduction += SCORING_METHODOLOGY.deductions.medium; }
      else if (f.severity === 'low') { counts.low += 1; deduction += SCORING_METHODOLOGY.deductions.low; }
    } else if (f.status === 'inconclusive') {
      counts.inconclusive += 1;
    } else {
      counts.not_checked += 1;
    }
  }

  const evaluatedCount = counts.passed + counts.failed;
  if (evaluatedCount === 0) {
    return {
      securityScore: null,
      riskLevel: 'inconclusive',
      counts,
      deduction: 0,
      methodology: SCORING_METHODOLOGY,
    };
  }

  const securityScore = Math.max(0, Math.min(100, SCORING_METHODOLOGY.baseScore - deduction));
  let riskLevel = 'low';
  if (counts.critical > 0 || securityScore < 40) riskLevel = 'critical';
  else if (counts.high >= 2 || securityScore < 60) riskLevel = 'high';
  else if (counts.high === 1 || counts.medium > 0 || securityScore < 80) riskLevel = 'medium';

  return {
    securityScore,
    riskLevel,
    counts,
    deduction,
    methodology: SCORING_METHODOLOGY,
  };
}

/**
 * Run a complete, safe, non-intrusive passive security scan against a public URL.
 * Supports dependency injection for deterministic unit tests (mocked HTTP/TLS/DNS).
 */
export async function runSecurityAudit(rawUrl, options = {}) {
  const {
    dkimSelector: rawDkim = null,
    signal: callerSignal,
    scanTimeoutMs = GLOBAL_SCAN_TIMEOUT_MS,
    validateFn = validateSecurityTargetUrl,
    requestFn = requestSecurityPinned,
    inspectTlsFn = defaultInspectTlsCertificate,
    dnsResolver = dns,
  } = options;

  const globalBudget = createGlobalScanSignal(callerSignal, scanTimeoutMs);
  const signal = globalBudget.signal;
  try {
  const dkimSelector = sanitizeDkimSelector(rawDkim);
  const startTime = Date.now();
  const initialTarget = await runWithSignal(
    () => withTimeout(validateFn(rawUrl), DNS_TIMEOUT_MS, 'URL DNS validation'),
    signal
  );

  let currentUrl = initialTarget.parsed.href;
  let finalTarget = initialTarget;
  let httpRes = null;
  let httpError = null;
  let redirectError = null;
  let redirectCount = 0;
  let sawHttps = initialTarget.parsed.protocol === 'https:';
  let tlsErrorDowngrade = false;
  const redirectChain = [currentUrl];

  for (let hop = 0; hop <= MAX_SCAN_REDIRECTS; hop += 1) {
    if (signal?.aborted) {
      const abortErr = new Error('Security scan cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const hopTarget =
      hop === 0
        ? initialTarget
        : await runWithSignal(
            () => withTimeout(validateFn(currentUrl), DNS_TIMEOUT_MS, 'Redirect DNS validation'),
            signal
          );
    finalTarget = hopTarget;
    if (hopTarget.parsed.protocol === 'https:') sawHttps = true;
    else if (sawHttps) tlsErrorDowngrade = true;

    let res;
    try {
      res = await requestFn({
        parsed: hopTarget.parsed,
        pinnedIp: hopTarget.pinnedIp,
        signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      httpError = sanitizeShortText(err?.message || err?.code || 'Unable to reach target website.', 240);
      httpRes = null;
      break;
    }

    if (res.redirectLocation) {
      if (hop === MAX_SCAN_REDIRECTS) {
        httpRes = {
          statusCode: res.statusCode,
          headers: res.headers || {},
          body: '',
          truncated: false,
          tooManyRedirects: true,
        };
        break;
      }
      let nextUrl;
      try {
        nextUrl = new URL(res.redirectLocation, hopTarget.parsed.href).href;
      } catch {
        redirectError = `Malformed redirect Location header: ${sanitizeShortText(res.redirectLocation, 140)}`;
        httpRes = {
          statusCode: res.statusCode,
          headers: res.headers || {},
          body: '',
          truncated: false,
        };
        break;
      }
      currentUrl = nextUrl;
      redirectChain.push(nextUrl);
      redirectCount += 1;
      continue;
    }

    httpRes = res;
    break;
  }

  const responseTimeMs = Date.now() - startTime;
  const finalUrl = finalTarget.parsed.href;
  const isHttps = finalUrl.startsWith('https://');
  const headers = httpRes?.headers || {};
  const html = httpRes?.body || '';

  const findings = [];

  if (httpError) {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'http_reachability',
      title: 'HTTP response could not be retrieved',
      severity: 'info',
      status: 'inconclusive',
      evidence: httpError,
      explanation: 'The passive HTTP fetch failed (e.g., TLS error, timeout, or connection refused). This is not counted as passed; TLS and DNS checks were still attempted where applicable.',
      recommendation: 'Verify the website certificate, availability, and firewall rules, then retry.',
    });
  }

  if (redirectError) {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'malformed_redirect',
      title: 'Malformed redirect Location header detected',
      severity: 'low',
      status: 'inconclusive',
      evidence: redirectError,
      explanation: 'The server returned a redirect whose Location value could not be parsed as a valid URL.',
      recommendation: 'Return a properly formatted absolute or relative URL in the Location header.',
    });
  }

  if (httpRes?.tooManyRedirects) {
    addFinding(findings, {
      category: 'configuration',
      checkKey: 'redirect_limit',
      title: 'Too many redirects encountered',
      severity: 'medium',
      status: 'inconclusive',
      evidence: `Exceeded maximum of ${MAX_SCAN_REDIRECTS} redirect hops.`,
      explanation: 'The final page could not be inspected after following the safe redirect limit.',
      recommendation: 'Simplify redirect chains to avoid loops or excessive hops.',
    });
  }

  if (signal?.aborted) {
    const abortErr = new Error('Security scan cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  // Run TLS probe (on port 443 of final hostname) & DNS checks in parallel
  const [tlsResult, dnsCheck] = await Promise.all([
    isHttps
      ? inspectTlsFn({ hostname: finalTarget.hostname, pinnedIp: finalTarget.pinnedIp, timeoutMs: TLS_TIMEOUT_MS, signal })
      : Promise.resolve(null),
    runDnsSecurityChecks(finalTarget.hostname, { dkimSelector, dnsResolver, signal }),
  ]);

  if (signal?.aborted || (tlsResult && /cancelled/i.test(String(tlsResult.error || '')))) {
    const abortErr = new Error('Security scan cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const tlsCheck = evaluateTls(findings, { finalUrl, tlsResult, tlsErrorDowngrade });
  let headerChecks = [];
  let cookieCheck = { count: 0, cookies: [], status: 'not_checked' };
  let mixedContent = { status: 'not_checked', active: [], passive: [] };
  let wpCheck = { detected: false, version: null, plugins: [], themes: [], indicators: [], status: 'not_checked' };

  if (httpRes && !httpError && !httpRes.tooManyRedirects) {
    headerChecks = evaluateSecurityHeaders(findings, headers, isHttps);
    cookieCheck = evaluateCookies(findings, headers, isHttps);
    mixedContent = evaluateMixedContent(findings, html, finalUrl);
    wpCheck = evaluateConfigurationAndWordPress(findings, headers, html, isHttps);
  }
  findings.push(...dnsCheck.findings);

  const scoring = computeSecurityScore(findings);

  return {
    id: makeId('sec'),
    targetUrl: initialTarget.parsed.href,
    finalUrl,
    hostname: finalTarget.hostname,
    status: 'completed',
    securityScore: scoring.securityScore,
    riskLevel: scoring.riskLevel,
    counts: scoring.counts,
    scoring,
    wordpressDetected: wpCheck.detected,
    httpStatus: httpRes?.statusCode ?? null,
    responseTimeMs,
    redirectCount,
    dkimSelector,
    checks: {
      redirectChain: redirectChain.slice(0, 6),
      tls: tlsCheck,
      headers: headerChecks,
      dns: { status: dnsCheck.status, records: dnsCheck.records },
      cookies: cookieCheck,
      mixedContent,
      wordpress: wpCheck,
      bodyTruncated: Boolean(httpRes?.truncated),
    },
    findings,
    limitations: [...SCAN_LIMITATIONS],
    createdAt: new Date().toISOString(),
  };
  } catch (err) {
    if (globalBudget.wasTimedOut() && !callerSignal?.aborted) {
      const tErr = new Error(`Security scan timed out after ${Math.round(scanTimeoutMs / 1000)}s.`);
      tErr.name = 'TimeoutError';
      tErr.code = 'SCAN_TIMEOUT';
      throw tErr;
    }
    throw err;
  } finally {
    globalBudget.cleanup();
  }
}

/**
 * Sanitized evidence payload for Gemini AI — NEVER includes raw HTML, cookies values, or secrets.
 */
export function buildSanitizedAiEvidence(scan) {
  return {
    hostname: scan.hostname,
    finalUrl: scan.finalUrl,
    httpStatus: scan.httpStatus,
    securityScore: scan.securityScore,
    riskLevel: scan.riskLevel,
    counts: scan.counts,
    wordpressDetected: scan.wordpressDetected,
    tlsSummary: scan.checks?.tls?.details
      ? {
          authorized: scan.checks.tls.details.authorized,
          protocol: scan.checks.tls.details.protocol,
          daysUntilExpiry: scan.checks.tls.details.daysUntilExpiry,
          hostnameMatch: scan.checks.tls.details.hostnameMatch,
          issuer: scan.checks.tls.details.issuer,
        }
      : { status: scan.checks?.tls?.status || 'not_checked' },
    dnsSummary: {
      hasSpf: Boolean(scan.checks?.dns?.records?.spf),
      hasDmarc: Boolean(scan.checks?.dns?.records?.dmarc),
      dkimStatus: scan.checks?.dns?.records?.dkim?.status || 'not_checked',
    },
    findings: (scan.findings || []).slice(0, 30).map((f) => ({
      category: f.category,
      title: f.title,
      severity: f.severity,
      status: f.status,
      evidence: f.evidence,
      recommendation: f.recommendation,
    })),
    limitations: scan.limitations || SCAN_LIMITATIONS,
  };
}

export async function saveSecurityScan(userId, scan, aiSummary = null) {
  const createdAt = scan.createdAt || new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO security_scans (
        id, user_id, target_url, final_url, hostname, status,
        security_score, risk_level,
        critical_count, high_count, medium_count, low_count,
        passed_count, failed_count, inconclusive_count, not_checked_count,
        wordpress_detected, http_status, response_time_ms, redirect_count,
        dkim_selector, scoring_json, checks_json, ai_summary_json,
        limitations_json, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        scan.id,
        userId,
        scan.targetUrl,
        scan.finalUrl || null,
        scan.hostname,
        scan.status || 'completed',
        scan.securityScore ?? null,
        scan.riskLevel || 'inconclusive',
        scan.counts?.critical || 0,
        scan.counts?.high || 0,
        scan.counts?.medium || 0,
        scan.counts?.low || 0,
        scan.counts?.passed || 0,
        scan.counts?.failed || 0,
        scan.counts?.inconclusive || 0,
        scan.counts?.not_checked || 0,
        scan.wordpressDetected ? 1 : 0,
        scan.httpStatus ?? null,
        scan.responseTimeMs ?? null,
        scan.redirectCount || 0,
        scan.dkimSelector || null,
        JSON.stringify(scan.scoring || {}),
        JSON.stringify(scan.checks || {}),
        aiSummary ? JSON.stringify(aiSummary) : null,
        JSON.stringify(scan.limitations || SCAN_LIMITATIONS),
        scan.errorMessage || null,
        createdAt,
      ]
    );

    const findings = scan.findings || [];
    if (findings.length > 0) {
      const placeholders = findings.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const values = [];
      for (const f of findings) {
        values.push(
          f.id || makeId('fnd'),
          scan.id,
          userId,
          f.category,
          f.checkKey,
          f.title,
          f.severity,
          f.status,
          f.evidence || '',
          f.explanation || '',
          f.recommendation || '',
          createdAt
        );
      }
      await tx.execute(
        `INSERT INTO security_findings (
          id, scan_id, user_id, category, check_key, title,
          severity, status, evidence, explanation, recommendation, created_at
        ) VALUES ${placeholders}`,
        values
      );
    }
  });
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatScanSummaryRow(row) {
  return {
    id: row.id,
    targetUrl: row.target_url,
    finalUrl: row.final_url,
    hostname: row.hostname,
    status: row.status,
    securityScore: row.security_score === null ? null : Number(row.security_score),
    riskLevel: row.risk_level,
    counts: {
      critical: Number(row.critical_count) || 0,
      high: Number(row.high_count) || 0,
      medium: Number(row.medium_count) || 0,
      low: Number(row.low_count) || 0,
      passed: Number(row.passed_count) || 0,
      failed: Number(row.failed_count) || 0,
      inconclusive: Number(row.inconclusive_count) || 0,
      not_checked: Number(row.not_checked_count) || 0,
    },
    wordpressDetected: Boolean(row.wordpress_detected),
    httpStatus: row.http_status === null ? null : Number(row.http_status),
    responseTimeMs: row.response_time_ms === null ? null : Number(row.response_time_ms),
    redirectCount: Number(row.redirect_count) || 0,
    dkimSelector: row.dkim_selector || null,
    createdAt: row.created_at,
  };
}

export async function listSecurityScans(userId, { limit = 50, hostname = '' } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const cleanHost = hostname ? normalizeHostnameForValidation(hostname) : '';
  const summaryCols = `id, target_url, final_url, hostname, status, security_score, risk_level,
    critical_count, high_count, medium_count, low_count, passed_count, failed_count,
    inconclusive_count, not_checked_count, wordpress_detected, http_status,
    response_time_ms, redirect_count, dkim_selector, created_at`;
  const rows = cleanHost
    ? await db.query(
        `SELECT ${summaryCols} FROM security_scans WHERE user_id = ? AND hostname = ? ORDER BY created_at DESC LIMIT ?`,
        [userId, cleanHost, safeLimit]
      )
    : await db.query(
        `SELECT ${summaryCols} FROM security_scans WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
        [userId, safeLimit]
      );
  return rows.map(formatScanSummaryRow);
}

export async function getSecurityScanById(userId, scanId) {
  if (!scanId || typeof scanId !== 'string') return null;
  const row = await db.queryOne(
    `SELECT * FROM security_scans WHERE id = ? AND user_id = ?`,
    [scanId, userId]
  );
  if (!row) return null;

  const findingRows = await db.query(
    `SELECT * FROM security_findings WHERE scan_id = ? AND user_id = ? ORDER BY created_at ASC`,
    [scanId, userId]
  );
  const sevOrder = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const statusOrder = { failed: 0, inconclusive: 1, not_checked: 2, passed: 3 };
  const findings = findingRows
    .map((f) => ({
      id: f.id,
      category: f.category,
      checkKey: f.check_key,
      title: f.title,
      severity: f.severity,
      status: f.status,
      evidence: f.evidence,
      explanation: f.explanation,
      recommendation: f.recommendation,
      createdAt: f.created_at,
    }))
    .sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9) || (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9));

  return {
    ...formatScanSummaryRow(row),
    scoring: safeJsonParse(row.scoring_json, SCORING_METHODOLOGY),
    checks: safeJsonParse(row.checks_json, {}),
    aiSummary: safeJsonParse(row.ai_summary_json, null),
    limitations: safeJsonParse(row.limitations_json, [...SCAN_LIMITATIONS]),
    errorMessage: row.error_message || null,
    findings,
  };
}

export async function compareSecurityScans(userId, scanIdA, scanIdB) {
  const [scanA, scanB] = await Promise.all([
    getSecurityScanById(userId, scanIdA),
    getSecurityScanById(userId, scanIdB),
  ]);
  if (!scanA || !scanB) return null;

  const mapFailed = (scan) => {
    const m = new Map();
    for (const f of scan.findings || []) {
      if (f.status === 'failed') m.set(f.checkKey, f);
    }
    return m;
  };
  const failedA = mapFailed(scanA);
  const failedB = mapFailed(scanB);

  const resolved = [];
  const introduced = [];
  const persisting = [];
  for (const [k, f] of failedA.entries()) {
    if (!failedB.has(k)) resolved.push(f);
    else persisting.push(failedB.get(k));
  }
  for (const [k, f] of failedB.entries()) {
    if (!failedA.has(k)) introduced.push(f);
  }

  const scoreDelta =
    scanA.securityScore !== null && scanB.securityScore !== null
      ? scanB.securityScore - scanA.securityScore
      : null;

  return {
    previous: scanA,
    current: scanB,
    scoreDelta,
    resolved,
    introduced,
    persisting,
  };
}

export async function deleteSecurityScan(userId, scanId) {
  if (!scanId || typeof scanId !== 'string') return false;
  let deleted = false;
  await db.transaction(async (tx) => {
    const exists = await tx.queryOne(
      `SELECT id FROM security_scans WHERE id = ? AND user_id = ?`,
      [scanId, userId]
    );
    if (!exists) return;
    await tx.execute(`DELETE FROM security_findings WHERE scan_id = ? AND user_id = ?`, [scanId, userId]);
    const res = await tx.execute(`DELETE FROM security_scans WHERE id = ? AND user_id = ?`, [scanId, userId]);
    deleted = (res?.changes ?? res?.rowCount ?? 0) > 0;
  });
  return deleted;
}
