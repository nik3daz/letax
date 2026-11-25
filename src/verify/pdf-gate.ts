import { PDFDocument } from 'pdf-lib';
import type { BurnedBoxRecord } from '../anonymize/redacted-pdf';
import type { Detection } from '../core/types';
import { escapeRegExp } from '../core/util';
import { generateVariants } from '../detect/propagate';
import { ingestPdfBytes } from '../ingest/pdf';
import type { RawRgbaBuffer } from '../ocr/preprocess';
import { verifyAnonymizedText } from './text-gate';

export interface PdfVerificationReport {
  passed: boolean;
  structuralErrors: string[];
  extractedTextLeaks: string[];
  byteScanLeaks: string[];
  pixelBurnFailures: string[];
}

/**
 * 4-Stage Outbound Redacted PDF Verification Gate (`M9` / `DESIGN.md` §7):
 * 1. Structural check: zero AcroForm fields, blank Info dictionary metadata (`Author`, `Title`, `Creator`, `Subject`).
 * 2. Text re-extraction check: re-ingests output PDF with PDF.js and runs `verifyAnonymizedText`.
 * 3. Raw byte scan: scans decoded ASCII/Latin-1 bytes of the PDF stream for any accepted PII string/variant.
 * 4. Pixel burn check: verifies every burned rectangle in `pageBitmaps` has strictly uniform burned fill pixels.
 */
export async function verifyRedactedPdf(params: {
  redactedPdfBytes: Uint8Array;
  acceptedDetections: Detection[];
  burnedBoxes?: BurnedBoxRecord[];
  pageBitmaps?: RawRgbaBuffer[];
  dpi?: number;
  extraForbiddenStrings?: string[];
}): Promise<PdfVerificationReport> {
  const {
    redactedPdfBytes,
    acceptedDetections,
    burnedBoxes = [],
    pageBitmaps = [],
    dpi = 150,
    extraForbiddenStrings = [],
  } = params;

  const structuralErrors: string[] = [];
  const extractedTextLeaks: string[] = [];
  const byteScanLeaks: string[] = [];
  const pixelBurnFailures: string[] = [];

  // Stage 1: Structural & metadata check via pdf-lib
  const doc = await PDFDocument.load(redactedPdfBytes);
  if (doc.getTitle() || doc.getAuthor() || doc.getSubject() || doc.getCreator()) {
    structuralErrors.push('Redacted PDF still contains non-empty Title/Author/Subject/Creator metadata.');
  }
  const form = doc.getForm();
  if (form.getFields().length > 0) {
    structuralErrors.push(`Redacted PDF still contains ${form.getFields().length} interactive AcroForm field(s).`);
  }

  // Stage 2: Re-extract text via PDF.js and run text verification gate
  const reingested = await ingestPdfBytes(redactedPdfBytes, { runOcr: false });
  if (reingested.formFields.length > 0) {
    structuralErrors.push('PDF.js detected residual Widget annotations in redacted PDF.');
  }
  const fullExtractedText = reingested.units.map((u) => u.text).join('\n');
  if (fullExtractedText.trim()) {
    const textGate = verifyAnonymizedText(fullExtractedText, acceptedDetections, extraForbiddenStrings);
    if (!textGate.passed) {
      extractedTextLeaks.push(
        ...textGate.leakedValues,
        ...textGate.residualDetections.map((r) => `${r.type}:${r.text}`),
      );
    }
  }

  // Stage 3: Raw byte scan across uncompressed PDF structure
  const needles = new Set<string>();
  for (const d of acceptedDetections) {
    if (d.status === 'rejected') continue;
    const t = d.text.trim();
    if (t.length >= 4 && !t.startsWith('[')) {
      needles.add(t);
      for (const v of generateVariants(t, d.type)) {
        if (v.length >= 4 && !/^[X*•]/.test(v)) needles.add(v);
      }
    }
  }
  for (const ex of extraForbiddenStrings) {
    if (ex && ex.trim().length >= 4) needles.add(ex.trim());
  }

  const latin1 = new TextDecoder('latin1').decode(redactedPdfBytes);
  for (const needle of needles) {
    const re = new RegExp(escapeRegExp(needle), 'i');
    if (re.test(latin1)) {
      byteScanLeaks.push(needle);
    }
  }

  // Stage 4: Pixel-level burn check on rasterized bitmaps
  const scale = dpi / 72;
  for (const box of burnedBoxes) {
    const bmp = pageBitmaps[box.pageIndex];
    if (!bmp) continue;
    const x0 = Math.max(0, Math.floor(box.rectPt.x * scale) + 1);
    const y0 = Math.max(0, Math.floor(box.rectPt.y * scale) + 1);
    const x1 = Math.min(bmp.width, Math.ceil((box.rectPt.x + box.rectPt.w) * scale) - 1);
    const y1 = Math.min(bmp.height, Math.ceil((box.rectPt.y + box.rectPt.h) * scale) - 1);

    for (let y = y0; y < y1; y++) {
      const rowOff = y * bmp.width * 4;
      for (let x = x0; x < x1; x++) {
        const idx = rowOff + x * 4;
        const r = bmp.data[idx];
        const g = bmp.data[idx + 1];
        const b = bmp.data[idx + 2];
        const a = bmp.data[idx + 3];
        if (r !== 15 || g !== 23 || b !== 42 || a !== 255) {
          pixelBurnFailures.push(
            `Page ${box.pageIndex + 1} box ${box.tag} has unburned pixel rgb(${r},${g},${b},${a}) at (${x},${y}).`,
          );
          y = y1;
          break;
        }
      }
    }
  }

  return {
    passed:
      structuralErrors.length === 0 &&
      extractedTextLeaks.length === 0 &&
      byteScanLeaks.length === 0 &&
      pixelBurnFailures.length === 0,
    structuralErrors,
    extractedTextLeaks,
    byteScanLeaks,
    pixelBurnFailures,
  };
}
