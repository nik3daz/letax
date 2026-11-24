import * as Comlink from 'comlink';
import { sha256Hex } from '../core/util';

export interface PipelineWorkerApi {
  ping(): Promise<{ ok: true; worker: boolean; timestamp: number }>;
  hashBuffer(bytes: Uint8Array): Promise<string>;
}

export const pipelineWorkerImpl: PipelineWorkerApi = {
  async ping() {
    return { ok: true, worker: typeof DedicatedWorkerGlobalScope !== 'undefined', timestamp: Date.now() };
  },
  async hashBuffer(bytes: Uint8Array) {
    return sha256Hex(bytes);
  },
};

declare const DedicatedWorkerGlobalScope: unknown;

if (typeof DedicatedWorkerGlobalScope !== 'undefined') {
  Comlink.expose(pipelineWorkerImpl);
}
