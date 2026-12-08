const API_ORIGIN = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const API_BASE = API_ORIGIN ? `${API_ORIGIN}/api` : '/api';

export function resolveApiUrl(path = '') {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return API_ORIGIN ? `${API_ORIGIN}${path}` : path;
}

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : null;

  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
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
};

/**
 * Consume an SSE POST stream from /api/chat or /api/workspace/analyze.
 */
export async function streamPost(
  path,
  payload,
  { onMeta, onToken, onImageStatus, onImage, onDone, onError, signal }
) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || `Streaming request failed (${res.status})`);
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
      else if (eventType === 'image_status') onImageStatus?.(data);
      else if (eventType === 'image') onImage?.(data.image);
      else if (eventType === 'done') {
        receivedTerminalEvent = true;
        onDone?.(data);
      } else if (eventType === 'error') {
        receivedTerminalEvent = true;
        onError?.(new Error(data.error || 'AI error'));
      }
    }
  }

  if (!receivedTerminalEvent) {
    onError?.(new Error('Stream ended unexpectedly before receiving a complete response.'));
  }
}
