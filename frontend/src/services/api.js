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

async function ensureCsrfToken() {
  if (csrfToken) return csrfToken;
  try {
    const res = await fetch(`${API_BASE}/auth/csrf`, { credentials: 'include' });
    const data = await res.json().catch(() => null);
    if (data?.csrfToken) csrfToken = data.csrfToken;
  } catch {
    // ignore
  }
  return csrfToken;
}

async function request(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = await ensureCsrfToken();
    if (token) headers['X-CSRF-Token'] = token;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (data?.csrfToken) {
    csrfToken = data.csrfToken;
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    err.guest = data?.guest;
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
  getConversation: (id) => request(`/conversations/${id}`),
  renameConversation: (id, title) =>
    request(`/conversations/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    }),
  deleteConversation: (id) => request(`/conversations/${id}`, { method: 'DELETE' }),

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

  generateImage: ({ prompt, referenceFile = null, signal } = {}) => {
    if (referenceFile) {
      const formData = new FormData();
      formData.append('prompt', prompt);
      formData.append('referenceImage', referenceFile);
      return request('/images/generate', {
        method: 'POST',
        body: formData,
        signal,
      });
    }
    return request('/images/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
      signal,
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
    request(`/projects/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),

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
    get: (id) => request(`/documents/${id}`),
    fetchFileBlob: async (id) => {
      const res = await fetch(`${API_BASE}/documents/${encodeURIComponent(id)}/file`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || 'Original document file unavailable.');
      }
      return res.blob();
    },
    remove: (id) => request(`/documents/${id}`, { method: 'DELETE' }),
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
      const res = await fetch(targetUrl, {
        method: 'GET',
        credentials: 'include',
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || `Download failed (${res.status})`);
      }
      const disposition = res.headers.get('content-disposition') || '';
      const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
      const filename = match?.[1] ? decodeURIComponent(match[1]) : fallbackFilename;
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
    removeGenerated: (id) => request(`/documents/generated/${id}`, { method: 'DELETE' }),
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
    auditWebsite: (payload) =>
      request('/tools/audit-website', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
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
};

/**
 * Consume an SSE POST stream from /api/chat or /api/workspace/analyze.
 */
export async function streamPost(
  path,
  payload,
  { onMeta, onToken, onStatus, onProgress, onImageStatus, onImage, onDone, onError, signal }
) {
  const token = await ensureCsrfToken();
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-CSRF-Token': token } : {}),
    },
    credentials: 'include',
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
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

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let receivedTerminalEvent = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';

    for (const rawEvent of events) {
      const lines = rawEvent.split('\n');
      let eventType = 'message';
      let dataStr = '';

      for (const line of lines) {
        if (line.startsWith('event: ')) eventType = line.slice(7).trim();
        if (line.startsWith('data: ')) dataStr += line.slice(6);
      }

      if (!dataStr) continue;
      let data;
      try {
        data = JSON.parse(dataStr);
      } catch {
        continue;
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
    }
  }

  if (!receivedTerminalEvent) {
    onError?.(new Error('Stream ended unexpectedly before receiving a complete response.'));
  }
}
