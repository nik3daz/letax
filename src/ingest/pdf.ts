import './pdf-polyfill';
import * as pdfjsLib from 'pdfjs-dist';
import type { DocumentInitParameters, TextItem } from 'pdfjs-dist/types/src/display/api';
import type { Rect, TextUnit } from '../core/types';
import { buildUnitFromString, buildUnitFromWords, type RawWord } from '../core/units';
import { sha256Hex, uid } from '../core/util';
import { detectBarcodesInRgba, type DetectedBarcodeRegion } from '../ocr/barcode';
import { reconcileNativeAndOcr } from '../ocr/reconcile';
import { defaultOcrEngine, type OcrEngine, type OcrLang } from '../ocr/tesseract';
import {
  PdfPasswordRequiredError,
  type ExtractedFormField,
  type IngestedDocument,
  type PageSize,
} from './types';

let workerConfigured = false;

function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) return;
  if (typeof window !== 'undefined' && window.location) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      './vendor/pdfjs/pdf.worker.min.mjs',
      window.location.href,
    ).toString();
    workerConfigured = true;
  }
}

function buildLoadingParams(pdfBytes: Uint8Array, password?: string): DocumentInitParameters {
  ensurePdfWorkerConfigured();
  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);

  const isBrowser = typeof window !== 'undefined' && Boolean(window.location);
  const params: DocumentInitParameters = {
    data: copy,
    password,
    isEvalSupported: false,
    verbosity: 0,
  };

  if (isBrowser) {
    params.cMapUrl = new URL('./vendor/pdfjs/cmaps/', window.location.href).toString();
    params.cMapPacked = true;
    params.standardFontDataUrl = new URL('./vendor/pdfjs/standard_fonts/', window.location.href).toString();
  } else {
    params.disableFontFace = true;
    params.useSystemFonts = false;
  }

  return params;
}

export interface IngestPdfOptions {
  docId?: string;
  fileName?: string;
  label?: string;
  password?: string;
  runOcr?: boolean;
  ocrEngine?: OcrEngine;
  ocrLangs?: OcrLang[];
  ocrDpi?: number;
}

function normalizeViewportRect(raw: number[]): Rect {
  const x1 = Math.min(raw[0], raw[2]);
  const y1 = Math.min(raw[1], raw[3]);
  const x2 = Math.max(raw[0], raw[2]);
  const y2 = Math.max(raw[1], raw[3]);
  return { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
}

function isInsidePage(rect: Rect, pageWidth: number, pageHeight: number): boolean {
  const tol = 2;
  if (rect.x + rect.w < -tol || rect.y + rect.h < -tol) return false;
  if (rect.x > pageWidth + tol || rect.y > pageHeight + tol) return false;
  return true;
}

let cachedMeasureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

function getTextMeasureCtx(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      cachedMeasureCtx = new OffscreenCanvas(16, 16).getContext('2d');
    } else if (typeof document !== 'undefined') {
      cachedMeasureCtx = document.createElement('canvas').getContext('2d');
    } else {
      cachedMeasureCtx = null;
    }
  } catch {
    cachedMeasureCtx = null;
  }
  return cachedMeasureCtx;
}

function resolveCanvasFont(fontFamily?: string): string {
  const fam = (fontFamily ?? '').toLowerCase();
  if (fam.includes('mono') || fam.includes('courier')) return '16px Courier New, monospace';
  if (fam.includes('serif') && !fam.includes('sans')) return '16px Times New Roman, Georgia, serif';
  return '16px Helvetica, Arial, sans-serif';
}

function charWidthWeight(ch: string): number {
  if (ch === ' ' || ch === '\t') return 0.28;
  if (/[iIl1.,:;'"!|]/.test(ch)) return 0.30;
  if (/[tfjrk()[\]/-]/.test(ch)) return 0.42;
  if (/[MW@#%&]/.test(ch)) return 0.88;
  if (/[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ]/.test(ch)) return 0.68;
  if (/[0-9]/.test(ch)) return 0.56;
  return 0.55;
}

interface FontWidthCalibration {
  digitFactor: number;
  alphaFactor: number;
}

function measureRawSpanWidth(
  text: string,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null,
  fontStr: string,
): number {
  if (!text) return 0;
  if (ctx) {
    ctx.font = fontStr;
    const w = ctx.measureText(text).width;
    if (w > 0) return w / 16; // normalize to em units (16px canvas font)
  }
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum += charWidthWeight(text[i]);
  return sum;
}

/**
 * Calibrate per-font digit vs. alphabetic em-widths from pure-digit and pure-letter text items
 * on the same PDF page (using only public `page.getTextContent()` data). Fixes horizontal drift on
 * condensed sans-serif PDFs with wide tabular numerals (e.g. French RIB "IBAN : FR76 30003...").
 */
function calibratePageFonts(
  items: unknown[],
  styles: Record<string, { fontFamily?: string }> | undefined,
  viewportScale: number,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null,
): Map<string, FontWidthCalibration> {
  const acc = new Map<string, { digObs: number; digBase: number; alpObs: number; alpBase: number }>();

  for (const rawItem of items) {
    if (!isTextItem(rawItem)) continue;
    const s = rawItem.str?.trim();
    if (!s || s.length < 2 || !rawItem.fontName) continue;
    const fontH = Math.abs(rawItem.height) || Math.hypot(rawItem.transform[2], rawItem.transform[3]) || 0;
    const w = Math.abs(rawItem.width * viewportScale);
    if (fontH < 2 || w <= 0.5) continue;

    const isPureDigits = /^\d{2,}$/.test(s);
    const isPureAlpha = /^[A-Za-zÀ-ÿ ]{4,}$/.test(s) && /[A-Za-zÀ-ÿ]{3}/.test(s);
    if (!isPureDigits && !isPureAlpha) continue;

    const fontStr = resolveCanvasFont(styles?.[rawItem.fontName]?.fontFamily);
    const baseEm = measureRawSpanWidth(s, ctx, fontStr);
    const obsEm = w / fontH;
    if (baseEm <= 0 || obsEm <= 0) continue;

    let entry = acc.get(rawItem.fontName);
    if (!entry) {
      entry = { digObs: 0, digBase: 0, alpObs: 0, alpBase: 0 };
      acc.set(rawItem.fontName, entry);
    }
    if (isPureDigits) {
      entry.digObs += obsEm;
      entry.digBase += baseEm;
    } else {
      entry.alpObs += obsEm;
      entry.alpBase += baseEm;
    }
  }

  const out = new Map<string, FontWidthCalibration>();
  for (const [fontName, e] of acc.entries()) {
    if (e.digBase > 0 && e.alpBase > 0) {
      const digitFactor = Math.max(0.5, Math.min(1.8, e.digObs / e.digBase));
      const alphaFactor = Math.max(0.5, Math.min(1.8, e.alpObs / e.alpBase));
      out.set(fontName, { digitFactor, alphaFactor });
    }
  }
  return out;
}

function measureCalibratedWidth(
  text: string,
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null,
  fontStr: string,
  cal?: FontWidthCalibration,
): number {
  if (!text) return 0;
  if (!cal || Math.abs(cal.digitFactor - cal.alphaFactor) < 0.03) {
    return measureRawSpanWidth(text, ctx, fontStr);
  }
  // Split into alternating digit runs and non-digit runs so condensed letters vs. wide tabular digits scale accurately
  let total = 0;
  const runRe = /\d+|[^\d]+/g;
  let m: RegExpExecArray | null;
  while ((m = runRe.exec(text)) !== null) {
    const seg = m[0];
    const isDig = seg.charCodeAt(0) >= 48 && seg.charCodeAt(0) <= 57;
    total += measureRawSpanWidth(seg, ctx, fontStr) * (isDig ? cal.digitFactor : cal.alphaFactor);
  }
  return total;
}

function splitItemIntoWords(
  text: string,
  itemRect: Rect,
  source: 'native' | 'form',
  fontFamily?: string,
  cal?: FontWidthCalibration,
): RawWord[] {
  if (text.length === 0) return [];

  const ctx = getTextMeasureCtx();
  const fontStr = resolveCanvasFont(fontFamily);
  const totalW = measureCalibratedWidth(text, ctx, fontStr, cal) || 1;

  const words: RawWord[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const word = m[0];
    const startFrac = m.index === 0 ? 0 : measureCalibratedWidth(text.slice(0, m.index), ctx, fontStr, cal) / totalW;
    const endFrac = measureCalibratedWidth(text.slice(0, m.index + word.length), ctx, fontStr, cal) / totalW;
    words.push({
      text: word,
      bbox: {
        x: itemRect.x + itemRect.w * startFrac,
        y: itemRect.y,
        w: Math.max(1, itemRect.w * Math.max(0.01, endFrac - startFrac)),
        h: itemRect.h,
      },
      source,
    });
  }
  return words;
}

interface NativeVisualSegment {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Group native page words into horizontal visual text segments for spatial label-to-widget lookup. */
function buildNativeVisualSegments(words: RawWord[]): NativeVisualSegment[] {
  const nativeOnly = words.filter((w) => w.source === 'native');
  if (nativeOnly.length === 0) return [];
  const sorted = [...nativeOnly].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  const lines: RawWord[][] = [];
  for (const w of sorted) {
    const lastLine = lines[lines.length - 1];
    if (lastLine) {
      const ref = lastLine[0].bbox;
      const yTol = Math.max(3, Math.min(ref.h, w.bbox.h) * 0.45);
      if (Math.abs(w.bbox.y - ref.y) <= yTol) {
        lastLine.push(w);
        continue;
      }
    }
    lines.push([w]);
  }

  const segs: NativeVisualSegment[] = [];
  for (const ln of lines) {
    ln.sort((a, b) => a.bbox.x - b.bbox.x);
    let cur: RawWord[] = [];
    const flush = () => {
      if (cur.length === 0) return;
      const x0 = cur[0].bbox.x;
      const y0 = Math.min(...cur.map((c) => c.bbox.y));
      const x1 = Math.max(...cur.map((c) => c.bbox.x + c.bbox.w));
      const y1 = Math.max(...cur.map((c) => c.bbox.y + c.bbox.h));
      segs.push({ text: cur.map((c) => c.text).join(' '), x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      cur = [];
    };
    for (const w of ln) {
      if (cur.length > 0) {
        const prev = cur[cur.length - 1].bbox;
        const gap = w.bbox.x - (prev.x + prev.w);
        if (gap > Math.max(11, Math.max(prev.h, w.bbox.h) * 1.45)) {
          flush();
        }
      }
      cur.push(w);
    }
    flush();
  }
  return segs;
}

/**
 * Recover the printed PDF field label directly above or to the left of an AcroForm widget
 * when official IRS/government XFA forms emit cryptic names (`topmostSubform[0].Page1[0].f1_14[0]`)
 * and empty `alternativeText`.
 */
function inferSpatialLabelForWidget(
  vpRect: Rect,
  nativeSegs: NativeVisualSegment[],
  fieldName: string,
): string {
  if (nativeSegs.length === 0) return '';
  const isTableField = /table_|row\d/i.test(fieldName);
  const isDependentField = /dependent/i.test(fieldName);

  // 1. Check printed label directly ABOVE the box (e.g. "Your first name and middle initial", "Last name", "Apt. no.", "City...")
  const maxAboveDy = isTableField ? 56 : 18;
  let bestAbove: { seg: NativeVisualSegment; dist: number; text: string } | null = null;
  for (const seg of nativeSegs) {
    const dy = vpRect.y - (seg.y + seg.h);
    if (dy < -3 || dy > maxAboveDy) continue;
    const segRight = seg.x + seg.w;
    const rectRight = vpRect.x + vpRect.w;
    const overlap = Math.min(segRight, rectRight) - Math.max(seg.x, vpRect.x);
    const alignedLeft = seg.x >= vpRect.x - 16 && seg.x <= vpRect.x + Math.min(48, Math.max(24, vpRect.w * 0.65));
    if (!alignedLeft && overlap < Math.min(seg.w, vpRect.w) * 0.45) continue;
    // Skip column-title headers ("Dependent 1") when a row label sits to the left
    if (/^dependent\s+\d+$/i.test(seg.text.trim())) continue;
    // Join wrapped 2-line column headers directly above (e.g. "(2) Social security" + "number", "(3) Relationship" + "to you")
    const stackedAbove = nativeSegs
      .filter(
        (other) =>
          other !== seg &&
          seg.y - (other.y + other.h) >= -2 &&
          seg.y - (other.y + other.h) <= 10 &&
          Math.abs(other.x - seg.x) <= 22,
      )
      .sort((a, b) => a.y - b.y);
    const combinedText = [...stackedAbove.map((s) => s.text), seg.text].join(' ');
    const dist = Math.max(0, dy) + Math.abs(seg.x - vpRect.x) * 0.15;
    if (!bestAbove || dist < bestAbove.dist) {
      bestAbove = { seg, dist, text: combinedText };
    }
  }

  // 2. Check printed label to the LEFT on the same row (e.g. "(1) First name", "b Routing number", "Designee's name", "Firm's name")
  const rectMidY = vpRect.y + vpRect.h / 2;
  const leftCandidates: NativeVisualSegment[] = [];
  for (const seg of nativeSegs) {
    const segMidY = seg.y + seg.h / 2;
    if (Math.abs(segMidY - rectMidY) > Math.max(12, vpRect.h * 0.85)) continue;
    const segRight = seg.x + seg.w;
    if (segRight > vpRect.x + 8) continue;
    leftCandidates.push(seg);
  }
  // Pick the rightmost left-label on that row (and join 2-line wrapped left labels at the same X like "Designee's" + "name")
  leftCandidates.sort((a, b) => (b.x + b.w) - (a.x + a.w));
  let leftLabel = '';
  let leftDx = Infinity;
  if (leftCandidates.length > 0) {
    const primary = leftCandidates[0];
    leftDx = vpRect.x - (primary.x + primary.w);
    // Allow wider gap on multi-column row-labeled tables (e.g. 2025/2026 Form 1040 Dependents 1..4)
    if (leftDx <= 95 || isTableField) {
      const stacked = leftCandidates
        .filter((c) => Math.abs(c.x - primary.x) <= 14 && Math.abs(c.y - primary.y) <= 16)
        .sort((a, b) => a.y - b.y);
      leftLabel = stacked.map((c) => c.text).join(' ');
    }
  }

  // Prefer tightly-aligned above label (dy <= 16pt) or column-headed table header (when leftLabel isn't an explicit "(1)/(2)/(3)" row label)
  let chosen = '';
  const hasExplicitRowLabel = Boolean(leftLabel && /^\(\d\)/.test(leftLabel));
  if (bestAbove && (bestAbove.dist <= 16 || (isTableField && !hasExplicitRowLabel)) && !(leftLabel && leftDx <= 24) && !(isDependentField && hasExplicitRowLabel)) {
    chosen = bestAbove.text;
  } else if (leftLabel) {
    chosen = leftLabel;
  } else if (bestAbove) {
    chosen = bestAbove.text;
  }

  if (!chosen) return '';
  return isDependentField && !/dependent/i.test(chosen) ? `Dependent ${chosen}` : chosen;
}

function isTextItem(item: unknown): item is TextItem {
  return Boolean(item && typeof item === 'object' && 'str' in item && 'transform' in item);
}

export async function ingestPdfBytes(
  pdfBytes: Uint8Array,
  options: IngestPdfOptions = {},
): Promise<IngestedDocument> {
  const docId = options.docId ?? uid('doc_');
  const fileName = options.fileName ?? 'document.pdf';
  const sha256 = await sha256Hex(pdfBytes);

  let pdfDoc: pdfjsLib.PDFDocumentProxy;
  try {
    const task = pdfjsLib.getDocument(buildLoadingParams(pdfBytes, options.password));
    pdfDoc = await task.promise;
  } catch (err: unknown) {
    const e = err as { name?: string; code?: number };
    if (e?.name === 'PasswordException') {
      throw new PdfPasswordRequiredError(e.code === 2 ? 'incorrect' : 'required');
    }
    throw err;
  }

  const pageSizes: PageSize[] = [];
  const units: TextUnit[] = [];
  const formFields: ExtractedFormField[] = [];
  const barcodeRegions: Array<DetectedBarcodeRegion & { page: number }> = [];
  const ocrWarnings: string[] = [];
  let droppedHiddenCount = 0;

  try {
    // Optional document-level field objects map for fallback values/labels
    const fieldObjects = await pdfDoc.getFieldObjects().catch(() => null);
    const fieldObjValues = new Map<string, string>();
    if (fieldObjects) {
      for (const [name, list] of Object.entries(fieldObjects)) {
        const first = (list as Array<{ value?: unknown }>)[0];
        if (first && first.value !== undefined && first.value !== null && String(first.value).trim() !== '') {
          fieldObjValues.set(name, String(first.value).trim());
        }
      }
    }

    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const pageIndex = p - 1;
      const page = await pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      pageSizes.push({ width: viewport.width, height: viewport.height });

      const textContent = await page.getTextContent();
      const fontCalibrations = calibratePageFonts(
        textContent.items,
        textContent.styles as Record<string, { fontFamily?: string }> | undefined,
        viewport.scale,
        getTextMeasureCtx(),
      );
      const nativeWords: RawWord[] = [];

      for (const rawItem of textContent.items) {
        if (!isTextItem(rawItem)) continue;
        const str = rawItem.str;
        if (!str || !str.trim()) continue;

        const tx = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
        const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(rawItem.height) || 0;
        const w = Math.abs(rawItem.width * viewport.scale) || Math.max(4, str.length * fontH * 0.5);

        // Visibility filter: drop microscopic/zero-size hidden text
        if (fontH < 1 || w <= 0.2) {
          droppedHiddenCount++;
          continue;
        }

        // PDF baseline is tx[5]; visual glyphs rise ~0.86*fontH above baseline and descend ~0.24*fontH below
        const rect: Rect = {
          x: tx[4],
          y: tx[5] - fontH * 0.86,
          w,
          h: fontH * 1.10,
        };

        // Visibility filter: drop off-page clipped text
        if (!isInsidePage(rect, viewport.width, viewport.height)) {
          droppedHiddenCount++;
          continue;
        }

        const fontFamily = textContent.styles?.[rawItem.fontName]?.fontFamily;
        const fontCal = rawItem.fontName ? fontCalibrations.get(rawItem.fontName) : undefined;
        nativeWords.push(...splitItemIntoWords(str, rect, 'native', fontFamily, fontCal));
      }

      // Extract AcroForm Widget annotations on this page
      const nativeSegments = buildNativeVisualSegments(nativeWords);
      const annotations = await page.getAnnotations({ intent: 'display' });
      const pageFormUnits: TextUnit[] = [];

      for (const annot of annotations) {
        if (annot.subtype !== 'Widget') continue;
        if (annot.hidden || annot.noView || annot.pushButton) {
          droppedHiddenCount++;
          continue;
        }

        const fieldName: string = String(annot.fieldName ?? '').trim();
        const rawAlt: string = String(annot.alternativeText ?? '').trim();
        let rawVal = annot.fieldValue;
        if ((rawVal === undefined || rawVal === null || rawVal === '') && fieldName && fieldObjValues.has(fieldName)) {
          rawVal = fieldObjValues.get(fieldName);
        }
        if (annot.checkBox || annot.radioButton || annot.fieldType === 'Btn') {
          if (!rawVal || rawVal === 'Off' || (Array.isArray(rawVal) && rawVal.every((v) => v === 'Off'))) continue;
          rawVal = typeof annot.exportValue === 'string' && annot.exportValue ? annot.exportValue : 'Checked';
        }
        const value = Array.isArray(rawVal) ? rawVal.join(', ').trim() : String(rawVal ?? '').trim();
        // Skip PDF standard unchecked appearance state ("Off") emitted by interactive hover/button widgets
        if (!value || value === 'Off') continue;

        const vpRect = annot.rect
          ? normalizeViewportRect(viewport.convertToViewportRectangle(annot.rect))
          : { x: 0, y: 0, w: 60, h: 12 };

        if (!isInsidePage(vpRect, viewport.width, viewport.height)) {
          droppedHiddenCount++;
          continue;
        }

        // Official IRS XFA PDFs leave alternativeText blank and use cryptic names like "topmostSubform[0].Page1[0].f1_14[0]".
        // Recover the printed label directly above or to the left of the widget box!
        const isCrypticFieldName = !fieldName || /(?:^|\.)f\d+_\d+|topmostsubform|textfield\d*/i.test(fieldName);
        const spatialLabel = !rawAlt && isCrypticFieldName ? inferSpatialLabelForWidget(vpRect, nativeSegments, fieldName) : '';
        const label: string = rawAlt || spatialLabel || fieldName;

        formFields.push({
          page: pageIndex,
          fieldName,
          label,
          value,
          bbox: vpRect,
        });

        // Avoid duplicating into page words if identical text is already rendered in native stream at this spot
        const alreadyInNative = nativeWords.some(
          (nw) => nw.text === value && Math.abs(nw.bbox.x - vpRect.x) < 12 && Math.abs(nw.bbox.y - vpRect.y) < 12,
        );
        if (!alreadyInNative) {
          // Estimate actual rendered text width inside the form box so short text ("420 Beacon St") inside a wide
          // empty box (w=381pt) doesn't visually bleed across into the next column ("Apt. no.", "Phone no.", "Firm's EIN")
          const estFontH = Math.min(11, Math.max(7, vpRect.h * 0.78));
          const estTextW = measureRawSpanWidth(value, getTextMeasureCtx(), '16px Helvetica, Arial, sans-serif') * estFontH;
          const tightRect: Rect = {
            x: vpRect.x,
            y: vpRect.y,
            w: Math.max(8, Math.min(vpRect.w, estTextW + 4)),
            h: vpRect.h,
          };
          nativeWords.push(...splitItemIntoWords(value, tightRect, 'form'));
        }

        pageFormUnits.push(
          buildUnitFromString(
            `${docId}_p${pageIndex}_f${pageFormUnits.length}`,
            docId,
            value,
            {
              kind: 'form',
              page: pageIndex,
              context: label || fieldName,
              tokens: [{ idx: 0, text: value, bbox: vpRect, source: 'form', line: 0 }],
            },
            'form',
          ),
        );
      }

      // Optional OCR & 2D-Doc/QR barcode pass:
      // Skip expensive full-page Tesseract OCR on crisp digital PDF pages (>= 15 native words) unless a custom
      // ocrEngine was explicitly provided (tests) or the page looks scanned; still run fast barcode scan on page 1.
      let finalWords = nativeWords;
      const shouldTryOcr = options.runOcr ?? true;
      const looksScanned = nativeWords.length < 15;
      const needsOcr = shouldTryOcr && (looksScanned || Boolean(options.ocrEngine));
      const needsBarcodeScan = shouldTryOcr && (p === 1 || looksScanned);

      if (needsOcr || needsBarcodeScan) {
        const engine = options.ocrEngine ?? defaultOcrEngine;
        const langs = options.ocrLangs ?? ['eng', 'fra'];
        const dpi = options.ocrDpi ?? 150;
        const avail = needsOcr ? await engine.checkAvailable(langs) : { available: false, missingLangs: [] as OcrLang[] };
        if (needsOcr && !avail.available && p === 1) {
          ocrWarnings.push(
            `Local OCR language data (${avail.missingLangs.join(', ')}) not installed; extracted native PDF + AcroForm text.`,
          );
        }
        if (typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined') {
          const scale = dpi / 72;
          const ocrVp = page.getViewport({ scale });
          const canvas =
            typeof OffscreenCanvas !== 'undefined'
              ? new OffscreenCanvas(Math.ceil(ocrVp.width), Math.ceil(ocrVp.height))
              : Object.assign(document.createElement('canvas'), {
                  width: Math.ceil(ocrVp.width),
                  height: Math.ceil(ocrVp.height),
                });
          const ctx = canvas.getContext('2d');
          if (ctx) {
            await page.render({ canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport: ocrVp }).promise;
            // Scan page bitmap for QR / French 2D-Doc barcodes locally via zxing-wasm
            if (needsBarcodeScan) {
              try {
                const imgData = (ctx as CanvasRenderingContext2D).getImageData(
                  0,
                  0,
                  canvas.width,
                  canvas.height,
                );
                const bcs = await detectBarcodesInRgba(
                  { data: imgData.data, width: canvas.width, height: canvas.height },
                  dpi,
                );
                for (const bc of bcs) {
                  barcodeRegions.push({ ...bc, page: pageIndex });
                }
              } catch {
                // Ignore canvas readback failure in restricted environments
              }
            }

            if (needsOcr && avail.available) {
              const ocrRes = await engine.recognize(canvas, langs, dpi);
              if (ocrRes.warning && p === 1) ocrWarnings.push(ocrRes.warning);
              if (ocrRes.words.length > 0) {
                finalWords = reconcileNativeAndOcr(nativeWords, ocrRes.words).words;
              }
            }
          }
        }
      }

      const pageUnit = buildUnitFromWords(`${docId}_p${pageIndex}`, docId, pageIndex, finalWords, 'page');
      units.push(pageUnit, ...pageFormUnits);
    }

    return {
      meta: {
        id: docId,
        fileName,
        label: options.label ?? `Document (${fileName.replace(/\.[^.]+$/, '')})`,
        docType: 'PDF',
        kind: 'pdf',
        pageCount: pdfDoc.numPages,
        sha256,
      },
      pageSizes,
      units,
      formFields,
      barcodeRegions,
      droppedHiddenCount,
      ocrWarnings,
    };
  } finally {
    await pdfDoc.destroy();
  }
}

export async function renderPdfPageToCanvas(
  pdfBytes: Uint8Array,
  pageIndex: number,
  canvas: HTMLCanvasElement,
  scale = 1.25,
  password?: string,
): Promise<PageSize> {
  const task = pdfjsLib.getDocument(buildLoadingParams(pdfBytes, password));
  const pdfDoc = await task.promise;
  try {
    const page = await pdfDoc.getPage(pageIndex + 1);
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const viewport = page.getViewport({ scale: scale * dpr });
    const cssVp = page.getViewport({ scale });
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    canvas.style.width = `${cssVp.width}px`;
    canvas.style.height = `${cssVp.height}px`;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      await page.render({ canvasContext: ctx, viewport }).promise;
    }
    const baseVp = page.getViewport({ scale: 1 });
    return { width: baseVp.width, height: baseVp.height };
  } finally {
    await pdfDoc.destroy();
  }
}
