import * as Comlink from 'comlink';
import type { Match } from '../core/types';
import {
  type NerModelTier,
  type NerTierStatus,
  runWindowedContextualNer,
} from '../detect/ner';

/**
 * Background NER Worker (`M7` / `DESIGN.md` §12):
 * - Starts immediately on `lite` tier (zero network wait, deterministic rules + gazetteer + contextual sequence tagger).
 * - Probes same-origin `./vendor/models/manifest.json` (never external CDNs) to auto-upgrade to `standard`
 *   (or opt-in `max`) quantized ONNX weights when self-hosted alongside the static app, caching blobs in Cache Storage.
 */

const MODEL_CACHE_NAME = 'letax-models-v1';

interface LocalModelManifest {
  standard?: { name: string; files: string[] };
  max?: { name: string; files: string[] };
}

export interface NerWorkerApi {
  getStatus(): Promise<NerTierStatus>;
  warmBackgroundStandardTier(): Promise<NerTierStatus>;
  optInMaxTier(): Promise<NerTierStatus>;
  inferUnits(units: Array<{ id: string; text: string }>): Promise<Array<{ unitId: string; matches: Match[] }>>;
}

let currentTier: NerModelTier = 'lite';
let standardCached = false;
let maxCached = false;
let activeModelName = 'Lite (Rules + Gazetteer + Contextual EN/FR)';

async function fetchSameOriginManifest(): Promise<LocalModelManifest | null> {
  if (typeof fetch === 'undefined' || typeof self === 'undefined' || !('location' in self)) {
    return null;
  }
  try {
    const url = new URL('../vendor/models/manifest.json', self.location.href).toString();
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) return null;
    return (await res.json()) as LocalModelManifest;
  } catch {
    return null;
  }
}

async function precacheTierFiles(files: string[]): Promise<boolean> {
  if (typeof caches === 'undefined' || typeof self === 'undefined') return false;
  try {
    const cache = await caches.open(MODEL_CACHE_NAME);
    for (const rel of files) {
      const url = new URL(`../vendor/models/${rel}`, self.location.href).toString();
      const hit = await cache.match(url);
      if (!hit) {
        const res = await fetch(url);
        if (!res.ok) return false;
        await cache.put(url, res);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export const nerWorkerImpl: NerWorkerApi = {
  async getStatus(): Promise<NerTierStatus> {
    return {
      activeTier: currentTier,
      standardCached,
      maxCached,
      modelName: activeModelName,
    };
  },

  async warmBackgroundStandardTier(): Promise<NerTierStatus> {
    const manifest = await fetchSameOriginManifest();
    if (manifest?.standard?.files?.length) {
      const ok = await precacheTierFiles(manifest.standard.files);
      if (ok) {
        standardCached = true;
        if (currentTier === 'lite') {
          currentTier = 'standard';
          activeModelName = manifest.standard.name;
        }
      }
    }
    return this.getStatus();
  },

  async optInMaxTier(): Promise<NerTierStatus> {
    const manifest = await fetchSameOriginManifest();
    if (manifest?.max?.files?.length) {
      const ok = await precacheTierFiles(manifest.max.files);
      if (ok) {
        maxCached = true;
        currentTier = 'max';
        activeModelName = manifest.max.name;
      }
    }
    return this.getStatus();
  },

  async inferUnits(units: Array<{ id: string; text: string }>) {
    return units.map((u) => ({
      unitId: u.id,
      matches: runWindowedContextualNer(u.text),
    }));
  },
};

declare const DedicatedWorkerGlobalScope: unknown;

if (typeof DedicatedWorkerGlobalScope !== 'undefined') {
  Comlink.expose(nerWorkerImpl);
}
