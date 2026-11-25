import type { Match, PiiType, TextUnit } from '../core/types';
import type { Detector } from './detector';

export type NerModelTier = 'lite' | 'standard' | 'max';

export interface NerTierStatus {
  activeTier: NerModelTier;
  standardCached: boolean;
  maxCached: boolean;
  modelName: string;
}

export interface TextWindow {
  windowIndex: number;
  charOffset: number;
  text: string;
}

/**
 * Split long document pages into overlapping character windows (`maxChars = 1200`, `stride = 960`)
 * aligned on whitespace boundaries so token-classification models never truncate entities mid-span (M7).
 */
export function splitTextIntoOverlappingWindows(
  text: string,
  maxChars = 1200,
  overlapChars = 240,
): TextWindow[] {
  if (text.length <= maxChars) {
    return [{ windowIndex: 0, charOffset: 0, text }];
  }

  const windows: TextWindow[] = [];
  const stride = Math.max(100, maxChars - overlapChars);
  let pos = 0;
  let idx = 0;

  while (pos < text.length) {
    let end = Math.min(text.length, pos + maxChars);
    if (end < text.length) {
      const ws = text.lastIndexOf(' ', end);
      if (ws > pos + Math.floor(maxChars * 0.6)) {
        end = ws;
      }
    }
    windows.push({
      windowIndex: idx++,
      charOffset: pos,
      text: text.slice(pos, end),
    });
    if (end >= text.length) break;
    let nextPos = pos + stride;
    const nextWs = text.indexOf(' ', nextPos);
    if (nextWs > pos && nextWs < end) {
      nextPos = nextWs + 1;
    }
    pos = nextPos;
  }

  return windows;
}

/**
 * Merge overlapping `Match` spans emitted across sliding windows, keeping highest confidence
 * and taking union bounds on partial overlaps of the same PII type.
 */
export function mergeWindowedNerMatches(matches: Match[]): Match[] {
  if (matches.length <= 1) return matches;
  const sorted = [...matches].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Match[] = [];

  for (const m of sorted) {
    const prev = out[out.length - 1];
    if (prev && prev.type === m.type && m.start <= prev.end) {
      prev.end = Math.max(prev.end, m.end);
      prev.score = Math.max(prev.score, m.score);
    } else {
      out.push({ ...m });
    }
  }
  return out;
}

interface ContextualTriggerRule {
  re: RegExp;
  type: PiiType;
  score: number;
}

/**
 * Contextual Sequence Detector (`ner:contextual-lite`):
 * Provides fast, zero-download EN + FR linguistic context tagging for free-text letters, deeds,
 * and advisor notes ("prepared by ...", "signed by ...", "Maître ...", "Cabinet ...", "demeurant à ...").
 */
const CONTEXTUAL_SEQUENCE_RULES: ContextualTriggerRule[] = [
  // Person triggers (EN + FR legal/tax prose)
  {
    re: /\b(?:prepared\s+by|signed\s+by|submitted\s+by|attn|attention|dear|ma[iî]tre|me\.|docteur|dr\.|au\s+nom\s+de|soussign[eé]e?|b[eé]n[eé]ficiaire|donateur|donataire|h[eé]ritier)\s+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}(?:\s+[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}){1,3})\b/g,
    type: 'PERSON',
    score: 0.86,
  },
  // Organization / Employer / Bank / Notaire triggers (EN + FR)
  {
    re: /\b(?:employed\s+(?:by|at)|paid\s+by|issued\s+by|held\s+at|account\s+at|cabinet|soci[eé]t[eé]|[eé]tude\s+de|banque|aupr[eè]s\s+de\s+la\s+banque|compagnie)\s+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ0-9&.'’-]{1,28}(?:\s+[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ0-9&][A-Za-zÀ-ÿ0-9&.'’-]{1,28}){0,4})\b/g,
    type: 'ORG',
    score: 0.84,
  },
  // Organization legal-entity suffixes ("Acme Bio SAS", "Horizon Holdings LLC", "Dupont Conseil SARL")
  {
    re: /\b([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ0-9&'’-]{2,24}(?:\s+[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ0-9&'’-]{1,24}){0,3}\s+(?:Inc\.?|LLC|LLP|Corp\.?|Corporation|Ltd\.?|PLC|SASU?|SARL|EURL|SA|SCI|SCP|SELARL|GmbH|BV|AG))\b/g,
    type: 'ORG',
    score: 0.87,
  },
  // Prose residential address triggers ("residing at ...", "demeurant au ...", "domicilié à ...")
  {
    re: /\b(?:residing\s+at|located\s+at|living\s+at|demeurant\s+(?:au|à)?|domicili[eé]e?\s+(?:au|à)?|sis\s+(?:au|à)?)\s+(\d{1,5}[^\n.;]{6,65})/gi,
    type: 'ADDRESS',
    score: 0.85,
  },
];

export function runWindowedContextualNer(text: string): Match[] {
  const windows = splitTextIntoOverlappingWindows(text, 1200, 240);
  const rawMatches: Match[] = [];

  for (const win of windows) {
    for (const rule of CONTEXTUAL_SEQUENCE_RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(win.text)) !== null) {
        const captured = m[1].trim().replace(/[,.;:]+$/, '');
        if (captured.length < 3 || captured.includes('[[')) continue;
        const innerOffset = m[0].indexOf(captured);
        if (innerOffset < 0) continue;
        const absStart = win.charOffset + m.index + innerOffset;
        rawMatches.push({
          start: absStart,
          end: absStart + captured.length,
          type: rule.type,
          score: rule.score,
          detector: 'ner:contextual-lite',
        });
      }
    }
  }

  return mergeWindowedNerMatches(rawMatches);
}

export const contextualNerDetector: Detector = {
  name: 'ner:contextual-lite',
  detect(unit: TextUnit): Match[] {
    if (unit.kind === 'cell') return [];
    return runWindowedContextualNer(unit.text);
  },
};
