import * as Comlink from 'comlink';
import { pipelineWorkerImpl, type PipelineWorkerApi } from './pipeline.worker';

let cachedRemote: Comlink.Remote<PipelineWorkerApi> | PipelineWorkerApi | null = null;
let rawWorker: Worker | null = null;

export function getPipelineWorker(): Comlink.Remote<PipelineWorkerApi> | PipelineWorkerApi {
  if (cachedRemote) return cachedRemote;
  if (typeof Worker !== 'undefined') {
    rawWorker = new Worker(new URL('./pipeline.worker.ts', import.meta.url), { type: 'module' });
    cachedRemote = Comlink.wrap<PipelineWorkerApi>(rawWorker);
    return cachedRemote;
  }
  cachedRemote = pipelineWorkerImpl;
  return cachedRemote;
}

export function terminatePipelineWorker(): void {
  if (rawWorker) {
    rawWorker.terminate();
    rawWorker = null;
  }
  cachedRemote = null;
}
