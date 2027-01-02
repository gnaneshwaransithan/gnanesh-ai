import { DEFAULT_REQUEST_TIMEOUT_MS, fetchWithTimeout } from '../utils/fetchWithTimeout.js';

const API_ORIGIN = (import.meta.env?.VITE_API_URL || '').replace(/\/+$/, '');
const API_BASE = API_ORIGIN ? `${API_ORIGIN}/api` : '/api';

let csrfToken = '';

export function setCsrfToken(token) {
  if (typeof token === 'string' && token) {
    csrfToken = token;
  }
}

export function resolveApiUrl(path = '') {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return API_ORIGIN ? `${API_ORIGIN}${path}` : path;
}

let csrfPromise = null;

async function ensureCsrfToken() {
  if (csrfToken) return csrfToken;
  if (csrfPromise) return csrfPromise;
  csrfPromise = (async () => {
    try {
      const res = await fetchWithTimeout(`${API_BASE}/auth/csrf`, { credentials: 'include' }, 10000);
      const data = await res.json().catch(() => null);
      if (data?.csrfToken) csrfToken = data.csrfToken;
    } catch {
      // ignore
    } finally {
      csrfPromise = null;
    }
    return csrfToken;
  })();
  return csrfPromise;
}

async function request(path, options = {}, _csrfRetried = false) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = await ensureCsrfToken();
    if (token) headers['X-CSRF-Token'] = token;
  }

  const res = await fetchWithTimeout(
    `${API_BASE}${path}`,
    {
      ...options,
      headers,
      credentials: 'include',
    },
    timeoutMs
  );
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => null) : null;

  if (data?.csrfToken) {
    csrfToken = data.csrfToken;
  }

  if (
    res.status === 403 &&
    !_csrfRetried &&
    !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
    data?.code === 'CSRF_INVALID'
  ) {
    csrfToken = '';
    const refreshed = await ensureCsrfToken();
    if (refreshed) {
      return request(path, options, true);
    }
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    err.guest = data?.guest;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  auth: {
    session: () => request('/auth/session'),
    getCsrf: () => request('/auth/csrf'),
    me: () => request('/auth/me'),
    storage: () => request('/auth/storage'),
    login: (payload) =>
      request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    register: (payload) =>
      request('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    exchangeGoogleHandoff: (code) =>
      request('/auth/google/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
    logout: async () => {
      try {
        return await request('/auth/logout', {
          method: 'POST',
        });
      } finally {
        csrfToken = '';
      }
    },
  },

  getHealth: () => request('/health'),

  listConversations: () => request('/conversations'),
  getConversation: (id) => request(`/conversations/${encodeURIComponent(id)}`),
  renameConversation: (id, title) =>
    request(`/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    }),
  deleteConversation: (id) => request(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  uploadFiles: (fileList) => {
    const formData = new FormData();
    for (const file of fileList) {
      formData.append('files', file);
    }
    return request('/workspace/upload', {
      method: 'POST',
      body: formData,
    });
  },

  uploadImage: (file) => {
    const formData = new FormData();
    formData.append('image', file);
    return request('/chat/upload-image', {
      method: 'POST',
      body: formData,
    });
  },

  getImageUsage: (signal, model = '') =>
    request(model ? `/images/usage?model=${encodeURIComponent(model)}` : '/images/usage', {
      signal,
    }),

  generateImage: ({
    prompt,
    negativePrompt = '',
    seed = '',
    guidance = 5,
    numSteps = 20,
    steps = null,
    width = 1024,
    height = 1024,
    aspectRatio = '1:1',
    stylePreset = '',
    model = '@cf/leonardo/phoenix-1.0',
    referenceFile = null,
    signal,
  } = {}) => {
    const isFlux = model === '@cf/black-forest-labs/flux-1-schnell';
    if (referenceFile) {
      const err = new Error(
        isFlux
          ? 'Reference images are not supported by FLUX.1-schnell (@cf/black-forest-labs/flux-1-schnell). Remove the reference image to generate.'
          : 'Reference images are not supported by Image Studio (@cf/leonardo/phoenix-1.0). Remove the reference image to generate.'
      );
      err.status = 400;
      err.code = isFlux
        ? 'CLOUDFLARE_REFERENCE_IMAGE_UNSUPPORTED'
        : 'PHOENIX_REFERENCE_IMAGE_UNSUPPORTED';
      return Promise.reject(err);
    }

    let payload;
    if (isFlux) {
      // Strictly send only FLUX-supported parameters (no negativePrompt, seed, guidance, width/height, aspectRatio)
      payload = {
        prompt,
        steps: Number(steps ?? numSteps),
        stylePreset,
        model,
      };
    } else {
      const cleanSeed =
        seed !== null && seed !== undefined && String(seed).trim() !== ''
          ? String(seed).trim()
          : null;
      payload = {
        prompt,
        negativePrompt: String(negativePrompt || ''),
        ...(cleanSeed !== null ? { seed: Number(cleanSeed) } : {}),
        guidance: Number(guidance),
        numSteps: Number(numSteps),
        width: Number(width),
        height: Number(height),
        aspectRatio,
        stylePreset,
        model,
      };
    }

    return request('/images/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
      timeoutMs: 60000,
    });
  },

  listProjects: () => request('/projects'),
  createProject: (payload) =>
    request('/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  updateProject: (id, payload) =>
    request(`/projects/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  deleteProject: (id) => request(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getSettings: () => request('/settings'),
  saveSettings: (payload) =>
    request('/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  testConnection: (payload) =>
    request('/settings/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  documents: {
    upload: (file) => {
      const formData = new FormData();
      formData.append('document', file);
      return request('/documents/upload', {
        method: 'POST',
        body: formData,
      });
    },
    list: () => request('/documents'),
    get: (id) => request(`/documents/${encodeURIComponent(id)}`),
    fetchFileBlob: async (id) => {
      const res = await fetchWithTimeout(
        `${API_BASE}/documents/${encodeURIComponent(id)}/file`,
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || 'Original document file unavailable.');
      }
      return res.blob();
    },
    remove: (id) => request(`/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    plan: (payload) =>
      request('/documents/generate/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    exportFile: (payload) =>
      request('/documents/generate/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    listGenerated: () => request('/documents/generated'),
    downloadGenerated: async (downloadUrl, fallbackFilename = 'document.pdf') => {
      const targetUrl = resolveApiUrl(downloadUrl);
      const res = await fetchWithTimeout(
        targetUrl,
        {
          method: 'GET',
          credentials: 'include',
        },
        60000
      );
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || `Download failed (${res.status})`);
      }
      const disposition = res.headers.get('content-disposition') || '';
      const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
      let filename = fallbackFilename;
      if (match?.[1]) {
        try {
          filename = decodeURIComponent(match[1]);
        } catch {
          filename = match[1];
        }
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    },
    removeGenerated: (id) => request(`/documents/generated/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    advancedGenerate: (payload, callbacks) =>
      streamPost('/documents/advanced/generate', payload, callbacks),
    regenerateSection: (payload) =>
      request('/documents/advanced/regenerate-section', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
  },
  tools: {
    auditWebsite: (payload, options = {}) =>
      request('/tools/audit-website', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: options.timeoutMs || 90000,
      }),
    startWebsiteAudit: (payload) =>
      request('/tools/audit-website/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    getWebsiteAuditStatus: (jobId) =>
      request(`/tools/audit-website/jobs/${encodeURIComponent(jobId)}`),
    assistWriting: (payload) =>
      request('/tools/writing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    compareProducts: (payload) =>
      request('/tools/price-compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    trackProduct: (payload) =>
      request('/tools/products/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    listTrackedProducts: () => request('/tools/products/tracked'),
    untrackProduct: (id) =>
      request(`/tools/products/tracked/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    comparePdfs: (formData) =>
      request('/tools/compare/pdfs', {
        method: 'POST',
        body: formData,
      }),
    compareDocuments: (formData) =>
      request('/tools/compare/documents', {
        method: 'POST',
        body: formData,
      }),
    convertFiles: (formData) =>
      request('/tools/convert', {
        method: 'POST',
        body: formData,
      }),
  },
  designInspector: {
    discover: (payload, signal) =>
      request('/design-inspector/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 90000,
      }),
    startJob: (payload, signal) =>
      request('/design-inspector/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      }),
    getJobStatus: (jobId, signal) =>
      request(`/design-inspector/jobs/${encodeURIComponent(jobId)}`, { signal }),
    cancelJob: (jobId) =>
      request(`/design-inspector/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
    listHistory: ({ search = '', limit = 30, offset = 0 } = {}, signal) => {
      const qs = new URLSearchParams();
      if (search) qs.set('search', search);
      if (limit) qs.set('limit', String(limit));
      if (offset) qs.set('offset', String(offset));
      return request(`/design-inspector/history?${qs.toString()}`, { signal });
    },
    getHistoryItem: (id, signal) =>
      request(`/design-inspector/history/${encodeURIComponent(id)}`, { signal }),
    deleteHistoryItem: (id) =>
      request(`/design-inspector/history/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    resumeJob: (id) =>
      request(`/design-inspector/history/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
    retryFailed: (id) =>
      request(`/design-inspector/history/${encodeURIComponent(id)}/retry-failed`, { method: 'POST' }),
    getAiFix: (issue, signal) =>
      request('/design-inspector/ai-fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issue }),
        signal,
        timeoutMs: 45000,
      }),
    captureScreenshot: (payload, signal) =>
      request('/design-inspector/screenshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 35000,
      }),
    downloadReportPdf: async (report, aiFixes = {}, _csrfRetried = false) => {
      const token = await ensureCsrfToken();
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['X-CSRF-Token'] = token;
      // PDF service embeds at most 6 screenshots; trim excess dataUrls to keep payload fast and well under 12 MB
      const compactReport = report && Array.isArray(report.screenshots)
        ? {
            ...report,
            screenshots: report.screenshots.filter((s) => s?.dataUrl).slice(0, 6),
          }
        : report;
      const res = await fetchWithTimeout(
        `${API_BASE}/design-inspector/report.pdf`,
        {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({ report: compactReport, aiFixes }),
        },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (res.status === 403 && !_csrfRetried && body?.code === 'CSRF_INVALID') {
          csrfToken = '';
          const refreshed = await ensureCsrfToken();
          if (refreshed) {
            return api.designInspector.downloadReportPdf(report, aiFixes, true);
          }
        }
        throw new Error(body?.error || `Failed to generate PDF report (HTTP ${res.status}).`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const fnMatch = cd.match(/filename="([^"]+)"/i);
      const filename =
        fnMatch?.[1] ||
        `GnaneshAI-Website-Audit-Report-${new Date().toISOString().slice(0, 10)}.pdf`;
      const blob = await res.blob();
      return { blob, filename };
    },
  },
  reminders: {
    parse: (payload) =>
      request('/reminders/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    list: () => request('/reminders'),
    create: (payload) =>
      request('/reminders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    update: (id, payload) =>
      request(`/reminders/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    complete: (id) =>
      request(`/reminders/${encodeURIComponent(id)}/complete`, {
        method: 'POST',
      }),
    remove: (id) =>
      request(`/reminders/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    checkDue: (targets = null) =>
      request('/reminders/check-due', {
        method: 'POST',
        ...(targets
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ targets }),
            }
          : {}),
      }),
    channelsStatus: () => request('/reminders/channels'),
    subscribePush: (subscription) =>
      request('/reminders/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription }),
      }),
    unsubscribePush: (endpoint = '') =>
      request('/reminders/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      }),
  },

  securityAuditor: {
    runScan: (payload, signal) =>
      request('/security-auditor/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 90000,
      }),
    listScans: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      return request(`/security-auditor/scans${qs.toString() ? `?${qs.toString()}` : ''}`);
    },
    getScan: (id) => request(`/security-auditor/scans/${encodeURIComponent(id)}`),
    compareScans: (previousId, currentId) =>
      request(
        `/security-auditor/scans/compare?previousId=${encodeURIComponent(previousId)}&currentId=${encodeURIComponent(currentId)}`
      ),
    deleteScan: (id) =>
      request(`/security-auditor/scans/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    getReportPdfUrl: (id) =>
      `${API_BASE}/security-auditor/scans/${encodeURIComponent(id)}/report.pdf`,
  },

  notes: {
    bootstrap: () => request('/notes/bootstrap'),
    listFolders: () => request('/notes/folders'),
    createFolder: (payload) =>
      request('/notes/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    updateFolder: (id, payload) =>
      request(`/notes/folders/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    deleteFolder: (id) =>
      request(`/notes/folders/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    listItems: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request(`/notes/items${suffix}`);
    },
    getItem: (id) => request(`/notes/items/${encodeURIComponent(id)}`),
    createItem: (payload) =>
      request('/notes/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    updateItem: (id, payload) =>
      request(`/notes/items/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    deleteItem: (id) =>
      request(`/notes/items/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    uploadFiles: (files, { folderId = '', tags = '' } = {}) => {
      const formData = new FormData();
      if (folderId) formData.append('folderId', folderId);
      if (tags) formData.append('tags', tags);
      for (const file of files || []) {
        formData.append('files', file);
      }
      return request('/notes/upload', {
        method: 'POST',
        body: formData,
        timeoutMs: 60000,
      });
    },
    getFileUrl: (id, { inline = false } = {}) =>
      `${API_BASE}/notes/items/${encodeURIComponent(id)}/file${inline ? '?inline=1' : ''}`,
    downloadFile: async (id, fallbackFilename = 'download') => {
      const res = await fetchWithTimeout(
        `${API_BASE}/notes/items/${encodeURIComponent(id)}/file`,
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Download failed (HTTP ${res.status}).`);
      }
      const disposition = res.headers.get('content-disposition') || '';
      const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
      let filename = fallbackFilename;
      if (match?.[1]) {
        try {
          filename = decodeURIComponent(match[1]);
        } catch {
          filename = match[1];
        }
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
    },
    fetchFileBlob: async (id, { inline = true } = {}) => {
      const res = await fetchWithTimeout(
        `${API_BASE}/notes/items/${encodeURIComponent(id)}/file${inline ? '?inline=1' : ''}`,
        { credentials: 'include' },
        60000
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `Unable to load file preview (HTTP ${res.status}).`);
      }
      return res.blob();
    },
  },

  /**
   * Stage 3 Backend API Contract for Resume Shortlister:
   * - GET    /api/shortlister/jobs
   * - POST   /api/shortlister/jobs
   * - GET    /api/shortlister/candidates?jobId=&search=&minScore=&status=&page=&limit=
   * - GET    /api/shortlister/candidates/:id
   * - POST   /api/shortlister/upload (multipart FormData: jobId, files[])
   * - POST   /api/shortlister/candidates/:id/retry
   * - PATCH  /api/shortlister/candidates/:id/decision ({ status, notes })
   * - GET    /api/shortlister/candidates/:id/pdf
   * - GET    /api/shortlister/export.xlsx?source=&scope=&jobId=&search=&minScore=&status=
   */
  shortlister: {
    listJobs: () => request('/shortlister/jobs'),
    createJob: (payload) =>
      request('/shortlister/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    listCandidates: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request(`/shortlister/candidates${suffix}`);
    },
    getCandidate: (id) => request(`/shortlister/candidates/${encodeURIComponent(id)}`),
    uploadResumes: (jobId, files) => {
      const formData = new FormData();
      if (jobId) formData.append('jobId', jobId);
      for (const file of files || []) {
        formData.append('resumes', file);
      }
      return request('/shortlister/upload', {
        method: 'POST',
        body: formData,
      });
    },
    retryCandidate: (id) =>
      request(`/shortlister/candidates/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
      }),
    updateDecision: (id, payload) =>
      request(`/shortlister/candidates/${encodeURIComponent(id)}/decision`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    deleteCandidate: (id) =>
      request(`/shortlister/candidates/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    getPdfUrl: (id) => `${API_BASE}/shortlister/candidates/${encodeURIComponent(id)}/pdf`,
    getReportPdfUrl: (id) => `${API_BASE}/shortlister/candidates/${encodeURIComponent(id)}/report.pdf`,
    getExportExcelUrl: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      return `${API_BASE}/shortlister/export.xlsx${qs.toString() ? `?${qs.toString()}` : ''}`;
    },
    getGoogleSheetStatus: (jobId) => {
      const qs = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
      return request(`/shortlister/google-sheet/status${qs}`);
    },
    connectGoogleSheet: (payload) =>
      request('/shortlister/google-sheet/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    connectGoogleForm: (payload) =>
      request('/shortlister/google-form/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    reconnectCentralizedGoogleForm: (payload = {}) =>
      request('/shortlister/google-form/reconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    syncGoogleSheetNow: (connectionId) =>
      request(`/shortlister/google-sheet/connections/${encodeURIComponent(connectionId)}/sync`, {
        method: 'POST',
      }),
    disconnectGoogleSheet: (connectionId) =>
      request(`/shortlister/google-sheet/connections/${encodeURIComponent(connectionId)}`, {
        method: 'DELETE',
      }),
  },
  admin: {
    getOverview: () => request('/admin/overview'),
    listUsers: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request(`/admin/users${suffix}`);
    },
    createUser: (payload) =>
      request('/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    approveUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    rejectUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    suspendUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}/suspend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    banUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}/ban`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    restoreUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    deleteUser: (id, payload = {}) =>
      request(`/admin/users/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }),
    updateUserRole: (id, role) =>
      request(`/admin/users/${encodeURIComponent(id)}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      }),
    updateUserStatus: (id, isActive) =>
      request(`/admin/users/${encodeURIComponent(id)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive }),
      }),
    listAuditLogs: (params = {}) => {
      const qs = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request(`/admin/audit-logs${suffix}`);
    },
  },
};

/**
 * Consume an SSE POST stream from /api/chat or /api/workspace/analyze.
 */
export async function streamPost(
  path,
  payload,
  { onMeta, onToken, onStatus, onProgress, onImageStatus, onImage, onDone, onError, signal },
  _csrfRetried = false
) {
  const token = await ensureCsrfToken();
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'X-CSRF-Token': token } : {}),
      },
      credentials: 'include',
      body: JSON.stringify({ ...payload, stream: true }),
      signal,
    });
  } catch (networkErr) {
    if (networkErr?.name === 'AbortError') throw networkErr;
    const err = new Error(
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'No internet connection. Please reconnect and try again.'
        : 'Unable to reach the server. Please check your connection and try again.'
    );
    err.code = 'NETWORK_ERROR';
    throw err;
  }

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    if (res.status === 403 && !_csrfRetried && errData?.code === 'CSRF_INVALID') {
      csrfToken = '';
      const refreshed = await ensureCsrfToken();
      if (refreshed) {
        return streamPost(
          path,
          payload,
          { onMeta, onToken, onStatus, onProgress, onImageStatus, onImage, onDone, onError, signal },
          true
        );
      }
    }
    const err = new Error(errData.error || `Streaming request failed (${res.status})`);
    err.status = res.status;
    err.code = errData.code;
    err.guest = errData.guest;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    onDone?.(data);
    return;
  }

  if (!res.body) {
    throw new Error('Server returned an empty response stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let receivedTerminalEvent = false;

  const processEvent = (rawEvent) => {
    const lines = rawEvent.split('\n');
    let eventType = 'message';
    let dataStr = '';

    for (const line of lines) {
      if (line.startsWith('event:')) eventType = line.slice(6).trim();
      if (line.startsWith('data:')) {
        dataStr += line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      }
    }

    if (!dataStr) return;
    let data;
    try {
      data = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (eventType === 'meta') onMeta?.(data);
    else if (eventType === 'token') onToken?.(data.token);
    else if (eventType === 'status') onStatus?.(data);
    else if (eventType === 'progress') onProgress?.(data);
    else if (eventType === 'image_status') onImageStatus?.(data);
    else if (eventType === 'image') onImage?.(data.image);
    else if (eventType === 'done') {
      receivedTerminalEvent = true;
      onDone?.(data);
    } else if (eventType === 'error') {
      receivedTerminalEvent = true;
      const sseErr = new Error(data.error || 'AI error');
      if (data.guest) {
        sseErr.guest = data.guest;
      }
      onError?.(sseErr);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';

      for (const rawEvent of events) {
        processEvent(rawEvent);
      }
    }
    if (buffer.trim()) {
      processEvent(buffer);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (!receivedTerminalEvent) {
    onError?.(new Error('Stream ended unexpectedly before receiving a complete response.'));
  }
}
