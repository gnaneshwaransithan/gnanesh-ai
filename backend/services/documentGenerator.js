import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import ExcelJS from 'exceljs';
import { storeCategoryFile } from './objectStorageService.js';
import {
  completeAIChat,
  getActiveProvider,
  isQuotaError,
  resolveModelForProvider,
  resolveOllamaFallbackModel,
} from './aiService.js';
import { completeOllamaChat } from './ollamaService.js';
import {
  buildDocumentHtml,
  findChromeExecutable,
  rasterizeSvgToPngWithChrome,
  renderHtmlToPdfWithChrome,
} from './documentHtmlRenderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const GENERATED_DOCS_DIR = path.resolve(__dirname, '../data/generated-docs');
fs.mkdirSync(GENERATED_DOCS_DIR, { recursive: true });

export const SUPPORTED_OUTPUT_FORMATS = new Set(['pdf', 'docx', 'xlsx', 'txt', 'csv', 'md']);
export const SUPPORTED_TEMPLATES = new Set(['professional', 'academic', 'corporate']);

const TEMPLATE_COLORS = {
  professional: { hex: '4F46E5', rgb: rgb(0.31, 0.27, 0.9), muted: rgb(0.35, 0.37, 0.45) },
  academic: { hex: '1F2937', rgb: rgb(0.12, 0.16, 0.22), muted: rgb(0.38, 0.41, 0.46) },
  corporate: { hex: '0F766E', rgb: rgb(0.06, 0.46, 0.43), muted: rgb(0.32, 0.36, 0.42) },
};

function repairJsonStringLiterals(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString) {
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') continue;
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function sanitizeJsonFromAi(raw = '') {
  const str = String(raw || '').trim();
  const fenced = str.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const base = fenced ? fenced[1].trim() : str;
  const firstBrace = base.indexOf('{');
  const lastBrace = base.lastIndexOf('}');
  const candidate =
    firstBrace !== -1 && lastBrace > firstBrace ? base.slice(firstBrace, lastBrace + 1) : base;

  try {
    return JSON.parse(candidate);
  } catch {
    const repaired = repairJsonStringLiterals(candidate).replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(repaired);
  }
}

async function runPlanCompletion({ settings, model, messages, temperature = 0.25 }) {
  try {
    return await completeAIChat({
      ollamaUrl: settings.ollamaUrl,
      model,
      temperature,
      maxTokens: 2048,
      messages,
    });
  } catch (err) {
    if (isQuotaError(err) && getActiveProvider() === 'gemini') {
      const preferredLocal =
        typeof settings.defaultModel === 'string' && !/^gemini/i.test(settings.defaultModel.trim())
          ? settings.defaultModel
          : undefined;
      const fallbackModel = await resolveOllamaFallbackModel(
        settings.ollamaUrl,
        preferredLocal
      );
      if (fallbackModel) {
        return completeOllamaChat({
          ollamaUrl: settings.ollamaUrl,
          model: fallbackModel,
          temperature,
          maxTokens: 2048,
          signal: AbortSignal.timeout(45000),
          messages,
        });
      }
      const quotaErr = new Error(
        'Gemini free-tier quota is exhausted and local Ollama is unavailable. Please try again later.'
      );
      quotaErr.status = 429;
      throw quotaErr;
    }
    throw err;
  }
}

/**
 * Use the active AI provider (Gemini or Ollama) to plan structured document or spreadsheet JSON
 * that the user can preview and edit before exporting to PDF/DOCX/XLSX/TXT/CSV/MD.
 */
export async function planDocumentContent({
  instructions,
  format = 'pdf',
  template = 'professional',
  settings,
  requestedModel,
}) {
  const model = resolveModelForProvider(requestedModel, settings.defaultModel);
  const isSpreadsheet = format === 'xlsx' || format === 'csv';

  const systemPrompt = isSpreadsheet
    ? `You are Gnanesh AI Spreadsheet Architect.
Convert the user's request or raw text/data into a valid JSON spreadsheet specification.
Return ONLY valid JSON with this exact schema:
{
  "title": "Workbook Title",
  "sheets": [
    {
      "name": "Sheet1",
      "headers": ["Column A", "Column B", "Column C"],
      "rows": [
        ["Item 1", 100, 10],
        ["Item 2", 200, 20]
      ],
      "summaryRows": [
        { "label": "Total", "formulas": { "1": "=SUM(B2:B3)", "2": "=SUM(C2:C3)" } }
      ],
      "numberFormats": { "1": "#,##0.00" }
    }
  ]
}
RULES:
1. For Text-to-Excel: organize raw text cleanly into logical columns and rows.
2. For Data-to-Excel: include real Excel formulas (=SUM(...), =AVERAGE(...), percentage formulas) in summaryRows or cells.
3. NEVER invent fake numerical values that contradict or alter supplied user numbers.
4. Keep sheet names <= 31 characters with no []:*?/\\ characters.
5. Output ONLY JSON, no markdown or extra prose.`
    : `You are Gnanesh AI Document Architect.
Create a well-organized, thorough ${template} document structure for the user's instructions.
Return ONLY valid JSON with this exact schema:
{
  "title": "Document Title",
  "subtitle": "Optional subtitle or metadata line",
  "sections": [
    {
      "heading": "Section Heading",
      "paragraphs": ["Detailed paragraph 1...", "Detailed paragraph 2..."],
      "bullets": ["Key point 1", "Key point 2"]
    }
  ],
  "tables": [
    {
      "title": "Optional Table Title",
      "headers": ["Col 1", "Col 2"],
      "rows": [["Val 1", "Val 2"]]
    }
  ]
}
RULES:
1. Organize logically with clear headings, rich paragraphs, bullet points, and tables where helpful.
2. Output ONLY valid JSON, no extra commentary.`;

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: instructions },
  ];

  // 1. Run AI completion with explicit quota fallback (never swallow AI/network errors)
  let raw = await runPlanCompletion({ settings, model, messages, temperature: 0.25 });

  // 2. Parse structured JSON (with 1 strict-JSON retry if malformed; never echo raw prompt)
  let parsed;
  try {
    parsed = sanitizeJsonFromAi(raw);
  } catch {
    raw = await runPlanCompletion({
      settings,
      model,
      temperature: 0.15,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `${instructions}\n\nIMPORTANT: Return ONLY strictly valid RFC 8259 JSON with properly escaped quotes and newlines, and no trailing commas.`,
        },
      ],
    });
    try {
      parsed = sanitizeJsonFromAi(raw);
    } catch {
      const parseErr = new Error(
        'AI returned an invalid document structure (non-JSON). Please try again.'
      );
      parseErr.status = 502;
      throw parseErr;
    }
  }

  if (isSpreadsheet) {
    if (!Array.isArray(parsed.sheets) || parsed.sheets.length === 0) {
      const err = new Error('AI did not return any spreadsheet sheets. Please refine your prompt.');
      err.status = 502;
      throw err;
    }
    return {
      title: String(parsed.title || 'Spreadsheet'),
      sheets: parsed.sheets,
    };
  }

  const sections = Array.isArray(parsed.sections) ? parsed.sections : [];
  if (sections.length === 0) {
    const err = new Error('AI returned no document sections. Please refine your prompt and retry.');
    err.status = 502;
    throw err;
  }

  return {
    title: String(parsed.title || 'Untitled Document'),
    subtitle: String(parsed.subtitle || ''),
    sections,
    tables: Array.isArray(parsed.tables) ? parsed.tables : [],
  };
}

function wrapText(text, maxWidth, font, fontSize) {
  const words = String(text || '').replace(/\s+/g, ' ').split(' ');
  const lines = [];
  let current = '';

  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(test, fontSize) <= maxWidth) {
      current = test;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

async function stampPdfHeadersAndFooters(pdfBuffer, docData) {
  const pdfDoc = await PDFDocument.load(pdfBuffer);
  const pages = pdfDoc.getPages();
  if (pages.length <= 1) return Buffer.from(await pdfDoc.save());

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const titleText = String(docData.title || 'Gnanesh AI Document').replace(/[^\x20-\x7E]/g, '').slice(0, 62);
  const catText = String(docData.categoryName || 'Document').replace(/[^\x20-\x7E]/g, '').slice(0, 36);
  const total = pages.length;

  for (let i = 1; i < total; i += 1) {
    const page = pages[i];
    const { width, height } = page.getSize();
    const margin = 45;

    // Header rule + title/category
    page.drawLine({
      start: { x: margin, y: height - 34 },
      end: { x: width - margin, y: height - 34 },
      thickness: 0.6,
      color: rgb(0.82, 0.85, 0.9),
    });
    if (titleText) {
      page.drawText(titleText, {
        x: margin,
        y: height - 28,
        size: 8,
        font: fontRegular,
        color: rgb(0.4, 0.45, 0.52),
      });
    }
    if (catText) {
      const catW = fontBold.widthOfTextAtSize(catText, 8);
      page.drawText(catText, {
        x: width - margin - catW,
        y: height - 28,
        size: 8,
        font: fontBold,
        color: rgb(0.3, 0.36, 0.46),
      });
    }

    // Footer rule + page number
    page.drawLine({
      start: { x: margin, y: 34 },
      end: { x: width - margin, y: 34 },
      thickness: 0.6,
      color: rgb(0.82, 0.85, 0.9),
    });
    page.drawText('Gnanesh AI Document Studio', {
      x: margin,
      y: 22,
      size: 8,
      font: fontRegular,
      color: rgb(0.45, 0.5, 0.56),
    });
    const pageLabel = `Page ${i + 1} of ${total}`;
    const labelW = fontBold.widthOfTextAtSize(pageLabel, 8.5);
    page.drawText(pageLabel, {
      x: width - margin - labelW,
      y: 22,
      size: 8.5,
      font: fontBold,
      color: rgb(0.15, 0.2, 0.28),
    });
  }

  return Buffer.from(await pdfDoc.save());
}

async function renderPdf(docData, template) {
  // Prefer local Headless Chrome HTML5+CSS+SVG renderer when Chrome is installed
  if (findChromeExecutable()) {
    try {
      const normalizedData = {
        ...docData,
        categoryId: docData.categoryId || (template === 'academic' ? 'research_document' : template === 'corporate' ? 'business_report' : 'educational_guide'),
      };
      const html = await buildDocumentHtml(normalizedData, {
        densityProfile: normalizedData.metadata?.densityProfile || 'standard',
      });
      const rawPdf = await renderHtmlToPdfWithChrome(html);
      return await stampPdfHeadersAndFooters(rawPdf, normalizedData);
    } catch {
      // Fall back to pdf-lib below if Chrome fails unexpectedly
    }
  }

  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const palette = TEMPLATE_COLORS[template] || TEMPLATE_COLORS.professional;

  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const margin = 52;
  const contentWidth = pageWidth - margin * 2;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const ensureSpace = (needed = 24) => {
    if (y - needed < margin) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }
  };

  // Top accent bar
  page.drawRectangle({
    x: margin,
    y: pageHeight - 28,
    width: contentWidth,
    height: 3,
    color: palette.rgb,
  });

  // Title
  const titleLines = wrapText(docData.title || 'Document', contentWidth, fontBold, 20);
  for (const line of titleLines) {
    ensureSpace(28);
    page.drawText(line, { x: margin, y, size: 20, font: fontBold, color: palette.rgb });
    y -= 26;
  }

  if (docData.subtitle) {
    const subLines = wrapText(docData.subtitle, contentWidth, fontRegular, 11);
    for (const line of subLines) {
      ensureSpace(18);
      page.drawText(line, { x: margin, y, size: 11, font: fontRegular, color: palette.muted });
      y -= 16;
    }
  }

  y -= 10;

  // Sections
  for (const sec of docData.sections || []) {
    if (sec.heading) {
      ensureSpace(32);
      y -= 6;
      const hLines = wrapText(sec.heading, contentWidth, fontBold, 13.5);
      for (const line of hLines) {
        ensureSpace(20);
        page.drawText(line, { x: margin, y, size: 13.5, font: fontBold, color: palette.rgb });
        y -= 19;
      }
    }

    for (const para of sec.paragraphs || []) {
      const pLines = wrapText(para, contentWidth, fontRegular, 10.5);
      for (const line of pLines) {
        ensureSpace(16);
        page.drawText(line, { x: margin, y, size: 10.5, font: fontRegular, color: rgb(0.12, 0.12, 0.14) });
        y -= 15;
      }
      y -= 5;
    }

    for (const bullet of sec.bullets || []) {
      const bLines = wrapText(`•  ${bullet}`, contentWidth - 14, fontRegular, 10.5);
      for (const line of bLines) {
        ensureSpace(16);
        page.drawText(line, {
          x: margin + 12,
          y,
          size: 10.5,
          font: fontRegular,
          color: rgb(0.15, 0.15, 0.18),
        });
        y -= 15;
      }
    }
    y -= 4;
  }

  // Tables
  for (const tbl of docData.tables || []) {
    if (!tbl.headers?.length) continue;
    ensureSpace(45);
    y -= 8;
    if (tbl.title) {
      page.drawText(tbl.title, { x: margin, y, size: 12, font: fontBold, color: palette.rgb });
      y -= 18;
    }

    const colCount = tbl.headers.length;
    const colWidth = contentWidth / colCount;
    const allRows = [tbl.headers, ...(tbl.rows || [])];

    allRows.forEach((row, rIdx) => {
      ensureSpace(22);
      const isHeader = rIdx === 0;
      if (isHeader) {
        page.drawRectangle({
          x: margin,
          y: y - 4,
          width: contentWidth,
          height: 18,
          color: rgb(0.93, 0.94, 0.97),
        });
      }
      row.slice(0, colCount).forEach((cell, cIdx) => {
        const cellText = String(cell ?? '').slice(0, 32);
        page.drawText(cellText, {
          x: margin + cIdx * colWidth + 4,
          y,
          size: 9.5,
          font: isHeader ? fontBold : fontRegular,
          color: rgb(0.12, 0.12, 0.14),
        });
      });
      y -= 19;
    });
  }

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

async function renderDocx(docData, template) {
  const accentHex =
    (docData.designProfile?.palette?.primary || '').replace('#', '') ||
    (TEMPLATE_COLORS[template] || TEMPLATE_COLORS.professional).hex;
  const children = [];

  children.push(
    new Paragraph({
      text: docData.title || 'Document',
      heading: HeadingLevel.TITLE,
      spacing: { after: 120 },
    })
  );

  if (docData.subtitle) {
    children.push(
      new Paragraph({
        children: [new TextRun({ text: docData.subtitle, italics: true, color: '6B7280', size: 22 })],
        spacing: { after: 200 },
      })
    );
  }

  if (docData.executiveSummary) {
    children.push(
      new Paragraph({
        children: [
          new TextRun({ text: 'Overview: ', bold: true, color: accentHex, size: 22 }),
          new TextRun({ text: String(docData.executiveSummary), size: 22 }),
        ],
        spacing: { after: 240 },
      })
    );
  }

  if (docData.executiveSummary || (docData.sections || []).length >= 3) {
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }

  const isPlaceholderCell = (val) => {
    const s = String(val ?? '').trim();
    return !s || /^(-+|n\/?a|none|null|undefined|tbd|unknown|\?)$/i.test(s);
  };

  let figNum = 0;
  const buildDocxTable = (tbl) => {
    if (!tbl?.headers?.length) return [];
    const validRows = (tbl.rows || []).filter(
      (r) => Array.isArray(r) && tbl.headers.some((_, idx) => !isPlaceholderCell(r[idx]))
    );
    if (validRows.length === 0) return [];
    const out = [];
    if (tbl.title) {
      out.push(
        new Paragraph({
          children: [new TextRun({ text: tbl.title, bold: true, size: 24, color: accentHex })],
          spacing: { before: 200, after: 100 },
        })
      );
    }
    const headerRow = new TableRow({
      children: tbl.headers.map(
        (h) =>
          new TableCell({
            shading: { fill: 'EEF2FF', type: ShadingType.CLEAR },
            children: [
              new Paragraph({
                children: [new TextRun({ text: String(h ?? ''), bold: true, size: 20 })],
              }),
            ],
          })
      ),
    });
    const dataRows = validRows.map(
      (r) =>
        new TableRow({
          children: tbl.headers.map(
            (_, idx) =>
              new TableCell({
                children: [
                  new Paragraph({
                    children: [new TextRun({ text: isPlaceholderCell(r[idx]) ? '' : String(r[idx]), size: 20 })],
                  }),
                ],
              })
          ),
        })
    );
    out.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
          top: { style: BorderStyle.SINGLE, size: 1, color: 'D1D5DB' },
          bottom: { style: BorderStyle.SINGLE, size: 1, color: 'D1D5DB' },
          left: { style: BorderStyle.SINGLE, size: 1, color: 'D1D5DB' },
          right: { style: BorderStyle.SINGLE, size: 1, color: 'D1D5DB' },
          insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: 'E5E7EB' },
          insideVertical: { style: BorderStyle.SINGLE, size: 1, color: 'E5E7EB' },
        },
        rows: [headerRow, ...dataRows],
      })
    );
    return out;
  };

  for (const sec of docData.sections || []) {
    if (sec.heading) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: sec.heading, bold: true, color: accentHex, size: 28 })],
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 260, after: 100 },
        })
      );
    }

    if (sec.summary) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: String(sec.summary), italics: true, color: '4B5563', size: 20 })],
          spacing: { after: 120 },
        })
      );
    }

    for (const para of sec.paragraphs || []) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: String(para), size: 22 })],
          spacing: { after: 120 },
        })
      );
    }

    if (sec.image?.dataUrl && /^data:image\/(?:png|jpeg|jpg);base64,/i.test(String(sec.image.dataUrl))) {
      try {
        const b64 = String(sec.image.dataUrl).split(',')[1] || '';
        const imgBuf = Buffer.from(b64, 'base64');
        const imgType = /image\/png/i.test(sec.image.dataUrl) ? 'png' : 'jpg';
        if (imgBuf.length > 0 && imgBuf.length < 5 * 1024 * 1024) {
          figNum += 1;
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new ImageRun({
                  data: imgBuf,
                  transformation: { width: 460, height: 259 },
                  type: imgType,
                }),
              ],
              spacing: { before: 140, after: 80 },
            })
          );
          const cleanImgCaption = String(sec.image.caption || sec.image.title || sec.heading)
            .replace(/^(?:figure(?:\s*\d+)?\s*[:.\-–—]\s*)+/i, '')
            .trim();
          children.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new TextRun({
                  text: `Figure ${figNum}: ${cleanImgCaption}`,
                  bold: true,
                  size: 20,
                  color: accentHex,
                }),
              ],
              spacing: { after: 60 },
            })
          );
        }
      } catch {
        // Gracefully skip invalid image buffers in DOCX export
      }
    }

    if (sec.diagram?.svg) {
      const png = await rasterizeSvgToPngWithChrome(sec.diagram.svg);
      if (png?.buffer) {
        figNum += 1;
        const maxW = 540;
        const scale = Math.min(1, maxW / Math.max(1, png.width));
        const imgW = Math.round(png.width * scale);
        const imgH = Math.round(png.height * scale);
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new ImageRun({
                data: png.buffer,
                transformation: { width: imgW, height: imgH },
                type: 'png',
              }),
            ],
            spacing: { before: 140, after: 80 },
          })
        );
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({
                text: `Figure ${figNum}: ${String(sec.diagram.caption || sec.diagram.title || sec.heading).replace(/^(?:figure(?:\s*\d+)?\s*[:.\-–—]\s*)+/i, '').trim()}`,
                bold: true,
                size: 20,
                color: accentHex,
              }),
            ],
            spacing: { after: 60 },
          })
        );
        if (sec.diagram.explanation) {
          children.push(
            new Paragraph({
              children: [new TextRun({ text: String(sec.diagram.explanation), italics: true, size: 19, color: '4B5563' })],
              spacing: { after: 140 },
            })
          );
        }
      }
    }

    for (const bullet of sec.bullets || []) {
      children.push(
        new Paragraph({
          text: String(bullet),
          bullet: { level: 0 },
          spacing: { after: 60 },
        })
      );
    }

    if (sec.codeBlock?.code) {
      children.push(
        new Paragraph({
          shading: { fill: 'F1F5F9', type: ShadingType.CLEAR },
          children: [
            new TextRun({
              text: String(sec.codeBlock.code),
              font: 'Courier New',
              size: 18,
              color: '0F172A',
            }),
          ],
          spacing: { before: 100, after: 120 },
        })
      );
    }

    if (sec.callout?.text) {
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: {
            top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
            bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
            right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
            left: { style: BorderStyle.SINGLE, size: 18, color: accentHex },
          },
          rows: [
            new TableRow({
              children: [
                new TableCell({
                  shading: { fill: 'F8FAFC', type: ShadingType.CLEAR },
                  children: [
                    new Paragraph({
                      children: [
                        new TextRun({
                          text: `${sec.callout.title || 'Key Note'}: `,
                          bold: true,
                          color: accentHex,
                          size: 20,
                        }),
                        new TextRun({ text: String(sec.callout.text), size: 20 }),
                      ],
                    }),
                  ],
                }),
              ],
            }),
          ],
        })
      );
    }

    if (sec.table?.headers?.length) {
      children.push(...buildDocxTable(sec.table));
    }
  }

  for (const tbl of docData.tables || []) {
    children.push(...buildDocxTable(tbl));
  }

  const doc = new Document({
    sections: [
      {
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [new TextRun({ text: String(docData.title || 'Gnanesh AI Document'), size: 16, color: '6B7280' })],
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({ text: 'Gnanesh AI Document Studio  •  Page ', size: 16, color: '6B7280' }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 16, color: '111827' }),
                  new TextRun({ text: ' of ', size: 16, color: '6B7280' }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 16, color: '111827' }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}

async function renderXlsx(docData, template) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Gnanesh AI';
  workbook.created = new Date();
  const palette = TEMPLATE_COLORS[template] || TEMPLATE_COLORS.professional;

  const sheets = docData.sheets?.length
    ? docData.sheets
    : [{ name: 'Sheet1', headers: ['Item', 'Value'], rows: [['Sample', 0]] }];

  sheets.forEach((sheetSpec, idx) => {
    const safeSheetName =
      String(sheetSpec.name || `Sheet${idx + 1}`)
        .replace(/[[\]:*?/\\]/g, '')
        .slice(0, 31) || `Sheet${idx + 1}`;
    const ws = workbook.addWorksheet(safeSheetName);

    const headers = sheetSpec.headers || [];
    if (headers.length > 0) {
      const headerRow = ws.addRow(headers);
      headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      headerRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: `FF${palette.hex}` },
      };
      headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
    }

    const SAFE_EXCEL_FORMULA_RE = /^=(SUM|AVERAGE|COUNT|MIN|MAX)\([A-Z0-9:,$]+\)$/i;
    const neutralizeExcelText = (val) =>
      typeof val === 'string' && /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;

    for (const row of sheetSpec.rows || []) {
      const formattedRow = row.map((cell) => {
        if (typeof cell === 'string' && cell.startsWith('=')) {
          // Allow only simple trusted spreadsheet aggregation formulas; neutralize arbitrary strings
          if (SAFE_EXCEL_FORMULA_RE.test(cell.trim())) {
            return { formula: cell.trim().slice(1) };
          }
          return `'${cell}`;
        }
        return neutralizeExcelText(cell);
      });
      const added = ws.addRow(formattedRow);
      if (sheetSpec.numberFormats) {
        for (const [colIdxStr, numFmt] of Object.entries(sheetSpec.numberFormats)) {
          const colNum = Number(colIdxStr) + 1;
          if (colNum >= 1) {
            added.getCell(colNum).numFmt = numFmt;
          }
        }
      }
    }

    for (const sumRow of sheetSpec.summaryRows || []) {
      const rowValues = new Array(Math.max(headers.length, 1)).fill('');
      rowValues[0] = neutralizeExcelText(sumRow.label || 'Total');
      if (sumRow.formulas) {
        for (const [colIdxStr, formulaStr] of Object.entries(sumRow.formulas)) {
          const idxNum = Number(colIdxStr);
          if (idxNum >= 0 && typeof formulaStr === 'string') {
            const trimmed = formulaStr.trim();
            const withEq = trimmed.startsWith('=') ? trimmed : `=${trimmed}`;
            if (SAFE_EXCEL_FORMULA_RE.test(withEq)) {
              rowValues[idxNum] = { formula: withEq.slice(1) };
            } else {
              rowValues[idxNum] = neutralizeExcelText(withEq);
            }
          }
        }
      }
      const added = ws.addRow(rowValues);
      added.font = { bold: true };
      added.border = { top: { style: 'thin', color: { argb: 'FF9CA3AF' } } };
    }

    ws.columns.forEach((col) => {
      let maxLen = 12;
      col.eachCell({ includeEmpty: true }, (cell) => {
        const val = cell.value?.formula ? `=${cell.value.formula}` : String(cell.value ?? '');
        maxLen = Math.max(maxLen, Math.min(42, val.length + 3));
      });
      col.width = maxLen;
    });
  });

  const arrayBuf = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuf);
}

function renderTextOrMarkdown(docData, isMarkdown) {
  const lines = [];
  lines.push(isMarkdown ? `# ${docData.title || 'Document'}` : (docData.title || 'Document').toUpperCase());
  if (docData.subtitle) lines.push(isMarkdown ? `*${docData.subtitle}*` : docData.subtitle);
  lines.push('');

  for (const sec of docData.sections || []) {
    if (sec.heading) {
      lines.push(isMarkdown ? `## ${sec.heading}` : `--- ${sec.heading} ---`);
    }
    for (const p of sec.paragraphs || []) {
      lines.push(p, '');
    }
    for (const b of sec.bullets || []) {
      lines.push(isMarkdown ? `- ${b}` : `  * ${b}`);
    }
    lines.push('');
  }

  for (const tbl of docData.tables || []) {
    if (!tbl.headers?.length) continue;
    if (tbl.title) lines.push(isMarkdown ? `### ${tbl.title}` : tbl.title);
    if (isMarkdown) {
      lines.push(`| ${tbl.headers.join(' | ')} |`);
      lines.push(`| ${tbl.headers.map(() => '---').join(' | ')} |`);
      for (const r of tbl.rows || []) {
        lines.push(`| ${tbl.headers.map((_, i) => r[i] ?? '').join(' | ')} |`);
      }
    } else {
      lines.push(tbl.headers.join('\t'));
      for (const r of tbl.rows || []) {
        lines.push(tbl.headers.map((_, i) => r[i] ?? '').join('\t'));
      }
    }
    lines.push('');
  }

  return Buffer.from(lines.join('\n'), 'utf8');
}

function renderCsv(docData) {
  const sheet = docData.sheets?.[0] || { headers: ['Item', 'Value'], rows: [] };
  const escapeCsv = (val) => {
    let s = String(val ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [];
  if (sheet.headers?.length) lines.push(sheet.headers.map(escapeCsv).join(','));
  for (const r of sheet.rows || []) {
    lines.push(r.map(escapeCsv).join(','));
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

/**
 * Render structured document JSON into the requested file format and save to disk.
 */
export async function renderAndSaveDocument({
  contentJson,
  format = 'pdf',
  template = 'professional',
}) {
  const fmt = SUPPORTED_OUTPUT_FORMATS.has(format) ? format : 'pdf';
  const tpl = SUPPORTED_TEMPLATES.has(template) ? template : 'professional';

  let buffer;
  if (fmt === 'pdf') buffer = await renderPdf(contentJson, tpl);
  else if (fmt === 'docx') buffer = await renderDocx(contentJson, tpl);
  else if (fmt === 'xlsx') buffer = await renderXlsx(contentJson, tpl);
  else if (fmt === 'csv') buffer = renderCsv(contentJson);
  else if (fmt === 'md') buffer = renderTextOrMarkdown(contentJson, true);
  else buffer = renderTextOrMarkdown(contentJson, false);

  const safeFile = `doc-${crypto.randomUUID()}.${fmt}`;
  const mimeMap = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
  };
  await storeCategoryFile({
    category: 'generated-docs',
    filename: safeFile,
    buffer,
    contentType: mimeMap[fmt] || 'application/octet-stream',
    maxBytes: 20 * 1024 * 1024,
    localDir: GENERATED_DOCS_DIR,
  });

  return {
    filename: safeFile,
    sizeBytes: buffer.length,
    format: fmt,
    template: tpl,
    buffer,
  };
}
