import type { Match, TextUnit } from '../core/types';

export interface Detector {
  readonly name: string;
  detect(unit: TextUnit): Match[];
}

export function hasNearbyKeyword(
  unit: TextUnit,
  start: number,
  end: number,
  pattern: RegExp,
  beforeChars = 72,
  afterChars = 36,
): boolean {
  if (unit.context && pattern.test(unit.context)) {
    return true;
  }
  const winStart = Math.max(0, start - beforeChars);
  const winEnd = Math.min(unit.text.length, end + afterChars);
  const slice = unit.text.slice(winStart, winEnd);
  return pattern.test(slice);
}
