import type { Detection, Match, TextUnit } from '../core/types';
import { filterAmountConflicts } from './amounts';
import { labelContextDetector } from './context/labels';
import type { Detector } from './detector';
import { gazetteerNameDetector } from './gazetteer';
import { contextualNerDetector } from './ner';
import { paranoidModeDetector } from './paranoid';
import { buildPropagationMatches, mergeUnitMatches, type SeedPiiEntry } from './propagate';
import { CORE_DETECTORS } from './rules/core';
import { FR_DETECTORS } from './rules/fr';
import { US_DETECTORS } from './rules/us';

export interface RunDetectionOptions {
  detectors?: Detector[];
  enablePropagation?: boolean;
  paranoidMode?: boolean;
  seeds?: SeedPiiEntry[];
  /** Optional extra matches produced asynchronously (e.g. local ONNX NER worker in M7). */
  extraMatchesByUnit?: ReadonlyMap<string, Match[]>;
}

export const DEFAULT_DETECTORS: Detector[] = [
  ...CORE_DETECTORS,
  ...US_DETECTORS,
  ...FR_DETECTORS,
  labelContextDetector,
  gazetteerNameDetector,
  contextualNerDetector,
];

/**
 * Run the full rule + context + gazetteer + optional NER/paranoid + amount-filter + propagation ensemble.
 */
export function runDetectionEnsemble(units: TextUnit[], options: RunDetectionOptions = {}): Detection[] {
  const baseDetectors = options.detectors ?? DEFAULT_DETECTORS;
  const detectors = options.paranoidMode ? [...baseDetectors, paranoidModeDetector] : baseDetectors;
  const enablePropagation = options.enablePropagation ?? true;
  const rawByUnit = new Map<string, Match[]>();

  for (const unit of units) {
    if (!unit.text.trim()) {
      rawByUnit.set(unit.id, []);
      continue;
    }
    const raw: Match[] = [];
    for (const det of detectors) {
      raw.push(...det.detect(unit));
    }
    const extra = options.extraMatchesByUnit?.get(unit.id);
    if (extra && extra.length > 0) {
      raw.push(...extra);
    }
    const filtered = filterAmountConflicts(unit, raw);
    rawByUnit.set(unit.id, filtered);
  }

  if (enablePropagation || (options.seeds && options.seeds.length > 0)) {
    const propMap = buildPropagationMatches(units, rawByUnit, options.seeds ?? []);
    for (const [unitId, propMatches] of propMap.entries()) {
      const unit = units.find((u) => u.id === unitId);
      if (!unit) continue;
      const existing = rawByUnit.get(unitId) ?? [];
      rawByUnit.set(unitId, filterAmountConflicts(unit, [...existing, ...propMatches]));
    }
  }

  const allDetections: Detection[] = [];
  for (const unit of units) {
    const matches = rawByUnit.get(unit.id) ?? [];
    allDetections.push(...mergeUnitMatches(unit, matches));
  }

  return allDetections;
}
