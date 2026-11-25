import { prepareZXingModule, readBarcodesFromImageData } from 'zxing-wasm/reader';
import type { Rect } from '../core/types';
import type { ManualBoxDetection } from '../app/review-ops';
import { uid } from '../core/util';
import type { RawRgbaBuffer } from './preprocess';

export interface DetectedBarcodeRegion {
  format: string;
  /** True when payload begins with DGFiP/ANTS French `2D-Doc` header (`DC01`..`DC04`). */
  isFrench2dDoc: boolean;
  /** Bounding box in top-left PDF points (1/72 in). */
  bboxPt: Rect;
  /** Length of the encoded string (raw string is intentionally discarded so encoded PII never leaks). */
  payloadLength: number;
}

let zxingConfigured = false;

/**
 * Configure `zxing-wasm` to load `zxing_reader.wasm` strictly from local `./vendor/zxing/`
 * (or an injected `wasmBinary` buffer in Node unit tests) — never from external CDNs.
 */
export function configureLocalZxingWasm(wasmBinary?: ArrayBuffer): void {
  if (zxingConfigured && !wasmBinary) return;
  if (wasmBinary) {
    void prepareZXingModule({
      overrides: {
        wasmBinary,
      },
      fireImmediately: false,
    });
    zxingConfigured = true;
    return;
  }

  if (typeof window !== 'undefined' && window.location) {
    const wasmUrl = new URL('./vendor/zxing/zxing_reader.wasm', window.location.href).toString();
    void prepareZXingModule({
      overrides: {
        locateFile: (path: string) => (path.endsWith('.wasm') ? wasmUrl : path),
      },
      fireImmediately: false,
    });
    zxingConfigured = true;
  }
}

export async function detectBarcodesInRgba(
  image: RawRgbaBuffer,
  dpi = 150,
  wasmBinary?: ArrayBuffer,
): Promise<DetectedBarcodeRegion[]> {
  configureLocalZxingWasm(wasmBinary);
  const scaleToPt = 72 / dpi;

  try {
    const results = await readBarcodesFromImageData(
      {
        data: image.data,
        width: image.width,
        height: image.height,
        colorSpace: 'srgb',
      } as ImageData,
      {
        tryHarder: true,
        formats: ['QRCode', 'DataMatrix', 'PDF417', 'Aztec', 'Code128'],
      },
    );

    return results.map((r) => {
      const pos = r.position;
      const xs = [pos.topLeft.x, pos.topRight.x, pos.bottomLeft.x, pos.bottomRight.x];
      const ys = [pos.topLeft.y, pos.topRight.y, pos.bottomLeft.y, pos.bottomRight.y];
      const minX = Math.max(0, Math.min(...xs));
      const minY = Math.max(0, Math.min(...ys));
      const maxX = Math.max(...xs);
      const maxY = Math.max(...ys);

      const text = r.text ?? '';
      const isFrench2dDoc = /^DC0[1-9][A-Z0-9]{4}/i.test(text.trim());

      return {
        format: r.format,
        isFrench2dDoc,
        bboxPt: {
          x: minX * scaleToPt,
          y: minY * scaleToPt,
          w: Math.max(4, (maxX - minX) * scaleToPt),
          h: Math.max(4, (maxY - minY) * scaleToPt),
        },
        payloadLength: text.length,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Convert detected QR / French 2D-Doc barcode regions into accepted `ManualBoxDetection`s
 * so barcode regions are surfaced in the Review UI and burned opaque during M9 PDF redaction.
 */
export function barcodeRegionsToDetections(
  regions: DetectedBarcodeRegion[],
  docId: string,
  unitId: string,
): ManualBoxDetection[] {
  return regions.map((reg) => ({
    id: uid('det_bc_'),
    unitId,
    docId,
    start: 0,
    end: 0,
    type: 'DOC_REF',
    score: 0.99,
    detector: reg.isFrench2dDoc ? 'barcode:2d-doc' : `barcode:${reg.format.toLowerCase()}`,
    detectors: [reg.isFrench2dDoc ? 'barcode:2d-doc' : `barcode:${reg.format.toLowerCase()}`],
    text: reg.isFrench2dDoc ? '[FR_2D_DOC_BARCODE]' : `[BARCODE_${reg.format.toUpperCase()}]`,
    status: 'accepted',
    manualRect: reg.bboxPt,
  }));
}
