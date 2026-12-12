import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { Document, Packer, Paragraph } from 'docx';
import {
  compareDocuments,
  comparePdfs,
  compressPdf,
  computeLineDiff,
  convertDocxToPdf,
  convertImagesToPdf,
  convertPdfToDocx,
  createZipArchive,
  extractZipArchiveSafely,
  isSafeZipEntryPath,
  mergePdfs,
  parsePageRange,
  splitPdf,
} from './compareConvertService.js';
import { convertFilesHandler } from '../controllers/compareConvertController.js';

async function makeTestPdf(pagesText = ['Hello World']) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pagesText) {
    const p = doc.addPage([400, 400]);
    if (text) p.drawText(text, { x: 40, y: 340, size: 14, font });
  }
  return Buffer.from(await doc.save());
}

async function makeTestDocx(text = 'Hello DOCX World') {
  const doc = new Document({
    sections: [{ children: [new Paragraph(text)] }],
  });
  return Packer.toBuffer(doc);
}

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

test('computeLineDiff and compareDocuments detect added, removed, and unchanged lines', async () => {
  const diff = computeLineDiff('a\nb\nc', 'a\nb2\nc\nd');
  assert.equal(diff.unchangedCount, 2);
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.addedCount, 2);

  const docxA = await makeTestDocx('Line One\nLine Two');
  const docxB = await makeTestDocx('Line One\nLine Three');
  const docCmp = await compareDocuments(
    { originalname: 'a.docx', buffer: docxA },
    { originalname: 'b.docx', buffer: docxB }
  );
  assert.equal(docCmp.diff.addedCount, 1);
  assert.equal(docCmp.diff.removedCount, 1);
});

test('comparePdfs compares page text and flags scanned PDFs gracefully', async () => {
  const pdfA = await makeTestPdf(['Page 1 alpha', 'Page 2 beta']);
  const pdfB = await makeTestPdf(['Page 1 alpha', 'Page 2 gamma']);
  const res = await comparePdfs(
    { originalname: 'a.pdf', buffer: pdfA },
    { originalname: 'b.pdf', buffer: pdfB }
  );
  assert.equal(res.fileA.pages, 2);
  assert.equal(res.fileB.pages, 2);
  assert.equal(res.scannedWarning, null);
  assert.equal(res.pageDiffs.length, 2);

  const scannedPdf = await makeTestPdf(['']);
  const resScanned = await comparePdfs(
    { originalname: 'scan.pdf', buffer: scannedPdf },
    { originalname: 'b.pdf', buffer: pdfB }
  );
  assert.ok(resScanned.scannedWarning);
});

test('PDF <-> DOCX, Images -> PDF, Merge, Split, and Compress produce valid outputs', async () => {
  const pdfBuf = await makeTestPdf(['Invoice 101', 'Page 2 details']);
  const docxFromPdf = await convertPdfToDocx(pdfBuf);
  assert.equal(docxFromPdf[0], 0x50); // PK zip header
  assert.equal(docxFromPdf[1], 0x4b);

  const docxBuf = await makeTestDocx('Quarterly Report Summary');
  const pdfFromDocx = await convertDocxToPdf(docxBuf);
  assert.equal(pdfFromDocx.subarray(0, 5).toString('ascii'), '%PDF-');

  const imgPdf = await convertImagesToPdf([
    { originalname: 'one.png', buffer: TINY_PNG },
    { originalname: 'two.png', buffer: TINY_PNG },
  ]);
  const loadedImgPdf = await PDFDocument.load(imgPdf);
  assert.equal(loadedImgPdf.getPageCount(), 2);

  const merged = await mergePdfs([
    { originalname: 'a.pdf', buffer: pdfBuf },
    { originalname: 'b.pdf', buffer: pdfFromDocx },
  ]);
  assert.equal((await PDFDocument.load(merged)).getPageCount(), 3);

  assert.deepEqual(parsePageRange('1, 3-4', 5), [0, 2, 3]);
  const split = await splitPdf(merged, '1-2');
  assert.equal(split.extractedPages, 2);
  assert.equal((await PDFDocument.load(split.buffer)).getPageCount(), 2);

  const comp = await compressPdf(merged);
  assert.equal(comp.buffer.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(comp.compressedBytes > 0);
});

test('ZIP creation and safe extraction reject path traversal entries', async () => {
  assert.equal(isSafeZipEntryPath('docs/readme.txt'), true);
  assert.equal(isSafeZipEntryPath('../../etc/passwd'), false);
  assert.equal(isSafeZipEntryPath('/abs/path.txt'), false);
  assert.equal(isSafeZipEntryPath('bad\\win.txt'), false);

  const zipBuf = await createZipArchive([
    { originalname: 'hello.txt', buffer: Buffer.from('hello') },
    { originalname: 'hello.txt', buffer: Buffer.from('hello2') },
  ]);
  const entries = await extractZipArchiveSafely(zipBuf);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, 'hello.txt');
  assert.equal(entries[1].name, 'hello_1.txt');

  // Malicious backslash traversal zip (patch raw filename in ZIP central/local headers)
  const badZip = new JSZip();
  badZip.file('xxxxxxxx.tx', 'pwn');
  const rawBuf = await badZip.generateAsync({ type: 'nodebuffer' });
  const patched = Buffer.from(rawBuf.toString('latin1').replaceAll('xxxxxxxx.tx', 'foo\\bar.txt'), 'latin1');
  await assert.rejects(() => extractZipArchiveSafely(patched), /Unsafe ZIP entry path/i);
});

test('convertFilesHandler supports pdf-to-zip, docx-to-zip, and rejects invalid magic bytes', async () => {
  const pdfBuf = await makeTestPdf(['Zip me']);
  const docxBuf = await makeTestDocx('Zip docx');

  const runAction = async (action, files) => {
    let payload = null;
    let nextErr = null;
    await convertFilesHandler(
      { body: { action }, files },
      { json: (p) => { payload = p; }, status: () => ({ json: (p) => { payload = p; } }) },
      (e) => { nextErr = e; }
    );
    if (nextErr) throw nextErr;
    return payload;
  };

  const pdfZip = await runAction('pdf-to-zip', [{ originalname: 'doc.pdf', buffer: pdfBuf }]);
  assert.equal(pdfZip.filename, 'doc.zip');
  assert.equal(pdfZip.mimeType, 'application/zip');
  const pdfEntries = await extractZipArchiveSafely(Buffer.from(pdfZip.base64, 'base64'));
  assert.equal(pdfEntries[0].name, 'doc.pdf');

  const docxZip = await runAction('docx-to-zip', [{ originalname: 'notes.docx', buffer: docxBuf }]);
  assert.equal(docxZip.filename, 'notes.zip');
  const docxEntries = await extractZipArchiveSafely(Buffer.from(docxZip.base64, 'base64'));
  assert.equal(docxEntries[0].name, 'notes.docx');

  await assert.rejects(
    () => runAction('pdf-to-docx', [{ originalname: 'fake.pdf', buffer: Buffer.from('not a pdf') }]),
    /magic-byte validation/i
  );
});
