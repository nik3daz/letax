import { buildUnitFromWords } from '../core/units';
import { sha256Hex, uid } from '../core/util';
import { defaultOcrEngine, type OcrEngine, type OcrLang } from '../ocr/tesseract';
import type { IngestedDocument, PageSize } from './types';

/**
 * Parse PNG / JPEG / WebP dimensions directly from header bytes so image ingestion
 * works deterministically in both Browser and Node test environments.
 */
export function parseImageDimensions(bytes: Uint8Array): PageSize {
  // PNG: 8-byte signature + IHDR chunk (width at bytes 16..19, height at 20..23)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }

  // JPEG: scan markers for SOF0..SOF3 / SOF5..SOF15
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 8 < bytes.length) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
        if (width > 0 && height > 0) return { width, height };
      }
      offset += 2 + segLen;
    }
  }

  return { width: 612, height: 792 };
}

export interface IngestImageOptions {
  docId?: string;
  fileName?: string;
  label?: string;
  ocrEngine?: OcrEngine;
  ocrLangs?: OcrLang[];
  dpi?: number;
}

export async function ingestImageBytes(
  imageBytes: Uint8Array,
  options: IngestImageOptions = {},
): Promise<IngestedDocument> {
  const docId = options.docId ?? uid('img_');
  const fileName = options.fileName ?? 'scan.png';
  const dpi = options.dpi ?? 150;
  const sha256 = await sha256Hex(imageBytes);
  const pixelSize = parseImageDimensions(imageBytes);
  const scaleToPt = 72 / dpi;
  const pageSize: PageSize = {
    width: Math.max(72, Math.round(pixelSize.width * scaleToPt)),
    height: Math.max(72, Math.round(pixelSize.height * scaleToPt)),
  };

  const engine = options.ocrEngine ?? defaultOcrEngine;
  const langs = options.ocrLangs ?? ['eng', 'fra'];
  const ocrRes = await engine.recognize(imageBytes, langs, dpi);
  const ocrWarnings = ocrRes.warning ? [ocrRes.warning] : [];

  const unit = buildUnitFromWords(`${docId}_p0`, docId, 0, ocrRes.words, 'page');

  return {
    meta: {
      id: docId,
      fileName,
      label: options.label ?? 'Scanned Image',
      docType: 'IMAGE',
      kind: 'image',
      pageCount: 1,
      sha256,
    },
    pageSizes: [pageSize],
    units: [unit],
    formFields: [],
    droppedHiddenCount: 0,
    ocrWarnings,
  };
}
