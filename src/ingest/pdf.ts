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

function charWidthWeight(ch: string): number {
  if (ch === ' ' || ch === '\t') return 0.28;
  if (/[iIl1.,:;'"!|]/.test(ch)) return 0.32;
  if (/[tfjrk()[\]/-]/.test(ch)) return 0.44;
  if (/[MW@#%&]/.test(ch)) return 0.90;
  if (/[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ]/.test(ch)) return 0.72;
  return 0.59;
}

function measureProportionalOffsets(text: string): number[] {
  const cum = new Array<number>(text.length + 1);
  cum[0] = 0;
  for (let i = 0; i < text.length; i++) {
    cum[i + 1] = cum[i] + charWidthWeight(text[i]);
  }
  return cum;
}

function splitItemIntoWords(text: string, itemRect: Rect, source: 'native' | 'form'): RawWord[] {
  if (text.length === 0) return [];
  const cum = measureProportionalOffsets(text);
  const totalW = cum[text.length] || 1;
  const words: RawWord[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const word = m[0];
    const startFrac = cum[m.index] / totalW;
    const endFrac = cum[m.index + word.length] / totalW;
    words.push({
      text: word,
      bbox: {
        x: itemRect.x + itemRect.w * startFrac,
        y: itemRect.y,
        w: Math.max(1, itemRect.w * (endFrac - startFrac)),
        h: itemRect.h,
      },
      source,
    });
  }
  return words;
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

        nativeWords.push(...splitItemIntoWords(str, rect, 'native'));
      }

      // Extract AcroForm Widget annotations on this page
      const annotations = await page.getAnnotations({ intent: 'display' });
      const pageFormUnits: TextUnit[] = [];

      for (const annot of annotations) {
        if (annot.subtype !== 'Widget') continue;
        if (annot.hidden || annot.noView) {
          droppedHiddenCount++;
          continue;
        }

        const fieldName: string = String(annot.fieldName ?? '').trim();
        const label: string = String(annot.alternativeText || annot.fieldName || '').trim();
        let rawVal = annot.fieldValue;
        if ((rawVal === undefined || rawVal === null || rawVal === '') && fieldName && fieldObjValues.has(fieldName)) {
          rawVal = fieldObjValues.get(fieldName);
        }
        if (annot.checkBox || annot.radioButton) {
          if (!rawVal || rawVal === 'Off') continue;
          rawVal = typeof annot.exportValue === 'string' && annot.exportValue ? annot.exportValue : 'Checked';
        }
        const value = Array.isArray(rawVal) ? rawVal.join(', ').trim() : String(rawVal ?? '').trim();
        if (!value) continue;

        const vpRect = annot.rect
          ? normalizeViewportRect(viewport.convertToViewportRectangle(annot.rect))
          : { x: 0, y: 0, w: 60, h: 12 };

        if (!isInsidePage(vpRect, viewport.width, viewport.height)) {
          droppedHiddenCount++;
          continue;
        }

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
          nativeWords.push(...splitItemIntoWords(value, vpRect, 'form'));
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
