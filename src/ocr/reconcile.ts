import type { Rect } from '../core/types';
import type { RawWord } from '../core/units';

export function iou(a: Rect, b: Rect): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const unionArea = a.w * a.h + b.w * b.h - inter;
  return unionArea > 0 ? inter / unionArea : 0;
}

export function minAreaOverlap(a: Rect, b: Rect): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const minArea = Math.min(a.w * a.h, b.w * b.h);
  return minArea > 0 ? inter / minArea : 0;
}

export interface ReconcileResult {
  words: RawWord[];
  ocrAddedCount: number;
  unverifiedNativeCount: number;
}

/**
 * Reconcile native PDF words with OCR words from the rendered page bitmap:
 * - Native text wins where it overlaps an OCR word (crisper characters, no OCR typos).
 * - OCR-only words (e.g. scanned stamps, image letterheads, or scanned pages) are appended.
 * - Native words with zero OCR overlap on a page where OCR ran are counted for diagnostics.
 */
export function reconcileNativeAndOcr(nativeWords: RawWord[], ocrWords: RawWord[]): ReconcileResult {
  if (ocrWords.length === 0) {
    return { words: [...nativeWords], ocrAddedCount: 0, unverifiedNativeCount: 0 };
  }
  if (nativeWords.length === 0) {
    return { words: [...ocrWords], ocrAddedCount: ocrWords.length, unverifiedNativeCount: 0 };
  }

  const matchedNative = new Set<number>();
  const addedOcr: RawWord[] = [];

  for (const ow of ocrWords) {
    let matched = false;
    for (let ni = 0; ni < nativeWords.length; ni++) {
      const nw = nativeWords[ni];
      if (iou(nw.bbox, ow.bbox) >= 0.22 || minAreaOverlap(nw.bbox, ow.bbox) >= 0.55) {
        matchedNative.add(ni);
        matched = true;
      }
    }
    if (!matched) {
      addedOcr.push(ow);
    }
  }

  return {
    words: [...nativeWords, ...addedOcr],
    ocrAddedCount: addedOcr.length,
    unverifiedNativeCount: nativeWords.length - matchedNative.size,
  };
}
