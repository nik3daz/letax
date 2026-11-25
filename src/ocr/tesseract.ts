import type { RawWord } from '../core/units';
import { preprocessScanImageData } from './preprocess';

export type OcrLang = 'eng' | 'fra';

export interface OcrResult {
  available: boolean;
  missingLangs: OcrLang[];
  words: RawWord[];
  skewAngleDegrees?: number;
  warning?: string;
}

export interface OcrEngine {
  checkAvailable(langs: OcrLang[]): Promise<{ available: boolean; missingLangs: OcrLang[] }>;
  recognize(
    image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array,
    langs: OcrLang[],
    dpi?: number,
    options?: { preprocess?: boolean },
  ): Promise<OcrResult>;
  terminate(): Promise<void>;
}

function resolveLocalAssetUrl(relPath: string): string {
  if (typeof window !== 'undefined' && window.location) {
    return new URL(relPath, window.location.href).toString();
  }
  return relPath;
}

interface PooledWorker {
  worker: {
    recognize: (img: never) => Promise<{
      data: {
        words?: Array<{
          text: string;
          bbox: { x0: number; y0: number; x1: number; y1: number };
        }>;
      };
    }>;
    terminate: () => Promise<unknown>;
  };
  busy: boolean;
}

/**
 * Multi-worker local Tesseract.js OCR Engine (`M6`):
 * - Pools up to `maxPoolSize` initialized WASM workers per language set (`eng+fra`) so multi-page scans run concurrently.
 * - Optionally applies grayscale + deskew + Otsu binarization (`preprocessScanImageData`) to canvas inputs.
 * - Loads strictly from `./vendor/tesseract*` and `./vendor/tessdata/*.traineddata.gz` with zero external CDN requests.
 */
export class TesseractOcrEngine implements OcrEngine {
  private availabilityCache = new Map<OcrLang, boolean>();
  private pools = new Map<string, PooledWorker[]>();
  private readonly maxPoolSize: number;

  constructor(maxPoolSize?: number) {
    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
    this.maxPoolSize = maxPoolSize ?? Math.max(1, Math.min(4, hw));
  }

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
    if (typeof window === 'undefined') {
      return false;
    }

    try {
      const url = resolveLocalAssetUrl(`./vendor/tessdata/${lang}.traineddata.gz`);
      const res = await fetch(url, { method: 'HEAD' });
      if (!res.ok) return false;
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('text/html')) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async acquireWorker(langs: OcrLang[]): Promise<PooledWorker> {
    const key = [...langs].sort().join('+');
    const pool = this.pools.get(key) ?? [];
    this.pools.set(key, pool);

    const idle = pool.find((w) => !w.busy);
    if (idle) {
      idle.busy = true;
      return idle;
    }

    if (pool.length < this.maxPoolSize) {
      const { createWorker } = await import('tesseract.js');
      const w = await createWorker(langs, 1, {
        workerPath: resolveLocalAssetUrl('./vendor/tesseract/worker.min.js'),
        corePath: resolveLocalAssetUrl('./vendor/tesseract-core'),
        langPath: resolveLocalAssetUrl('./vendor/tessdata'),
        gzip: true,
        cacheMethod: 'none',
      });
      const entry: PooledWorker = { worker: w as unknown as PooledWorker['worker'], busy: true };
      pool.push(entry);
      return entry;
    }

    // Wait briefly for an active worker in the pool to finish
    while (true) {
      await new Promise((r) => setTimeout(r, 25));
      const freed = pool.find((w) => !w.busy);
      if (freed) {
        freed.busy = true;
        return freed;
      }
    }
  }

  private maybePreprocessCanvas(
    image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array,
  ): { target: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array; skewAngleDegrees?: number } {
    const isCanvas =
      (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas) ||
      (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement);
    if (!isCanvas) return { target: image };

    const canvas = image as OffscreenCanvas | HTMLCanvasElement;
    if (canvas.width < 16 || canvas.height < 16) return { target: image };
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) return { target: image };

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const cleaned = preprocessScanImageData({
      data: imgData.data,
      width: canvas.width,
      height: canvas.height,
    });

    const outCanvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(canvas.width, canvas.height)
        : Object.assign(document.createElement('canvas'), {
            width: canvas.width,
            height: canvas.height,
          });
    const outCtx = outCanvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (outCtx && typeof ImageData !== 'undefined') {
      outCtx.putImageData(new ImageData(new Uint8ClampedArray(cleaned.data), cleaned.width, cleaned.height), 0, 0);
      return { target: outCanvas, skewAngleDegrees: cleaned.skewAngleDegrees };
    }
    return { target: image };
  }

  async recognize(
    image: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | Uint8Array,
    langs: OcrLang[] = ['eng', 'fra'],
    dpi = 150,
    options: { preprocess?: boolean } = {},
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

    let pooled: PooledWorker | null = null;
    try {
      const prepared = options.preprocess
        ? this.maybePreprocessCanvas(image)
        : { target: image, skewAngleDegrees: undefined };
      pooled = await this.acquireWorker(langs);
      const scaleToPt = 72 / dpi;
      const { data } = await pooled.worker.recognize(prepared.target as never);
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
      return {
        available: true,
        missingLangs: [],
        words,
        skewAngleDegrees: prepared.skewAngleDegrees,
      };
    } catch (err) {
      return {
        available: false,
        missingLangs: [],
        words: [],
        warning: `OCR execution skipped: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (pooled) pooled.busy = false;
    }
  }

  async terminate(): Promise<void> {
    this.availabilityCache.clear();
    const all = [...this.pools.values()].flat();
    this.pools.clear();
    await Promise.allSettled(all.map((p) => p.worker.terminate()));
  }
}

export const defaultOcrEngine = new TesseractOcrEngine();
