import * as Comlink from 'comlink';
import type { Match } from '../core/types';
import {
  mergeWindowedNerMatches,
  type NerModelTier,
  type NerTierStatus,
  runWindowedContextualNer,
} from '../detect/ner';
import {
  isLikelyBoilerplateInstructionPage,
  mapOnnxTokenPredictionsToMatches,
  splitTextIntoOnnxWindows,
  type RawOnnxTokenPrediction,
} from '../detect/onnx-ner';

/**
 * Background NER Worker (Layer 3 — Option A):
 * - Starts immediately on `lite` tier (instant fallback, zero blocking).
 * - Downloads MIT-licensed `onnx-community/multilang-pii-ner-ONNX` (~278 MB quantized q8)
 *   once on demand from HuggingFace into browser Cache Storage via `@huggingface/transformers`,
 *   using locally vendored `onnxruntime-web` WASM binaries (`./vendor/ort/`) with single-thread SIMD
 *   (no COOP/COEP headers required on GitHub Pages).
 * - Runs 100% locally on device; ZERO document bytes or text ever leave the browser.
 */

export const ONNX_PII_MODEL_ID = 'onnx-community/multilang-pii-ner-ONNX';

export interface NerWorkerApi {
  getStatus(): Promise<NerTierStatus>;
  warmBackgroundStandardTier(ortWasmPath?: string): Promise<NerTierStatus>;
  optInMaxTier(): Promise<NerTierStatus>;
  inferUnits(
    units: Array<{ id: string; text: string; page?: number }>,
  ): Promise<Array<{ unitId: string; matches: Match[] }>>;
}

let currentTier: NerModelTier = 'lite';
let standardCached = false;
let maxCached = false;
let activeModelName = 'Rules + Local Contextual (AI model downloading…)';
let loading = false;
let downloadProgress = 0;
let lastError: string | undefined;

type TokenClassifierFn = (
  text: string,
  options?: { ignore_labels?: string[] },
) => Promise<RawOnnxTokenPrediction[]>;

let classifierInstance: TokenClassifierFn | null = null;
let loadPromise: Promise<NerTierStatus> | null = null;

function isBrowserWorkerRuntime(): boolean {
  return typeof self !== 'undefined' && typeof fetch === 'function' && typeof caches !== 'undefined';
}

function buildStatus(): NerTierStatus {
  return {
    activeTier: currentTier,
    standardCached,
    maxCached,
    modelName: activeModelName,
    loading,
    downloadProgress,
    error: lastError,
  };
}

async function loadOnnxPiiPipeline(ortWasmPath?: string): Promise<NerTierStatus> {
  if (classifierInstance) return buildStatus();
  if (!isBrowserWorkerRuntime()) {
    // Headless Node unit tests: stay on deterministic lite fallback without network I/O
    activeModelName = 'Lite (Node Test Fallback)';
    return buildStatus();
  }

  loading = true;
  lastError = undefined;
  downloadProgress = 1;
  activeModelName = 'Downloading AI privacy model (one-time)…';

  try {
    const transformers = await import('@huggingface/transformers');
    const { env, pipeline } = transformers;

    env.allowRemoteModels = true;
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    const wasmCfg = env.backends?.onnx?.wasm;
    if (wasmCfg) {
      if (ortWasmPath) {
        wasmCfg.wasmPaths = ortWasmPath;
      }
      // Single-threaded WASM avoids SharedArrayBuffer COOP/COEP requirements on GitHub Pages
      wasmCfg.numThreads = 1;
    }

    const fileProgress = new Map<string, { loaded: number; total: number }>();

    const pipe = await pipeline('token-classification', ONNX_PII_MODEL_ID, {
      dtype: 'q8',
      progress_callback: (info: { status?: string; file?: string; loaded?: number; total?: number; progress?: number }) => {
        if (info.file && typeof info.loaded === 'number' && typeof info.total === 'number' && info.total > 0) {
          fileProgress.set(info.file, { loaded: info.loaded, total: info.total });
          let sumLoaded = 0;
          let sumTotal = 0;
          for (const v of fileProgress.values()) {
            sumLoaded += v.loaded;
            sumTotal += v.total;
          }
          if (sumTotal > 0) {
            downloadProgress = Math.min(99, Math.max(1, Math.round((sumLoaded / sumTotal) * 100)));
          }
        } else if (typeof info.progress === 'number' && info.progress > 0) {
          downloadProgress = Math.min(99, Math.max(downloadProgress, Math.round(info.progress)));
        }
      },
    });

    classifierInstance = pipe as unknown as TokenClassifierFn;
    currentTier = 'standard';
    standardCached = true;
    downloadProgress = 100;
    loading = false;
    activeModelName = 'AI Privacy Model Ready (Multilang PII ONNX)';
    return buildStatus();
  } catch (err) {
    loading = false;
    lastError = err instanceof Error ? err.message : String(err);
    activeModelName = 'Standard Rules (AI model unavailable offline)';
    return buildStatus();
  } finally {
    loadPromise = null;
  }
}

export const nerWorkerImpl: NerWorkerApi = {
  async getStatus(): Promise<NerTierStatus> {
    return buildStatus();
  },

  async warmBackgroundStandardTier(ortWasmPath?: string): Promise<NerTierStatus> {
    if (classifierInstance) return buildStatus();
    if (!loadPromise) {
      loadPromise = loadOnnxPiiPipeline(ortWasmPath);
    }
    return loadPromise;
  },

  async optInMaxTier(): Promise<NerTierStatus> {
    return this.warmBackgroundStandardTier();
  },

  async inferUnits(units: Array<{ id: string; text: string; page?: number }>) {
    const results: Array<{ unitId: string; matches: Match[] }> = [];

    for (const u of units) {
      const contextual = runWindowedContextualNer(u.text);
      if (!classifierInstance || !u.text.trim()) {
        results.push({ unitId: u.id, matches: contextual });
        continue;
      }

      // Skip dense boilerplate legal/instruction pages on pages 2+ (rules + cross-page propagation still run!)
      if (isLikelyBoilerplateInstructionPage(u.text, u.page)) {
        results.push({ unitId: u.id, matches: contextual });
        continue;
      }

      const windows = splitTextIntoOnnxWindows(u.text, 1200, 200, 140, 6);
      const onnxMatches: Match[] = [];

      for (const win of windows) {
        if (!win.text.trim()) continue;
        try {
          const rawPreds = await classifierInstance(win.text, { ignore_labels: ['O'] });
          if (Array.isArray(rawPreds) && rawPreds.length > 0) {
            onnxMatches.push(...mapOnnxTokenPredictionsToMatches(win.text, rawPreds, win.charOffset));
          }
        } catch {
          // Keep running gracefully on remaining windows if any single chunk throws
        }
      }

      results.push({
        unitId: u.id,
        matches: mergeWindowedNerMatches([...contextual, ...onnxMatches]),
      });
    }

    return results;
  },
};

if (typeof self !== 'undefined' && typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function') {
  Comlink.expose(nerWorkerImpl);
}
