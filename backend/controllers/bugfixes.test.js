import test from 'node:test';
import assert from 'node:assert/strict';
import multer from 'multer';
import { errorHandler } from '../middleware/errorHandler.js';
import { safeJsonParse } from './projectController.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('errorHandler returns route-accurate Multer LIMIT_FILE_SIZE and LIMIT_FILE_COUNT messages', () => {
  const sizeErr = new multer.MulterError('LIMIT_FILE_SIZE');
  const countErr = new multer.MulterError('LIMIT_FILE_COUNT');

  const resImg = createMockRes();
  errorHandler(sizeErr, { originalUrl: '/api/chat/upload-image' }, resImg, () => {});
  assert.equal(resImg.statusCode, 400);
  assert.match(resImg.body.error, /4 MB/i);

  const resDoc = createMockRes();
  errorHandler(sizeErr, { originalUrl: '/api/documents/upload' }, resDoc, () => {});
  assert.equal(resDoc.statusCode, 400);
  assert.equal(resDoc.body.error, 'Document file exceeds the 10 MB maximum size.');

  const resNotes = createMockRes();
  errorHandler(sizeErr, { originalUrl: '/api/notes/upload' }, resNotes, () => {});
  assert.equal(resNotes.statusCode, 400);
  assert.equal(resNotes.body.error, 'Notes file exceeds the 10 MB maximum size.');

  const resWs = createMockRes();
  errorHandler(sizeErr, { originalUrl: '/api/workspace/upload' }, resWs, () => {});
  assert.equal(resWs.statusCode, 400);
  assert.match(resWs.body.error, /512 KB/i);

  const resDocCount = createMockRes();
  errorHandler(countErr, { originalUrl: '/api/documents/upload' }, resDocCount, () => {});
  assert.equal(resDocCount.statusCode, 400);
  assert.match(resDocCount.body.error, /Only 1 file/i);
});

test('safeJsonParse handles valid, null, missing, and malformed JSON safely with diagnostic logging', () => {
  assert.deepEqual(safeJsonParse('[{"name":"a.js"}]', [], 'test:valid'), [{ name: 'a.js' }]);
  assert.deepEqual(safeJsonParse(null, [], 'test:null'), []);
  assert.deepEqual(safeJsonParse(undefined, {}, 'test:undef'), {});
  assert.deepEqual(safeJsonParse('', [], 'test:empty'), []);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const res = safeJsonParse('{corrupted_json', [], 'projects:p1');
    assert.deepEqual(res, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /projects:p1/);
    assert.doesNotMatch(warnings[0], /corrupted_json/);
  } finally {
    console.warn = origWarn;
  }
});
