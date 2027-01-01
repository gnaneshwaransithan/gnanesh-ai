import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import cookieParser from 'cookie-parser';
import apiRoutes from '../routes/api.js';
import db, {
  initDatabase,
  runMigration016FileBlobs,
  runMigration017NotesFileManager,
} from '../database/db.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { requireCsrf } from '../middleware/csrf.js';
import { requireNotViewer } from '../middleware/auth.js';
import { AUTH_COOKIE_NAME, CSRF_COOKIE_NAME } from '../config/constants.js';
import {
  bootstrapNotesHandler,
  createNoteFolderHandler,
  createNoteItemHandler,
  deleteNoteFolderHandler,
  deleteNoteItemHandler,
  downloadNoteFileHandler,
  getNoteItemHandler,
  listNoteFoldersHandler,
  listNoteItemsHandler,
  updateNoteFolderHandler,
  updateNoteItemHandler,
  uploadNoteFilesHandler,
} from '../controllers/notesController.js';
import {
  DEFAULT_NOTE_FOLDERS,
  MAX_NOTE_FILE_BYTES,
  classifyUploadedFile,
  createNoteFolder,
  createNoteItem,
  deleteNoteFolder,
  deleteNoteItem,
  ensureDefaultFoldersForUser,
  getNoteItem,
  listNoteFolders,
  listNoteItems,
  readNoteFileBlob,
  updateNoteFolder,
  updateNoteItem,
  uploadNoteFile,
  validateLinkUrl,
} from './notesService.js';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');
const VALID_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

const PG_STORAGE_ENV = {
  NODE_ENV: 'production',
  STORAGE_PROVIDER: 'postgres',
  DATABASE_URL: 'postgresql://mock@localhost:5432/mock',
  ALLOW_EPHEMERAL_STORAGE: 'false',
  POSTGRES_STORAGE_WARN_BYTES: String(50 * 1024 * 1024),
};

const LOCAL_STORAGE_ENV = {
  NODE_ENV: 'test',
  STORAGE_PROVIDER: 'local',
};

function makeSqliteDb(dbPath) {
  const raw = new Database(dbPath);
  raw.pragma('journal_mode = WAL');
  raw.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
  `);
  const wrap = (runner) => ({
    isPostgres: true, // Exercises PG-style file_blobs path with real SQLite execution
    raw,
    async query(sql, params = []) {
      return runner.prepare(sql).all(...params);
    },
    async queryOne(sql, params = []) {
      return runner.prepare(sql).get(...params) || null;
    },
    async execute(sql, params = []) {
      const res = runner.prepare(sql).run(...params);
      return { changes: Number(res.changes || 0), lastInsertRowid: res.lastInsertRowid };
    },
    async transaction(fn) {
      let out;
      const runTx = () => fn(wrap(raw));
      // Synchronous BEGIN/COMMIT compatible with async callback inside single-threaded SQLite test
      raw.exec('BEGIN IMMEDIATE');
      try {
        out = await runTx();
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore rollback errors
        }
        throw err;
      }
    },
    close() {
      raw.close();
    },
  });
  return wrap(raw);
}

function makeTempEnv(prefix = 'gnanesh-notes-test-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'notes.sqlite');
  const localDir = path.join(tmpDir, 'notes-files');
  fs.mkdirSync(localDir, { recursive: true });
  return {
    tmpDir,
    dbPath,
    localDir,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('Migration 017 is idempotent and auto-creates 6 default folders once (even under concurrency)', async () => {
  const env = makeTempEnv();
  const testDb = makeSqliteDb(env.dbPath);
  try {
    const first = await runMigration017NotesFileManager(testDb);
    const second = await runMigration017NotesFileManager(testDb);
    assert.equal(first.applied, true);
    assert.equal(second.applied, false);
    assert.equal(second.alreadyApplied, true);

    // Concurrent first-time visits must yield exactly 6 default folders
    const results = await Promise.all([
      ensureDefaultFoldersForUser('user-a', testDb),
      ensureDefaultFoldersForUser('user-a', testDb),
      ensureDefaultFoldersForUser('user-a', testDb),
    ]);
    const totalCreated = results.reduce((acc, r) => acc + r.created, 0);
    assert.equal(totalCreated, 6);

    const folders = await listNoteFolders('user-a', { dbClient: testDb });
    assert.deepEqual(
      folders.map((f) => f.name),
      DEFAULT_NOTE_FOLDERS.map((f) => f.name)
    );
    assert.deepEqual(
      folders.map((f) => f.name),
      ['Prompts', 'Images', 'Documents', 'Code Snippets', 'Ideas', 'Others']
    );
    assert.ok(folders.every((f) => f.isDefault === true));

    // Subsequent visit creates 0 duplicates
    const repeat = await ensureDefaultFoldersForUser('user-a', testDb);
    assert.equal(repeat.created, 0);
    const foldersAfter = await listNoteFolders('user-a', { dbClient: testDb });
    assert.equal(foldersAfter.length, 6);

    // Second user gets their own independent 6 default folders
    const userBFolders = await listNoteFolders('user-b', { dbClient: testDb });
    assert.equal(userBFolders.length, 6);
    assert.ok(userBFolders.every((f) => f.userId === 'user-b'));
    assert.notEqual(userBFolders[0].id, folders[0].id);
  } finally {
    testDb.close();
    env.cleanup();
  }
});

test('nested folders, rename, move, circular-move guard, and recursive delete with blob cleanup', async () => {
  const env = makeTempEnv();
  const testDb = makeSqliteDb(env.dbPath);
  try {
    await runMigration016FileBlobs(testDb);
    await runMigration017NotesFileManager(testDb);

    const defaults = await listNoteFolders('user-a', { dbClient: testDb });
    const prompts = defaults.find((f) => f.slug === 'prompts');
    assert.ok(prompts);

    const shiva = await createNoteFolder(
      'user-a',
      { name: 'Shiva Image Creation', parentId: prompts.id },
      { dbClient: testDb }
    );
    assert.equal(shiva.parentId, prompts.id);
    assert.equal(shiva.isDefault, false);

    const nested = await createNoteFolder(
      'user-a',
      { name: 'Dramatic Lighting', parentId: shiva.id },
      { dbClient: testDb }
    );
    assert.equal(nested.parentId, shiva.id);

    // Cannot move folder into itself
    await assert.rejects(
      () => updateNoteFolder('user-a', shiva.id, { parentId: shiva.id }, { dbClient: testDb }),
      (err) => err.status === 400 && /itself/i.test(err.message)
    );

    // Cannot move folder into its own descendant
    await assert.rejects(
      () => updateNoteFolder('user-a', shiva.id, { parentId: nested.id }, { dbClient: testDb }),
      (err) => err.status === 400 && /subfolders/i.test(err.message)
    );

    // Rename & add item + file inside nested folder
    const renamed = await updateNoteFolder(
      'user-a',
      nested.id,
      { name: 'Studio Lighting' },
      { dbClient: testDb }
    );
    assert.equal(renamed.name, 'Studio Lighting');

    const prompt = await createNoteItem(
      'user-a',
      {
        folderId: nested.id,
        itemType: 'prompt',
        title: 'Hero Portrait Prompt',
        content: 'Dramatic blue rim lighting, 85mm lens',
        tags: ['shiva', 'lighting'],
      },
      { dbClient: testDb }
    );
    const uploaded = await uploadNoteFile(
      'user-a',
      {
        folderId: nested.id,
        file: { originalname: 'ref.png', buffer: VALID_PNG, mimetype: 'image/png' },
      },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );

    // Recursive list from parent folder includes descendant items
    const recursiveItems = await listNoteItems(
      'user-a',
      { folderId: prompts.id, recursive: true },
      { dbClient: testDb }
    );
    assert.equal(recursiveItems.length, 2);

    // Move nested folder to root works cleanly
    const moved = await updateNoteFolder('user-a', shiva.id, { parentId: null }, { dbClient: testDb });
    assert.equal(moved.parentId, null);

    // Deleting parent deletes descendants, DB items, and stored file_blobs
    const del = await deleteNoteFolder('user-a', shiva.id, {
      dbClient: testDb,
      localDir: env.localDir,
      env: PG_STORAGE_ENV,
    });
    assert.equal(del.deleted, true);
    assert.equal(del.deletedFolders, 2);
    assert.equal(del.deletedItems, 2);

    const remainingBlobs = await testDb.query('SELECT object_key FROM file_blobs');
    assert.equal(remainingBlobs.length, 0);
    await assert.rejects(() => getNoteItem('user-a', prompt.id, { dbClient: testDb }), { status: 404 });
    await assert.rejects(() => getNoteItem('user-a', uploaded.id, { dbClient: testDb }), { status: 404 });
  } finally {
    testDb.close();
    env.cleanup();
  }
});

test('notes, prompts, links, search, favorites, sorting, and auto-routing work correctly', async () => {
  const env = makeTempEnv();
  const testDb = makeSqliteDb(env.dbPath);
  try {
    await runMigration017NotesFileManager(testDb);

    // Reject dangerous URL schemes
    assert.throws(() => validateLinkUrl('javascript:alert(1)'), { status: 400 });
    assert.throws(() => validateLinkUrl('data:text/html,hi'), { status: 400 });
    assert.equal(validateLinkUrl('https://example.com/docs'), 'https://example.com/docs');

    const prompt = await createNoteItem(
      'user-a',
      {
        title: 'Zebra Cinematic Prompt',
        itemType: 'prompt',
        content: 'Ultra wide shot, cold rim light',
        tags: ['cinema', 'lighting'],
        isFavorite: true,
      },
      { dbClient: testDb }
    );
    const code = await createNoteItem(
      'user-a',
      {
        title: 'Alpha Helper',
        itemType: 'code',
        content: 'export const add = (a, b) => a + b;',
        tags: ['js', 'util'],
      },
      { dbClient: testDb }
    );
    const link = await createNoteItem(
      'user-a',
      {
        title: 'MDN Docs',
        itemType: 'link',
        url: 'https://developer.mozilla.org/',
        content: 'JavaScript reference',
        tags: ['docs'],
      },
      { dbClient: testDb }
    );

    const folders = await listNoteFolders('user-a', { dbClient: testDb });
    const promptFolder = folders.find((f) => f.slug === 'prompts');
    const codeFolder = folders.find((f) => f.slug === 'code-snippets');
    assert.equal(prompt.folderId, promptFolder.id);
    assert.equal(code.folderId, codeFolder.id);

    // Update note content & toggle favorite
    const updated = await updateNoteItem(
      'user-a',
      link.id,
      { title: 'MDN Web Docs', content: 'Updated JS reference', isFavorite: true },
      { dbClient: testDb }
    );
    assert.equal(updated.title, 'MDN Web Docs');
    assert.equal(updated.isFavorite, true);

    // Search matches content, tag, and URL
    assert.equal((await listNoteItems('user-a', { search: 'rim light' }, { dbClient: testDb })).length, 1);
    assert.equal((await listNoteItems('user-a', { search: 'cinema' }, { dbClient: testDb })).length, 1);
    assert.equal((await listNoteItems('user-a', { search: 'mozilla.org' }, { dbClient: testDb })).length, 1);

    // Favorites filter
    const favs = await listNoteItems('user-a', { favoritesOnly: true }, { dbClient: testDb });
    assert.equal(favs.length, 2);

    // Type filter
    const promptsOnly = await listNoteItems('user-a', { itemType: 'prompt' }, { dbClient: testDb });
    assert.equal(promptsOnly.length, 1);

    // Sorting by name ASC
    const byName = await listNoteItems('user-a', { sortBy: 'name', sortDir: 'asc' }, { dbClient: testDb });
    assert.deepEqual(
      byName.map((i) => i.title),
      ['Alpha Helper', 'MDN Web Docs', 'Zebra Cinematic Prompt']
    );

    // Sorting by type ASC
    const byType = await listNoteItems('user-a', { sortBy: 'type', sortDir: 'asc' }, { dbClient: testDb });
    assert.deepEqual(
      byType.map((i) => i.itemType),
      ['code', 'link', 'prompt']
    );
  } finally {
    testDb.close();
    env.cleanup();
  }
});

test('file upload validation, magic bytes, .env.example, ZIP, rollback, and PG blob persistence across restart', async () => {
  const env = makeTempEnv();
  let testDb = makeSqliteDb(env.dbPath);
  try {
    await runMigration016FileBlobs(testDb);
    await runMigration017NotesFileManager(testDb);

    assert.equal(classifyUploadedFile('.env.example'), 'code');
    assert.equal(classifyUploadedFile('app.js'), 'code');
    assert.equal(classifyUploadedFile('photo.png'), 'image');
    assert.equal(classifyUploadedFile('archive.zip'), 'archive');

    // Reject spoofed PNG, spoofed PDF, unsupported .exe / .svg, and oversized >10MB
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'fake.png', buffer: Buffer.from('not a png') } },
          { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      (err) => err.status === 400 && /image extension/i.test(err.message)
    );
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'fake.pdf', buffer: Buffer.from('hello world') } },
          { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      (err) => err.status === 400 && /PDF/i.test(err.message)
    );
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'malware.exe', buffer: Buffer.from('MZ') } },
          { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      { status: 400 }
    );
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'vector.svg', buffer: Buffer.from('<svg></svg>') } },
          { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      { status: 400 }
    );
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'big.pdf', buffer: Buffer.alloc(MAX_NOTE_FILE_BYTES + 1, 0x25) } },
          { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      (err) => err.status === 400 && /10 MB/i.test(err.message)
    );

    // Upload valid PNG, PDF, JS, .env.example, ZIP into file_blobs (PG mode)
    const pngItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: 'cover.png', buffer: VALID_PNG, mimetype: 'image/png' }, tags: 'design,hero' },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );
    const pdfItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: 'spec.pdf', buffer: VALID_PDF, mimetype: 'application/pdf' } },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );
    const jsItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: 'helper.js', buffer: Buffer.from('console.log("ok");\n', 'utf8') } },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );
    const envItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: '.env.example', buffer: Buffer.from('PORT=3001\n', 'utf8') } },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );
    const zipItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: 'bundle.zip', buffer: VALID_ZIP } },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );

    assert.equal(jsItem.itemType, 'code');
    assert.match(jsItem.content, /console\.log\("ok"\)/);
    assert.equal(envItem.itemType, 'code');
    assert.match(envItem.content, /PORT=3001/);
    assert.equal(zipItem.itemType, 'archive');
    assert.equal(pngItem.itemType, 'image');
    assert.equal(pdfItem.itemType, 'document');

    // Confirm local disk received zero files in postgres mode
    assert.deepEqual(fs.readdirSync(env.localDir), []);

    // Verify rollback deletes orphan blob if DB insert fails
    const failingDb = {
      ...testDb,
      async execute(sql, params) {
        if (sql.includes('INSERT INTO note_items')) {
          throw new Error('Simulated DB write error');
        }
        return testDb.execute(sql, params);
      },
      async transaction(fn) {
        return fn(this);
      },
    };
    const countBefore = (await testDb.query('SELECT object_key FROM file_blobs')).length;
    await assert.rejects(
      () =>
        uploadNoteFile(
          'user-a',
          { file: { originalname: 'rollback.png', buffer: VALID_PNG } },
          { dbClient: failingDb, localDir: env.localDir, env: PG_STORAGE_ENV }
        ),
      /Simulated DB write error/
    );
    const countAfter = (await testDb.query('SELECT object_key FROM file_blobs')).length;
    assert.equal(countAfter, countBefore);

    // Simulate backend restart: close & reopen DB file
    testDb.close();
    testDb = makeSqliteDb(env.dbPath);

    const pngRead = await readNoteFileBlob('user-a', pngItem.id, {
      dbClient: testDb,
      localDir: env.localDir,
      env: PG_STORAGE_ENV,
    });
    assert.equal(pngRead.canInline, true);
    assert.ok(pngRead.buffer.equals(VALID_PNG));

    const jsRead = await readNoteFileBlob('user-a', jsItem.id, {
      dbClient: testDb,
      localDir: env.localDir,
      env: PG_STORAGE_ENV,
    });
    assert.equal(jsRead.canInline, false);
    assert.equal(jsRead.buffer.toString('utf8'), 'console.log("ok");\n');

    // Delete item removes blob
    await deleteNoteItem('user-a', pngItem.id, {
      dbClient: testDb,
      localDir: env.localDir,
      env: PG_STORAGE_ENV,
    });
    assert.equal((await testDb.query('SELECT object_key FROM file_blobs')).length, countBefore - 1);

    // Also verify local storage provider mode works smoothly
    const localItem = await uploadNoteFile(
      'user-a',
      { file: { originalname: 'local.txt', buffer: Buffer.from('hello local') } },
      { dbClient: testDb, localDir: env.localDir, env: LOCAL_STORAGE_ENV }
    );
    const localRead = await readNoteFileBlob('user-a', localItem.id, {
      dbClient: testDb,
      localDir: env.localDir,
      env: LOCAL_STORAGE_ENV,
    });
    assert.equal(localRead.buffer.toString('utf8'), 'hello local');
  } finally {
    testDb.close();
    env.cleanup();
  }
});

test('strict user-to-user isolation blocks cross-user reads, writes, moves, downloads, and deletes', async () => {
  const env = makeTempEnv();
  const testDb = makeSqliteDb(env.dbPath);
  try {
    await runMigration016FileBlobs(testDb);
    await runMigration017NotesFileManager(testDb);

    const aFolders = await listNoteFolders('user-a', { dbClient: testDb });
    const aFolder = aFolders.find((f) => f.slug === 'ideas');
    const aNote = await createNoteItem(
      'user-a',
      { folderId: aFolder.id, title: 'Private Idea', content: 'Top secret plan' },
      { dbClient: testDb }
    );
    const aFile = await uploadNoteFile(
      'user-a',
      { folderId: aFolder.id, file: { originalname: 'secret.pdf', buffer: VALID_PDF } },
      { dbClient: testDb, localDir: env.localDir, env: PG_STORAGE_ENV }
    );

    // User B cannot access User A's folder, note, or file
    await assert.rejects(() => getNoteItem('user-b', aNote.id, { dbClient: testDb }), { status: 404 });
    await assert.rejects(
      () => updateNoteItem('user-b', aNote.id, { title: 'Hacked' }, { dbClient: testDb }),
      { status: 404 }
    );
    await assert.rejects(() => deleteNoteItem('user-b', aNote.id, { dbClient: testDb }), { status: 404 });
    await assert.rejects(
      () =>
        readNoteFileBlob('user-b', aFile.id, {
          dbClient: testDb,
          localDir: env.localDir,
          env: PG_STORAGE_ENV,
        }),
      { status: 404 }
    );
    await assert.rejects(
      () => updateNoteFolder('user-b', aFolder.id, { name: 'Stolen' }, { dbClient: testDb }),
      { status: 404 }
    );
    await assert.rejects(() => deleteNoteFolder('user-b', aFolder.id, { dbClient: testDb }), { status: 404 });
    await assert.rejects(
      () => createNoteFolder('user-b', { name: 'Injected', parentId: aFolder.id }, { dbClient: testDb }),
      { status: 404 }
    );
    await assert.rejects(
      () => createNoteItem('user-b', { folderId: aFolder.id, title: 'Injected' }, { dbClient: testDb }),
      { status: 404 }
    );
    const bList = await listNoteItems('user-b', {}, { dbClient: testDb });
    assert.equal(bList.length, 0);
  } finally {
    testDb.close();
    env.cleanup();
  }
});

test('Notes HTTP routes enforce auth, CSRF, viewer RBAC, CRUD, and safe download headers', async () => {
  await initDatabase();
  const suffix = crypto.randomUUID().slice(0, 8);
  const normalUserId = `notes_u_${suffix}`;
  const viewerUserId = `notes_v_${suffix}`;
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at)
     VALUES (?, ?, ?, 'test-hash', 'user', ?)`,
    [normalUserId, 'Notes User', `notes-${suffix}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at)
     VALUES (?, ?, ?, 'test-hash', 'viewer', ?)`,
    [viewerUserId, 'Viewer User', `viewer-${suffix}@example.com`, now]
  );

  // 1. Production apiRoutes app to verify real requireAuth & requireCsrf
  const prodApp = express();
  prodApp.use(cookieParser());
  prodApp.use(express.json());
  prodApp.use('/api', requireCsrf);
  prodApp.use('/api', apiRoutes);
  prodApp.use(errorHandler);

  // 2. Controller-level app with injected test user & real requireNotViewer
  const ctrlApp = express();
  ctrlApp.use(cookieParser());
  ctrlApp.use(express.json());
  ctrlApp.use('/api', requireCsrf);
  ctrlApp.use('/api', (req, _res, next) => {
    const uid = req.headers['x-test-user'];
    const role = req.headers['x-test-role'] || 'user';
    if (uid) req.user = { id: uid, role };
    next();
  });
  ctrlApp.get('/api/notes/bootstrap', bootstrapNotesHandler);
  ctrlApp.get('/api/notes/folders', listNoteFoldersHandler);
  ctrlApp.post('/api/notes/folders', requireNotViewer, createNoteFolderHandler);
  ctrlApp.patch('/api/notes/folders/:id', requireNotViewer, updateNoteFolderHandler);
  ctrlApp.delete('/api/notes/folders/:id', requireNotViewer, deleteNoteFolderHandler);
  ctrlApp.get('/api/notes/items', listNoteItemsHandler);
  ctrlApp.get('/api/notes/items/:id', getNoteItemHandler);
  ctrlApp.post('/api/notes/items', requireNotViewer, createNoteItemHandler);
  ctrlApp.patch('/api/notes/items/:id', requireNotViewer, updateNoteItemHandler);
  ctrlApp.delete('/api/notes/items/:id', requireNotViewer, deleteNoteItemHandler);
  ctrlApp.post('/api/notes/upload', requireNotViewer, uploadNoteFilesHandler);
  ctrlApp.get('/api/notes/items/:id/file', downloadNoteFileHandler);
  ctrlApp.use(errorHandler);

  const prodServer = await new Promise((resolve) => {
    const s = prodApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const ctrlServer = await new Promise((resolve) => {
    const s = ctrlApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  const prodBase = `http://127.0.0.1:${prodServer.address().port}/api`;
  const ctrlBase = `http://127.0.0.1:${ctrlServer.address().port}/api`;
  const csrfToken = 'notes-csrf-token-123';
  const headersFor = (userId, role = 'user') => ({
    Cookie: `${AUTH_COOKIE_NAME}=dummy; ${CSRF_COOKIE_NAME}=${csrfToken}`,
    'X-CSRF-Token': csrfToken,
    'X-Test-User': userId,
    'X-Test-Role': role,
    Origin: 'http://localhost:5173',
    'Content-Type': 'application/json',
  });

  try {
    // Unauthenticated rejected with 401
    const unauth = await fetch(`${prodBase}/notes/bootstrap`);
    assert.equal(unauth.status, 401);

    // Viewer can read (200) but cannot mutate (403)
    const viewerRead = await fetch(`${ctrlBase}/notes/bootstrap`, {
      headers: headersFor(viewerUserId, 'viewer'),
    });
    assert.equal(viewerRead.status, 200);
    const viewerJson = await viewerRead.json();
    assert.equal(viewerJson.folders.length, 6);

    const viewerCreate = await fetch(`${ctrlBase}/notes/folders`, {
      method: 'POST',
      headers: headersFor(viewerUserId, 'viewer'),
      body: JSON.stringify({ name: 'Blocked' }),
    });
    assert.equal(viewerCreate.status, 403);

    // Normal user bootstrap + create/update/delete item
    const bootRes = await fetch(`${ctrlBase}/notes/bootstrap`, {
      headers: headersFor(normalUserId),
    });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.folders.length, 6);

    const createRes = await fetch(`${ctrlBase}/notes/items`, {
      method: 'POST',
      headers: headersFor(normalUserId),
      body: JSON.stringify({
        title: 'API Created Prompt',
        itemType: 'prompt',
        content: 'Make it crisp',
      }),
    });
    assert.equal(createRes.status, 201);
    const { item } = await createRes.json();
    assert.equal(item.itemType, 'prompt');

    // Upload a .js file via service on default DB and verify download headers force attachment + nosniff
    const jsItem = await uploadNoteFile(normalUserId, {
      file: { originalname: 'script.js', buffer: Buffer.from('alert(1);\n', 'utf8') },
    });
    const dlRes = await fetch(`${ctrlBase}/notes/items/${jsItem.id}/file?inline=1`, {
      headers: headersFor(normalUserId),
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dlRes.headers.get('cache-control'), 'private, no-store');
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/i);
    assert.equal(await dlRes.text(), 'alert(1);\n');

    // Viewer cannot download normal user's file
    const crossDl = await fetch(`${ctrlBase}/notes/items/${jsItem.id}/file`, {
      headers: headersFor(viewerUserId, 'viewer'),
    });
    assert.equal(crossDl.status, 404);

    await deleteNoteItem(normalUserId, jsItem.id);
    await deleteNoteItem(normalUserId, item.id);
  } finally {
    await db.execute('DELETE FROM note_items WHERE user_id IN (?, ?)', [normalUserId, viewerUserId]);
    await db.execute('DELETE FROM note_folders WHERE user_id IN (?, ?)', [normalUserId, viewerUserId]);
    await db.execute('DELETE FROM users WHERE id IN (?, ?)', [normalUserId, viewerUserId]);
    prodServer.closeAllConnections?.();
    ctrlServer.closeAllConnections?.();
    prodServer.close();
    ctrlServer.close();
  }
});

test('Batch 1 MED-01 & MED-02: Spoofed client MIME type is ignored for .sh/.vue uploads and summary counts are accurate', async () => {
  await initDatabase();
  const suffix = crypto.randomUUID().slice(0, 8);
  const uid = `mime_user_${suffix}`;
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [uid, 'Mime User', `mime-${suffix}@example.com`, now]
  );
  const tmpDir = path.join(os.tmpdir(), `gnanesh-notes-mime-${suffix}`);
  try {
    const uploaded = await uploadNoteFile(
      uid,
      {
        file: {
          originalname: 'script.sh',
          mimetype: 'image/png', // spoofed client MIME type
          buffer: Buffer.from('#!/bin/sh\necho hi\n', 'utf8'),
        },
      },
      { dbClient: db, localDir: tmpDir }
    );
    assert.equal(uploaded.mimeType, 'text/plain; charset=utf-8');
    const blobInfo = await readNoteFileBlob(uid, uploaded.id, { dbClient: db, localDir: tmpDir });
    assert.equal(blobInfo.canInline, false);
    assert.equal(blobInfo.mimeType, 'text/plain; charset=utf-8');

    const counts = await (await import('./notesService.js')).getNotesSummaryCounts(uid, { dbClient: db });
    assert.equal(counts.totalItems, 1);
    assert.ok(counts.totalBytes > 0);
  } finally {
    await db.execute('DELETE FROM note_items WHERE user_id = ?', [uid]);
    await db.execute('DELETE FROM note_folders WHERE user_id = ?', [uid]);
    await db.execute('DELETE FROM users WHERE id = ?', [uid]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 5: uploadNoteFilesHandler preserves HTTP 413 when per-user quota is exceeded', async () => {
  await initDatabase();
  const suffix = crypto.randomUUID().slice(0, 8);
  const uid = `quota_user_${suffix}`;
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)`,
    [uid, 'Quota User', `quota-${suffix}@example.com`, now]
  );
  // Seed a synthetic row at full 250 MB quota
  await db.execute(
    `INSERT INTO note_items (id, user_id, folder_id, title, item_type, content, tags_json, is_favorite, size_bytes, created_at, updated_at)
     VALUES (?, ?, NULL, 'Big Filler', 'note', '', '[]', 0, ?, ?, ?)`,
    [`nitem_fill_${suffix}`, uid, 250 * 1024 * 1024, now, now]
  );

  const { uploadNoteFilesHandler } = await import('../controllers/notesController.js');
  let statusCode = 200;
  let body = null;
  const mockRes = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  try {
    await uploadNoteFilesHandler(
      {
        user: { id: uid },
        files: [
          {
            originalname: 'tiny.txt',
            mimetype: 'text/plain',
            buffer: Buffer.from('hello world', 'utf8'),
          },
        ],
        body: {},
      },
      mockRes,
      (err) => {
        if (err) throw err;
      }
    );
    assert.equal(statusCode, 413);
    assert.match(body?.error || '', /quota exceeded/i);
  } finally {
    await db.execute('DELETE FROM note_items WHERE user_id = ?', [uid]);
    await db.execute('DELETE FROM note_folders WHERE user_id = ?', [uid]);
    await db.execute('DELETE FROM users WHERE id = ?', [uid]);
  }
});

test('MED-02: listNoteItems applies SQL-level LIMIT, OFFSET, and escaped LIKE search', async () => {
  const captured = [];
  const spyDb = {
    async query(sql, params = []) {
      captured.push({ sql, params });
      return [];
    },
    async queryOne() {
      return null;
    },
    async execute() {
      return { changes: 0 };
    },
  };

  await listNoteItems(
    'user-sql-limit-test',
    { search: '50%_off\\deal', limit: 25, offset: 50 },
    { dbClient: spyDb }
  );

  assert.equal(captured.length, 1);
  assert.match(captured[0].sql, /LIMIT \? OFFSET \?$/);
  assert.match(captured[0].sql, /LIKE \? ESCAPE '\\'/);
  assert.equal(captured[0].params.at(-2), 25);
  assert.equal(captured[0].params.at(-1), 50);
  // Wildcards %, _, and \ must be escaped before wrapping in %...%
  assert.equal(captured[0].params[1], '%50\\%\\_off\\\\deal%');
});

test('listNoteItems with includeFullContent=false projects preview and flags contentTruncated', async () => {
  const spyDb = {
    async query(sql) {
      assert.match(sql, /SUBSTR\(COALESCE\(content, ''\), 1, 280\) AS content/);
      assert.match(sql, /LENGTH\(COALESCE\(content, ''\)\) AS content_length/);
      return [
        {
          id: 'n1',
          user_id: 'u1',
          title: 'Long Note',
          item_type: 'note',
          content: 'a'.repeat(280),
          content_length: 900,
          tags_json: '[]',
          is_favorite: 0,
          size_bytes: 900,
          created_at: '2026-01-01',
          updated_at: '2026-01-01',
        },
      ];
    },
    async queryOne() {
      return null;
    },
    async execute() {
      return { changes: 0 };
    },
  };

  const items = await listNoteItems('u1', { includeFullContent: false }, { dbClient: spyDb });
  assert.equal(items.length, 1);
  assert.equal(items[0].content.length, 280);
  assert.equal(items[0].contentLength, 900);
  assert.equal(items[0].contentTruncated, true);
});
