import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_PAGE_STORAGE_KEY,
  GUEST_ALLOWED_PAGES,
  VALID_PAGES,
  normalizePageId,
  persistPage,
  readPersistedPage,
  readUrlNavigation,
  resolveAccessiblePage,
} from './navigationUtils.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('normalizePageId accepts all valid pages and falls back to dashboard for invalid ones', () => {
  for (const page of VALID_PAGES) {
    assert.equal(normalizePageId(page), page);
  }
  assert.equal(normalizePageId('unknown-page'), 'dashboard');
  assert.equal(normalizePageId(''), 'dashboard');
  assert.equal(normalizePageId(null), 'dashboard');
});

test('persistPage and readPersistedPage preserve selected page across refresh', () => {
  const storage = createMemoryStorage();
  persistPage(storage, 'chat');
  assert.equal(storage.getItem(ACTIVE_PAGE_STORAGE_KEY), 'chat');
  assert.equal(readPersistedPage(storage), 'chat');

  persistPage(storage, 'workspace');
  assert.equal(readPersistedPage(storage), 'workspace');

  // Invalid stored value falls back safely to dashboard
  storage.setItem(ACTIVE_PAGE_STORAGE_KEY, 'not-a-real-route');
  assert.equal(readPersistedPage(storage), 'dashboard');
});

test('resolveAccessiblePage enforces guest restrictions on refresh while preserving allowed pages', () => {
  for (const page of GUEST_ALLOWED_PAGES) {
    assert.equal(resolveAccessiblePage(page, { isAuthenticated: false }), page);
  }

  for (const page of VALID_PAGES) {
    if (!GUEST_ALLOWED_PAGES.has(page)) {
      assert.equal(
        resolveAccessiblePage(page, { isAuthenticated: false }),
        'dashboard',
        `Guest should not retain protected page ${page} on refresh`
      );
    }
    assert.equal(
      resolveAccessiblePage(page, {
        isAuthenticated: true,
        isAdmin: page === 'admin',
        isMainAdmin: page === 'admin',
      }),
      page,
      `Authorized user should retain ${page} on refresh`
    );
  }
});

test('readUrlNavigation parses shortlister and candidate detail URL parameters safely', () => {
  assert.deepEqual(readUrlNavigation({ search: '?page=shortlister' }), {
    page: 'shortlister',
    candidateId: null,
  });
  assert.deepEqual(
    readUrlNavigation({ search: '?page=shortlister-detail&candidateId=cand-42' }),
    {
      page: 'shortlister-detail',
      candidateId: 'cand-42',
    }
  );
  assert.deepEqual(readUrlNavigation({ search: '?page=bad-route' }), {
    page: 'dashboard',
    candidateId: null,
  });
});

test('resolveAccessiblePage blocks non-admins and regular admins from Main Admin Panel', () => {
  assert.equal(
    resolveAccessiblePage('admin', { isAuthenticated: false, isAdmin: false, isMainAdmin: false }),
    'dashboard'
  );
  assert.equal(
    resolveAccessiblePage('admin', { isAuthenticated: true, isAdmin: false, isMainAdmin: false }),
    'dashboard'
  );
  assert.equal(
    resolveAccessiblePage('admin', { isAuthenticated: true, isAdmin: true, isMainAdmin: false }),
    'dashboard'
  );
  assert.equal(
    resolveAccessiblePage('admin', { isAuthenticated: true, isAdmin: true, isMainAdmin: true }),
    'admin'
  );
});
