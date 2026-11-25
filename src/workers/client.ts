import * as Comlink from 'comlink';
import { nerWorkerImpl, type NerWorkerApi } from './ner.worker';
import { pipelineWorkerImpl, type PipelineWorkerApi } from './pipeline.worker';

let cachedPipelineRemote: Comlink.Remote<PipelineWorkerApi> | PipelineWorkerApi | null = null;
let rawPipelineWorker: Worker | null = null;

let cachedNerRemote: Comlink.Remote<NerWorkerApi> | NerWorkerApi | null = null;
let rawNerWorker: Worker | null = null;

export function getPipelineWorker(): Comlink.Remote<PipelineWorkerApi> | PipelineWorkerApi {
  if (cachedPipelineRemote) return cachedPipelineRemote;
  if (typeof Worker !== 'undefined') {
    rawPipelineWorker = new Worker(new URL('./pipeline.worker.ts', import.meta.url), {
      type: 'module',
    });
    cachedPipelineRemote = Comlink.wrap<PipelineWorkerApi>(rawPipelineWorker);
    return cachedPipelineRemote;
  }
  cachedPipelineRemote = pipelineWorkerImpl;
  return cachedPipelineRemote;
}

export function getNerWorker(): Comlink.Remote<NerWorkerApi> | NerWorkerApi {
  if (cachedNerRemote) return cachedNerRemote;
  if (typeof Worker !== 'undefined') {
    rawNerWorker = new Worker(new URL('./ner.worker.ts', import.meta.url), {
      type: 'module',
    });
    cachedNerRemote = Comlink.wrap<NerWorkerApi>(rawNerWorker);
    return cachedNerRemote;
  }
  cachedNerRemote = nerWorkerImpl;
  return cachedNerRemote;
}

export function terminatePipelineWorker(): void {
  if (rawPipelineWorker) {
    rawPipelineWorker.terminate();
    rawPipelineWorker = null;
  }
  cachedPipelineRemote = null;
  if (rawNerWorker) {
    rawNerWorker.terminate();
    rawNerWorker = null;
  }
  cachedNerRemote = null;
}
