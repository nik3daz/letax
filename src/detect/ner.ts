import type { Match, PiiType, TextUnit } from '../core/types';
import type { Detector } from './detector';

export type NerModelTier = 'lite' | 'standard' | 'max';

export interface NerTierStatus {
  activeTier: NerModelTier;
  standardCached: boolean;
  maxCached: boolean;
  modelName: string;
  loading?: boolean;
  downloadProgress?: number;
  error?: string;
}

export interface TextWindow {
  windowIndex: number;
  charOffset: number;
  text: string;
}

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

const LEGAL_BOILERPLATE_SECTION_RE =
  /\b(?:Notes\/Legal Notes|Legal Notes|clearing agents or sub-custodians|Authorised and regulated by|member of SIPC|Global Financial Information Services)\b/i;

/**
 * Contextual Sequence Detector (`ner:contextual-lite`):
 * Uses STRICT single-space (` `) word separators so multi-column PDF table rows (separated by `   ` 3 spaces)
 * and line breaks (`\n`) NEVER merge adjacent columns (`Employee Name` + `Company GmbH`) into one entity!
 */
const CONTEXTUAL_SEQUENCE_RULES: ContextualTriggerRule[] = [
  // Person triggers (EN + FR legal/tax prose — single space between name tokens)
  {
    re: /\b(?:prepared by|signed by|submitted by|attn|attention|dear|ma[iî]tre|me\.|docteur|dr\.|au nom de|soussign[eé]e?|b[eé]n[eé]ficiaire|donateur|donataire|h[eé]ritier) ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}){1,3})\b/g,
    type: 'PERSON',
    score: 0.86,
  },
  // Organization / Employer / Bank / Notaire triggers (single space between tokens)
  {
    re: /\b(?:employed (?:by|at)|paid by|issued by|held at|account at|cabinet|soci[eé]t[eé]|[eé]tude de|banque|aupr[eè]s de la banque|compagnie) ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ0-9&.'’-]{1,28}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ0-9&][A-Za-zÀ-ÿ0-9&.'’-]{1,28}){0,4})\b/g,
    type: 'ORG',
    score: 0.84,
  },
  // Organization legal-entity suffixes ("Acme Switzerland GmbH", "UNITED PARCEL SERVICE INC", "Enviva Partners, LP", "Horizon Bio SAS")
  // Strictly single-space (` `) separated so prior table columns ("Mercer Daniel   ", "Payroll ACH   ") are never absorbed!
  {
    re: /\b([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ0-9&'’-]{1,24}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ0-9&][A-Za-zÀ-ÿ0-9&.'’-]{1,24}){0,4},? (?:Inc\.?|INC\.?|LLC\.?|LLP\.?|L\.?P\.?|Corp\.?|CORP\.?|Corporation|CORPORATION|Ltd\.?|LTD\.?|PLC|SASU?|SARL|EURL|SA|SCI|SCP|SELARL|GmbH|BV|AG))\b/g,
    type: 'ORG',
    score: 0.87,
  },
  // Prose residential address triggers ("residing at ...", "demeurant au ...")
  {
    re: /\b(?:residing at|located at|living at|demeurant(?: au| à)?|domicili[eé]e?(?: au| à)?|sis(?: au| à)?) (\d{1,5}[^\n.;]{6,65})/gi,
    type: 'ADDRESS',
    score: 0.85,
  },
];

export function runWindowedContextualNer(text: string): Match[] {
  // Skip boilerplate legal disclosure pages ("Notes/Legal Notes", clearing sub-custodian lists)
  if (/^(?:Notes\/Legal Notes|Codes)\b/.test(text.trim())) {
    return [];
  }

  const windows = splitTextIntoOverlappingWindows(text, 1200, 240);
  const rawMatches: Match[] = [];

  for (const win of windows) {
    for (const rule of CONTEXTUAL_SEQUENCE_RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(win.text)) !== null) {
        const captured = m[1].trim().replace(/[,.;:]+$/, '');
        if (captured.length < 3 || captured.includes('[[')) continue;
        // Skip boilerplate broker/regulator mastheads & legal sub-custodian paragraphs
        const ctxStart = Math.max(0, m.index - 100);
        const ctxEnd = Math.min(win.text.length, m.index + m[0].length + 100);
        const nearby = win.text.slice(ctxStart, ctxEnd);
        if (rule.type === 'ORG' && LEGAL_BOILERPLATE_SECTION_RE.test(nearby)) continue;
        if (rule.type === 'ORG' && /^(?:Form|Schedule|Line|Box|Part|Section|Item)\b/i.test(captured)) continue;
        // Skip traded stock/ETF security descriptions in Financial Instrument & Form 1099-B tables ("ALPHABET INC-CL C", "NVDA NVIDIA CORP", "MSFT MICROSOFT CORP")
        if (rule.type === 'ORG' && /^[A-Z0-9 &.-]+$/.test(captured)) {
          const lineStart = win.text.lastIndexOf('\n', m.index) + 1;
          const lineEndIdx = win.text.indexOf('\n', m.index + m[0].length);
          const sameLine = win.text.slice(lineStart, lineEndIdx < 0 ? win.text.length : lineEndIdx);
          const isTradeRow =
            /\b\d{2}\/\d{2}\/\d{2,4}\b/.test(sameLine) && /\$[\d,]+/.test(sameLine);
          if (
            isTradeRow ||
            /\b(?:Financial Instrument|NASDAQ|ARCA|NYSE|ETF|COMMON|CUSIP|Noncovered Securities|Description of property|1d Proceeds|Cost Basis)\b/.test(nearby)
          ) {
            continue;
          }
        }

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
