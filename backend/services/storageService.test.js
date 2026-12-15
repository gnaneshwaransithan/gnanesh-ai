import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getUserStorageUsage } from './storageService.js';

function createMockDb({
  isPostgres = false,
  projects = [],
  documents = [],
  generatedDocs = [],
  images = [],
  failQuery = false,
} = {}) {
  return {
    isPostgres,
    async query(sql, params) {
      if (failQuery) throw new Error('Simulated DB connection failure');
      const userId = params?.[0];
      if (sql.includes('FROM projects')) {
        return projects.filter((r) => r.user_id === userId);
      }
      if (sql.includes('FROM documents')) {
        return documents.filter((r) => r.user_id === userId);
      }
      if (sql.includes('FROM generated_documents')) {
        return generatedDocs.filter((r) => r.user_id === userId);
      }
      if (sql.includes('FROM generated_images')) {
        return images.filter((r) => r.user_id === userId);
      }
      return [];
    },
  };
}

test('getUserStorageUsage computes per-user DB + file bytes without double-counting and enforces isolation', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-storage-test-'));
  const uploadedDocsDir = path.join(tmpRoot, 'uploaded-docs');
  const generatedDocsDir = path.join(tmpRoot, 'generated-docs');
  const generatedImagesDir = path.join(tmpRoot, 'generated-images');
  fs.mkdirSync(uploadedDocsDir, { recursive: true });
  fs.mkdirSync(generatedDocsDir, { recursive: true });
  fs.mkdirSync(generatedImagesDir, { recursive: true });

  try {
    // User A files on disk
    fs.writeFileSync(path.join(uploadedDocsDir, 'doc-a1.pdf'), Buffer.alloc(120, 1));
    fs.writeFileSync(path.join(generatedDocsDir, 'gen-a1.docx'), Buffer.alloc(240, 2));
    fs.writeFileSync(path.join(generatedImagesDir, 'upload-a1.png'), Buffer.alloc(360, 3));

    // User B files on disk (must NOT be counted for User A)
    fs.writeFileSync(path.join(uploadedDocsDir, 'doc-b1.pdf'), Buffer.alloc(999, 9));
    fs.writeFileSync(path.join(generatedImagesDir, 'upload-b1.png'), Buffer.alloc(888, 9));

    const proj1Files = JSON.stringify([{ name: 'a.js', content: 'console.log(1);' }]);
    const proj2Files = JSON.stringify([{ name: 'b.py', content: 'print("hi")' }]);
    const docExtracted = 'Extracted document text';
    const docMeta = '{"pages":2}';
    const genJson = '{"sections":[{"title":"Intro"}]}';

    const mockDb = createMockDb({
      isPostgres: false,
      projects: [
        { id: 'p1', user_id: 'user-a', files_json: proj1Files },
        { id: 'p2', user_id: 'user-a', files_json: proj2Files },
        { id: 'p3', user_id: 'user-b', files_json: '{"huge":"other user project"}' },
      ],
      documents: [
        {
          id: 'doc-a1',
          user_id: 'user-a',
          file_type: 'pdf',
          extracted_text: docExtracted,
          metadata_json: docMeta,
        },
        {
          id: 'doc-b1',
          user_id: 'user-b',
          file_type: 'pdf',
          extracted_text: 'other user doc',
          metadata_json: '{}',
        },
      ],
      generatedDocs: [
        {
          id: 'gen-a1',
          user_id: 'user-a',
          filename: 'gen-a1.docx',
          content_json: genJson,
        },
      ],
      images: [
        { filename: 'upload-a1.png', user_id: 'user-a' },
        { filename: 'upload-b1.png', user_id: 'user-b' },
      ],
    });

    const usage = await getUserStorageUsage('user-a', {
      dbClient: mockDb,
      uploadedDocsDir,
      generatedDocsDir,
      generatedImagesDir,
    });

    const expectedDbBytes =
      Buffer.byteLength(proj1Files, 'utf8') +
      Buffer.byteLength(proj2Files, 'utf8') +
      Buffer.byteLength(docExtracted, 'utf8') +
      Buffer.byteLength(docMeta, 'utf8') +
      Buffer.byteLength(genJson, 'utf8');
    const expectedFileBytes = 120 + 240 + 360;

    assert.equal(usage.quotaBytes, null);
    assert.equal(usage.databaseType, 'sqlite');
    assert.equal(usage.storageLocation, 'Local SQLite');
    assert.equal(usage.databaseBytes, expectedDbBytes);
    assert.equal(usage.fileBytes, expectedFileBytes);
    assert.equal(usage.totalBytes, expectedDbBytes + expectedFileBytes);
    assert.equal(usage.breakdown.projects.count, 2);
    assert.equal(usage.breakdown.uploadedDocuments.count, 1);
    assert.equal(usage.breakdown.generatedDocuments.count, 1);
    assert.equal(usage.breakdown.generatedImages.count, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('getUserStorageUsage distinguishes PostgreSQL and handles missing files safely', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gnanesh-storage-pg-'));
  try {
    const mockDb = createMockDb({
      isPostgres: true,
      documents: [
        {
          id: 'missing-doc',
          user_id: 'user-pg',
          file_type: 'pdf',
          extracted_text: 'hello',
          metadata_json: null,
        },
      ],
      images: [{ filename: 'missing-img.png', user_id: 'user-pg' }],
    });

    const usage = await getUserStorageUsage('user-pg', {
      dbClient: mockDb,
      uploadedDocsDir: tmpRoot,
      generatedDocsDir: tmpRoot,
      generatedImagesDir: tmpRoot,
    });

    assert.equal(usage.quotaBytes, null);
    assert.equal(usage.databaseType, 'postgresql');
    assert.equal(usage.storageLocation, 'Cloud PostgreSQL');
    assert.equal(usage.databaseBytes, 5);
    assert.equal(usage.fileBytes, 0);
    assert.equal(usage.totalBytes, 5);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('getUserStorageUsage propagates DB failures safely without masking errors', async () => {
  const mockDb = createMockDb({ failQuery: true });
  await assert.rejects(
    () => getUserStorageUsage('user-err', { dbClient: mockDb }),
    /Simulated DB connection failure/
  );
});
