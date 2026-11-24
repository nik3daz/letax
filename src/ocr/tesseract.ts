import type { RawWord } from '../core/units';

export type OcrLang = 'eng' | 'fra';

export interface OcrResult {
  available: boolean;
  missingLangs: OcrLang[];
  words: RawWord[];
  warning?: string;
}

export interface OcrEngine {
  checkAvailable(langs: OcrLang[]): Promise<{ available: boolean; missingLangs: OcrLang[] }>;
  recognize(
    image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array,
    langs: OcrLang[],
    dpi?: number,
  ): Promise<OcrResult>;
  terminate(): Promise<void>;
}

function resolveLocalAssetUrl(relPath: string): string {
  if (typeof window !== 'undefined' && window.location) {
    return new URL(relPath, window.location.href).toString();
  }
  return relPath;
}

export class TesseractOcrEngine implements OcrEngine {
  private availabilityCache = new Map<OcrLang, boolean>();

  async checkAvailable(langs: OcrLang[]): Promise<{ available: boolean; missingLangs: OcrLang[] }> {
    const missingLangs: OcrLang[] = [];
    for (const lang of langs) {
      if (this.availabilityCache.has(lang)) {
        if (!this.availabilityCache.get(lang)) missingLangs.push(lang);
        continue;
      }
      const ok = await this.probeLocalTrainedData(lang);
      this.availabilityCache.set(lang, ok);
      if (!ok) missingLangs.push(lang);
    }
    return { available: missingLangs.length === 0, missingLangs };
  }

  private async probeLocalTrainedData(lang: OcrLang): Promise<boolean> {
    // In Node/Vitest without browser window, check public/vendor/tessdata directly.
    if (typeof window === 'undefined') {
      try {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const gzPath = path.resolve(process.cwd(), 'public', 'vendor', 'tessdata', `${lang}.traineddata.gz`);
        const rawPath = path.resolve(process.cwd(), 'public', 'vendor', 'tessdata', `${lang}.traineddata`);
        return fs.existsSync(gzPath) || fs.existsSync(rawPath);
      } catch {
        return false;
      }
    }

    try {
      const url = resolveLocalAssetUrl(`./vendor/tessdata/${lang}.traineddata.gz`);
      const res = await fetch(url, { method: 'HEAD' });
      if (!res.ok) return false;
      const ct = res.headers.get('content-type') ?? '';
      // Vite SPA fallback returns text/html for missing paths in dev mode.
      if (ct.includes('text/html')) return false;
      return true;
    } catch {
      return false;
    }
  }

  async recognize(
    image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array,
    langs: OcrLang[] = ['eng', 'fra'],
    dpi = 150,
  ): Promise<OcrResult> {
    const status = await this.checkAvailable(langs);
    if (!status.available) {
      return {
        available: false,
        missingLangs: status.missingLangs,
        words: [],
        warning: `Local OCR traineddata missing (${status.missingLangs.join(', ')}). Place ${status.missingLangs
          .map((l) => `${l}.traineddata.gz`)
          .join(', ')} in public/vendor/tessdata/ for offline scan OCR.`,
      };
    }

    try {
      const { createWorker } = await import('tesseract.js');
      const worker = await createWorker(langs, 1, {
        workerPath: resolveLocalAssetUrl('./vendor/tesseract/worker.min.js'),
        corePath: resolveLocalAssetUrl('./vendor/tesseract-core'),
        langPath: resolveLocalAssetUrl('./vendor/tessdata'),
        gzip: true,
        cacheMethod: 'none',
      });
      try {
        const scaleToPt = 72 / dpi;
        const { data } = await worker.recognize(image as never);
        const words: RawWord[] = (data.words ?? [])
          .filter((w) => w.text && w.text.trim().length > 0)
          .map((w) => ({
            text: w.text.trim(),
            bbox: {
              x: w.bbox.x0 * scaleToPt,
              y: w.bbox.y0 * scaleToPt,
              w: Math.max(1, (w.bbox.x1 - w.bbox.x0) * scaleToPt),
              h: Math.max(1, (w.bbox.y1 - w.bbox.y0) * scaleToPt),
            },
            source: 'ocr' as const,
          }));
        return { available: true, missingLangs: [], words };
      } finally {
        await worker.terminate();
      }
    } catch (err) {
      return {
        available: false,
        missingLangs: [],
        words: [],
        warning: `OCR execution skipped: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async terminate(): Promise<void> {
    this.availabilityCache.clear();
  }
}

export const defaultOcrEngine = new TesseractOcrEngine();
