export const ACTIVE_PAGE_STORAGE_KEY = 'gnanesh_active_page';

export const VALID_PAGES = new Set([
  'dashboard',
  'chat',
  'workspace',
  'documents',
  'images',
  'auditor',
  'design-inspector',
  'security',
  'writing',
  'prices',
  'voice',
  'compare',
  'shortlister',
  'shortlister-detail',
  'reminders',
  'notes',
  'projects',
  'settings',
  'admin',
]);

export const GUEST_ALLOWED_PAGES = new Set(['dashboard', 'chat']);

export function normalizePageId(page) {
  if (typeof page !== 'string') return 'dashboard';
  const trimmed = page.trim().toLowerCase();
  return VALID_PAGES.has(trimmed) ? trimmed : 'dashboard';
}

export function resolveAccessiblePage(
  page,
  { isAuthenticated, isAdmin = false, isMainAdmin = false, allowLocalUnauthed = false }
) {
  const normalized = normalizePageId(page);
  if (normalized === 'admin' && !isMainAdmin) {
    return 'dashboard';
  }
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

export const SELECTED_CANDIDATE_STORAGE_KEY = 'gnanesh_shortlister_candidate_id';

export function readUrlNavigation(loc = typeof window !== 'undefined' ? window.location : null) {
  try {
    if (!loc?.search) return { page: null, candidateId: null };
    const params = new URLSearchParams(loc.search);
    const rawPage = params.get('page');
    const candidateId = params.get('candidateId') || null;
    if (!rawPage) return { page: null, candidateId };
    return { page: normalizePageId(rawPage), candidateId };
  } catch {
    return { page: null, candidateId: null };
  }
}

export function syncUrlNavigation(page, { candidateId = null, replace = false } = {}) {
  if (typeof window === 'undefined' || !window.history) return;
  try {
    const url = new URL(window.location.href);
    const normalized = normalizePageId(page);
    if (normalized === 'dashboard') {
      url.searchParams.delete('page');
      url.searchParams.delete('candidateId');
    } else {
      url.searchParams.set('page', normalized);
      if (normalized === 'shortlister-detail' && candidateId) {
        url.searchParams.set('candidateId', String(candidateId));
      } else {
        url.searchParams.delete('candidateId');
      }
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    if (replace) {
      window.history.replaceState({ page: normalized, candidateId }, '', nextUrl);
    } else {
      window.history.pushState({ page: normalized, candidateId }, '', nextUrl);
    }
  } catch {
    // ignore history errors
  }
}
