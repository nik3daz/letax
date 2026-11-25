import * as Comlink from 'comlink';
import type { Detection, TextUnit } from '../core/types';
import { sha256Hex } from '../core/util';
import { runDetectionEnsemble, type RunDetectionOptions } from '../detect/ensemble';
import { verifyAnonymizedText, type TextVerificationReport } from '../verify/text-gate';

export interface PipelineWorkerApi {
  ping(): Promise<{ ok: true; worker: boolean; timestamp: number }>;
  hashBuffer(bytes: Uint8Array): Promise<string>;
  detectUnits(units: TextUnit[], options?: RunDetectionOptions): Promise<Detection[]>;
  verifyExportText(
    exportedText: string,
    acceptedDetections: Detection[],
    extraForbiddenStrings?: string[],
  ): Promise<TextVerificationReport>;
}

export const pipelineWorkerImpl: PipelineWorkerApi = {
  async ping() {
    return {
      ok: true,
      worker: typeof DedicatedWorkerGlobalScope !== 'undefined',
      timestamp: Date.now(),
    };
  },
  async hashBuffer(bytes: Uint8Array) {
    return sha256Hex(bytes);
  },
  async detectUnits(units: TextUnit[], options?: RunDetectionOptions) {
    return runDetectionEnsemble(units, options);
  },
  async verifyExportText(
    exportedText: string,
    acceptedDetections: Detection[],
    extraForbiddenStrings?: string[],
  ) {
    return verifyAnonymizedText(exportedText, acceptedDetections, extraForbiddenStrings);
  },
};

declare const DedicatedWorkerGlobalScope: unknown;

if (typeof DedicatedWorkerGlobalScope !== 'undefined') {
  Comlink.expose(pipelineWorkerImpl);
}
