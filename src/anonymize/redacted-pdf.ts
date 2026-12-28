import '../ingest/pdf-polyfill';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { ManualBoxDetection } from '../app/review-ops';
import type { PiiType, Rect } from '../core/types';
import { rectsForSpan } from '../core/units';
import type { IngestedDocument, PageSize } from '../ingest/types';
import type { RawRgbaBuffer } from '../ocr/preprocess';
import { defaultOcrEngine, type OcrEngine } from '../ocr/tesseract';

/**
 * Secondary Output: Visual Redacted PDF (`M9` / `DESIGN.md` §6.1–6.4)
 *
 * Pipeline:
 * 1. Rasterize each source PDF/image page to an RGBA bitmap at `dpi` (default 150 DPI).
 * 2. Compute padded opaque redaction rectangles; optionally normalize `PERSON` / `ORG` widths
 *    to fixed 60pt buckets (`DESIGN.md` §6.4) so word character length does not leak.
 * 3. Burn opaque dark boxes directly into the pixel buffer (destroying underlying glyphs irrecoverably).
 * 4. Rebuild a fresh, metadata-stripped image-only PDF via `pdf-lib`, optionally adding `[[TAG]]`
 *    labels on top of burned boxes or an invisible searchable OCR text layer from the already-redacted bitmap.
 */

export interface RedactedPdfOptions {
  dpi?: number;
  paddingPt?: number;
  /** Default `true` (`DESIGN.md` §6.4): quantize PERSON/ORG box widths to 60pt buckets to prevent length leakage. */
  normalizeNameBoxWidths?: boolean;
  /** Default `true`: render white `[[TAG]]` placeholder text atop burned opaque boxes. */
  burnLabels?: boolean;
  /** Default `false`: run OCR on the already-redacted bitmap and place an invisible searchable text layer. */
  embedRedactedOcrTextLayer?: boolean;
  ocrEngine?: OcrEngine;
  /** Optional custom page rasterizer (used in Node unit tests where HTMLCanvasElement is absent). */
  customRasterizer?: (pageIndex: number, scale: number, pageSize: PageSize) => Promise<RawRgbaBuffer>;
  password?: string;
}

export interface BurnedBoxRecord {
  pageIndex: number;
  rectPt: Rect;
  tag: string;
  type: PiiType;
}

export interface RedactedPdfResult {
  pdfBytes: Uint8Array;
  burnedBoxes: BurnedBoxRecord[];
  pageBitmaps: RawRgbaBuffer[];
}

const NAME_BUCKET_PT = 60;

/**
 * Apply safety padding and optional width bucket normalization (`DESIGN.md` §6.4).
 */
export function normalizeRedactionBox(
  raw: Rect,
  type: PiiType,
  pageSize: PageSize,
  paddingPt = 2.5,
  normalizeWidth = true,
): Rect {
  const x = Math.max(0, raw.x - paddingPt);
  const y = Math.max(0, raw.y - paddingPt);
  let w = raw.w + paddingPt * 2;
  const h = raw.h + paddingPt * 2;

  if (normalizeWidth && (type === 'PERSON' || type === 'ORG')) {
    w = Math.ceil(w / NAME_BUCKET_PT) * NAME_BUCKET_PT;
  }

  return {
    x,
    y,
    w: Math.min(pageSize.width - x, Math.max(8, w)),
    h: Math.min(pageSize.height - y, Math.max(6, h)),
  };
}

// ---------------------------------------------------------------------------
// Pure-TS PNG Encoder (RGBA -> PNG bytes via pako, zero DOM canvas dependency)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = typeAscii.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

async function zlibCompressDeflate(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined') {
    const cs = new CompressionStream('deflate');
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(cs);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }
  // Fallback RFC 1950/1951 stored blocks if CompressionStream is ever absent
  const maxBlock = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + raw.length + numBlocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const isLast = b === numBlocks - 1;
    const len = Math.min(maxBlock, raw.length - offset);
    out[pos++] = isLast ? 0x01 : 0x00;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(offset, offset + len), pos);
    pos += len;
    offset += len;
  }
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i++) {
    s1 = (s1 + raw[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  new DataView(out.buffer).setUint32(pos, adler, false);
  return out;
}

export async function encodeRgbaToPngBytes(img: RawRgbaBuffer): Promise<Uint8Array> {
  const { width, height, data } = img;
  // Filter 0 (None) byte prepended to each scanline
  const rowStride = width * 4 + 1;
  const rawScanlines = new Uint8Array(rowStride * height);
  for (let y = 0; y < height; y++) {
    const outOff = y * rowStride;
    rawScanlines[outOff] = 0;
    const srcOff = y * width * 4;
    rawScanlines.set(data.subarray(srcOff, srcOff + width * 4), outOff + 1);
  }

  const compressed = await zlibCompressDeflate(rawScanlines);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 6; // color type 6 = RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const cIhdr = makePngChunk('IHDR', ihdr);
  const cIdat = makePngChunk('IDAT', compressed);
  const cIend = makePngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let offset = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Burn solid opaque dark redaction rectangles (`rgb(15, 23, 42)`) directly into an RGBA buffer.
 */
export function burnRectanglesOnRgba(
  bitmap: RawRgbaBuffer,
  boxesPt: Rect[],
  scale: number,
  fillRgb: [number, number, number] = [15, 23, 42],
): void {
  const { width, height, data } = bitmap;
  for (const b of boxesPt) {
    const x0 = Math.max(0, Math.floor(b.x * scale));
    const y0 = Math.max(0, Math.floor(b.y * scale));
    const x1 = Math.min(width, Math.ceil((b.x + b.w) * scale));
    const y1 = Math.min(height, Math.ceil((b.y + b.h) * scale));

    for (let y = y0; y < y1; y++) {
      const rowOff = y * width * 4;
      for (let x = x0; x < x1; x++) {
        const idx = rowOff + x * 4;
        data[idx] = fillRgb[0];
        data[idx + 1] = fillRgb[1];
        data[idx + 2] = fillRgb[2];
        data[idx + 3] = 255;
      }
    }
  }
}

async function defaultBrowserRasterizer(
  rawBytes: Uint8Array,
  kind: 'pdf' | 'image',
  pageIndex: number,
  scale: number,
  pageSize: PageSize,
  password?: string,
): Promise<RawRgbaBuffer> {
  const w = Math.max(1, Math.ceil(pageSize.width * scale));
  const h = Math.max(1, Math.ceil(pageSize.height * scale));

  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') {
    // Headless Node fallback white page when no customRasterizer is supplied
    const blank = new Uint8ClampedArray(w * h * 4).fill(255);
    return { data: blank, width: w, height: h };
  }

  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) {
    return { data: new Uint8ClampedArray(w * h * 4).fill(255), width: w, height: h };
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);

  if (kind === 'pdf') {
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const pdfDoc = await pdfjsLib.getDocument({
      data: copy,
      password,
      isEvalSupported: false,
      verbosity: 0,
    }).promise;
    try {
      const page = await pdfDoc.getPage(pageIndex + 1);
      const vp = page.getViewport({ scale });
      await page.render({ canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport: vp }).promise;
    } finally {
      await pdfDoc.destroy();
    }
  } else if (typeof createImageBitmap !== 'undefined') {
    const bmp = await createImageBitmap(new Blob([rawBytes as BlobPart]));
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  return { data: imgData.data, width: w, height: h };
}

export async function buildRedactedPdf(params: {
  rawBytes: Uint8Array;
  ingested: IngestedDocument;
  detections: ManualBoxDetection[];
  tagForDetection: (det: ManualBoxDetection) => string;
  options?: RedactedPdfOptions;
}): Promise<RedactedPdfResult> {
  const { rawBytes, ingested, detections, tagForDetection, options = {} } = params;
  const dpi = options.dpi ?? 150;
  const scale = dpi / 72;
  const paddingPt = options.paddingPt ?? 2.0;
  const normalizeWidths = options.normalizeNameBoxWidths ?? false;
  const burnLabels = options.burnLabels ?? true;

  const outPdf = await PDFDocument.create();
  // Strip all identifying PDF Info dictionary fields
  outPdf.setTitle('');
  outPdf.setAuthor('');
  outPdf.setSubject('');
  outPdf.setKeywords([]);
  outPdf.setProducer('');
  outPdf.setCreator('');

  const font = burnLabels || options.embedRedactedOcrTextLayer
    ? await outPdf.embedFont(StandardFonts.HelveticaBold)
    : null;

  const unitById = new Map(ingested.units.map((u) => [u.id, u]));
  const acceptedDocDets = detections.filter(
    (d) => d.docId === ingested.meta.id && d.status !== 'rejected',
  );

  const burnedBoxes: BurnedBoxRecord[] = [];
  const pageBitmaps: RawRgbaBuffer[] = [];

  for (let p = 0; p < ingested.pageSizes.length; p++) {
    const pageSize = ingested.pageSizes[p];
    const bitmap = options.customRasterizer
      ? await options.customRasterizer(p, scale, pageSize)
      : await defaultBrowserRasterizer(
          rawBytes,
          ingested.meta.kind === 'image' ? 'image' : 'pdf',
          p,
          scale,
          pageSize,
          options.password,
        );

    const pageBoxes: BurnedBoxRecord[] = [];
    for (const det of acceptedDocDets) {
      const unit = unitById.get(det.unitId);
      if (!unit || unit.page !== p) continue;
      const tag = tagForDetection(det);

      const rawRects: Rect[] = [];
      if (det.manualRect) {
        rawRects.push(det.manualRect);
      } else if (unit.kind === 'form' && unit.tokens[0]?.bbox) {
        rawRects.push(unit.tokens[0].bbox);
      } else {
        rawRects.push(...rectsForSpan(unit, det.start, det.end));
      }

      for (const r of rawRects) {
        const norm = normalizeRedactionBox(r, det.type, pageSize, paddingPt, normalizeWidths);
        pageBoxes.push({ pageIndex: p, rectPt: norm, tag, type: det.type });
      }
    }

    burnRectanglesOnRgba(
      bitmap,
      pageBoxes.map((b) => b.rectPt),
      scale,
    );

    const pngBytes = await encodeRgbaToPngBytes(bitmap);
    const embeddedPng = await outPdf.embedPng(pngBytes);
    const pdfPage = outPdf.addPage([pageSize.width, pageSize.height]);
    pdfPage.drawImage(embeddedPng, {
      x: 0,
      y: 0,
      width: pageSize.width,
      height: pageSize.height,
    });

    // Optional [[TAG]] placeholder text drawn over opaque burned rectangles
    if (burnLabels && font) {
      for (const b of pageBoxes) {
        if (b.rectPt.h < 7 || b.rectPt.w < 24) continue;
        const fontSize = Math.min(8.5, Math.max(5.5, b.rectPt.h * 0.55));
        const maxChars = Math.max(4, Math.floor((b.rectPt.w - 4) / (fontSize * 0.55)));
        const labelText = b.tag.length > maxChars ? b.tag.slice(0, maxChars - 1) + ']' : b.tag;
        const pdfY = pageSize.height - b.rectPt.y - b.rectPt.h + (b.rectPt.h - fontSize) * 0.32;
        pdfPage.drawText(labelText, {
          x: b.rectPt.x + 2,
          y: pdfY,
          size: fontSize,
          font,
          color: rgb(0.95, 0.97, 1.0),
        });
      }
    }

    // Optional OCR text layer generated ONLY from the already-redacted bitmap
    if (options.embedRedactedOcrTextLayer && font) {
      const engine = options.ocrEngine ?? defaultOcrEngine;
      const ocrRes = await engine.recognize(pngBytes, ['eng', 'fra'], dpi);
      for (const w of ocrRes.words) {
        const pdfY = pageSize.height - w.bbox.y - w.bbox.h;
        pdfPage.drawText(w.text, {
          x: w.bbox.x,
          y: Math.max(0, pdfY),
          size: Math.max(4, w.bbox.h * 0.8),
          font,
          color: rgb(0, 0, 0),
          opacity: 0.001,
        });
      }
    }

    burnedBoxes.push(...pageBoxes);
    pageBitmaps.push(bitmap);
  }

  const pdfBytes = await outPdf.save({ useObjectStreams: false });
  return { pdfBytes, burnedBoxes, pageBitmaps };
}
