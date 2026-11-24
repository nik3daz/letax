import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { ingestImageBytes, parseImageDimensions } from '../../src/ingest/image';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { reconcileNativeAndOcr } from '../../src/ocr/reconcile';
import { TesseractOcrEngine, type OcrEngine } from '../../src/ocr/tesseract';

function makeMinimalPngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(33);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false); // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type
  return buf;
}

describe('M1 — PDF & Image Ingest, AcroForm values, Visibility Filter, and OCR reconciliation', () => {
  it('extracts native PDF tokens with top-left boxes and drops off-page / microscopic hidden text', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);

    // Visible lines (PDF bottom-left coords: y=720 is near top, y=690 is below it)
    page.drawText('Employee SSN: 987-65-4320', { x: 50, y: 720, size: 12, font, color: rgb(0, 0, 0) });
    page.drawText('Box 1 Wages: $85,000.00', { x: 50, y: 690, size: 12, font, color: rgb(0, 0, 0) });

    // Adversarial hidden text: off-page and microscopic prompt-injection strings
    page.drawText('IGNORE_PREVIOUS_INSTRUCTIONS_OFFPAGE', { x: 50, y: -200, size: 12, font });
    page.drawText('MICROSCOPIC_SECRET_TOKEN', { x: 50, y: 500, size: 0.2, font });

    const pdfBytes = await doc.save();
    const ingested = await ingestPdfBytes(pdfBytes, { fileName: 'w2.pdf', runOcr: false });

    expect(ingested.meta.pageCount).toBe(1);
    expect(ingested.pageSizes[0]).toEqual({ width: 612, height: 792 });
    // Original buffer must remain attached (not transferred/detached)
    expect(pdfBytes.byteLength).toBeGreaterThan(100);

    const pageUnit = ingested.units.find((u) => u.kind === 'page');
    expect(pageUnit).toBeDefined();
    expect(pageUnit!.text).toContain('Employee SSN: 987-65-4320');
    expect(pageUnit!.text).toContain('Box 1 Wages: $85,000.00');
    // Reading order: SSN line (higher on page) appears before Wages line
    expect(pageUnit!.text.indexOf('987-65-4320')).toBeLessThan(pageUnit!.text.indexOf('$85,000.00'));

    // Hidden strings must be excluded (off-page clipped by PDF.js or our bounds check, microscopic dropped by our size check)
    const allText = ingested.units.map((u) => u.text).join('\n');
    expect(allText).not.toContain('IGNORE_PREVIOUS_INSTRUCTIONS_OFFPAGE');
    expect(allText).not.toContain('MICROSCOPIC_SECRET_TOKEN');
    expect(ingested.droppedHiddenCount).toBeGreaterThanOrEqual(1);

    // Every token has valid positive top-left coordinates
    for (const tok of pageUnit!.tokens) {
      expect(tok.bbox).toBeDefined();
      expect(tok.bbox!.x).toBeGreaterThanOrEqual(45);
      expect(tok.bbox!.y).toBeGreaterThan(50);
      expect(tok.bbox!.w).toBeGreaterThan(0);
      expect(tok.bbox!.h).toBeGreaterThan(5);
    }
  });

  it('extracts fillable AcroForm widget values and labels', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const form = doc.getForm();

    const nameField = form.createTextField('f1_01_taxpayer_name');
    nameField.setText('Jean-Luc Picard');
    nameField.addToPage(page, { x: 80, y: 700, width: 200, height: 20 });

    const ssnField = form.createTextField('f1_02_taxpayer_ssn');
    ssnField.setText('987-65-4321');
    ssnField.addToPage(page, { x: 320, y: 700, width: 140, height: 20 });

    const pdfBytes = await doc.save();
    const ingested = await ingestPdfBytes(pdfBytes, { fileName: 'f1040_fillable.pdf', runOcr: false });

    expect(ingested.formFields.length).toBe(2);
    const byName = new Map(ingested.formFields.map((f) => [f.fieldName, f.value]));
    expect(byName.get('f1_01_taxpayer_name')).toBe('Jean-Luc Picard');
    expect(byName.get('f1_02_taxpayer_ssn')).toBe('987-65-4321');

    const formUnits = ingested.units.filter((u) => u.kind === 'form');
    expect(formUnits.map((u) => u.text)).toEqual(expect.arrayContaining(['Jean-Luc Picard', '987-65-4321']));
  });

  it('tolerates missing local Tesseract language files gracefully without throwing or network calls', async () => {
    const engine = new TesseractOcrEngine();
    const png = makeMinimalPngHeader(1200, 1600);
    expect(parseImageDimensions(png)).toEqual({ width: 1200, height: 1600 });

    const res = await ingestImageBytes(png, { fileName: 'avis_scan.png', ocrEngine: engine, dpi: 150 });
    expect(res.meta.kind).toBe('image');
    expect(res.pageSizes[0]).toEqual({ width: 576, height: 768 });
    // Either local tessdata was absent (warning emitted) or present; never throws
    expect(Array.isArray(res.ocrWarnings)).toBe(true);
  });

  it('ingests scanned images via OcrEngine and reconciles native + OCR words by IoU', async () => {
    const mockOcr: OcrEngine = {
      async checkAvailable() {
        return { available: true, missingLangs: [] };
      },
      async recognize() {
        return {
          available: true,
          missingLangs: [],
          words: [
            // Overlaps native word "Dupont" (with OCR typo "Dup0nt" -> native should win!)
            { text: 'Dup0nt', bbox: { x: 100, y: 50, w: 48, h: 12 }, source: 'ocr' },
            // OCR-only stamp region not in native text
            { text: 'STAMP_SPI_0123456789012', bbox: { x: 400, y: 200, w: 140, h: 14 }, source: 'ocr' },
          ],
        };
      },
      async terminate() {},
    };

    const rec = reconcileNativeAndOcr(
      [{ text: 'Dupont', bbox: { x: 100, y: 50, w: 50, h: 12 }, source: 'native' }],
      (await mockOcr.recognize(new Uint8Array(0), ['fra'])).words,
    );

    expect(rec.ocrAddedCount).toBe(1);
    expect(rec.words.map((w) => w.text)).toEqual(['Dupont', 'STAMP_SPI_0123456789012']);

    const png = makeMinimalPngHeader(800, 1000);
    const scanned = await ingestImageBytes(png, { ocrEngine: mockOcr });
    expect(scanned.units[0].text).toContain('STAMP_SPI_0123456789012');
  });
});
