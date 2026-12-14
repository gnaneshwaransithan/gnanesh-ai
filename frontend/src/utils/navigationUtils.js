export const ACTIVE_PAGE_STORAGE_KEY = 'gnanesh_active_page';

export const VALID_PAGES = new Set([
  'dashboard',
  'chat',
  'workspace',
  'documents',
  'images',
  'auditor',
  'writing',
  'prices',
  'voice',
  'compare',
  'reminders',
  'projects',
  'settings',
]);

export const GUEST_ALLOWED_PAGES = new Set(['dashboard', 'chat']);

export function normalizePageId(page) {
  if (typeof page !== 'string') return 'dashboard';
  const trimmed = page.trim().toLowerCase();
  return VALID_PAGES.has(trimmed) ? trimmed : 'dashboard';
}

export function resolveAccessiblePage(page, { isAuthenticated, allowLocalUnauthed = false }) {
  const normalized = normalizePageId(page);
  if (isAuthenticated || allowLocalUnauthed) {
    return normalized;
  }
  return GUEST_ALLOWED_PAGES.has(normalized) ? normalized : 'dashboard';
}

export function readPersistedPage(storage) {
  try {
    const raw = storage?.getItem?.(ACTIVE_PAGE_STORAGE_KEY);
    return normalizePageId(raw);
  } catch {
    return 'dashboard';
  }
}

export function persistPage(storage, page) {
  try {
    storage?.setItem?.(ACTIVE_PAGE_STORAGE_KEY, normalizePageId(page));
  } catch {
    // ignore storage errors (private mode / quota)
  }
}
