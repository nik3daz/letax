import type { Detection, Match, PiiType, TextUnit } from '../core/types';
import { escapeRegExp, uid } from '../core/util';
import { HARD_ID_TYPES } from './amounts';

export interface SeedPiiEntry {
  value: string;
  type: PiiType;
  variants?: string[];
  detector?: string;
}

const PROPAGATION_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'form', 'page', 'line', 'box', 'code', 'date', 'year', 'name',
  'number', 'numbers', 'identification', 'account', 'payer', 'recipient', 'taxpayer', 'employee', 'employer',
  'plan', 'cusip', 'summary', 'statement', 'document', 'information', 'copy', 'instructions',
  'total', 'amount', 'wages', 'tips', 'tax', 'income', 'federal', 'state', 'city', 'street', 'avenue',
  'single', 'married', 'joint', 'filing', 'status', 'france', 'paris', 'united', 'states', 'avis',
  'impot', 'impots', 'revenu', 'revenus', 'salaire', 'salaires', 'montant', 'brut', 'net', 'monsieur',
  'madame', 'declarant', 'employeur', 'adresse', 'banque', 'compte', 'numero', 'statutory', 'payroll',
  'branch', 'relationship', 'assignment', 'position',
]);

/** Generate name & ID surface variants for document-wide propagation. */
export function generateVariants(value: string, type: PiiType): string[] {
  const trimmed = value.trim();
  if (trimmed.length < 3) return [];
  const variants = new Set<string>([trimmed]);

  if (type === 'PERSON') {
    // Strip leading civilities if included (including French dotless "M DUPONT JEAN")
    const bare = trimmed.replace(/^(?:M\.?|Mme\.?|Mlle\.?|Mr\.|Mrs\.|Ms\.)\s+/i, '').trim();
    if (bare.length >= 3) variants.add(bare);
    const parts = bare.split(/[\s,]+/).filter((p) => p.length >= 2);
    if (parts.length >= 2) {
      const first = parts[0];
      const last = parts[parts.length - 1];
      variants.add(`${last} ${first}`);
      variants.add(`${last}, ${first}`);
      variants.add(`${first[0]}. ${last}`);
      if (parts.length >= 3) {
        // Handle "LAST FIRST MIDDLE" <-> "FIRST LAST" (common on French payslips)
        variants.add(`${parts[1]} ${parts[0]}`);
        variants.add(`${parts[0]} ${parts[1]}`);
      }
      // Individual surname/given-name tokens >= 4 chars (excluding stopwords)
      for (const p of parts) {
        if (p.length >= 4 && !PROPAGATION_STOPWORDS.has(p.toLowerCase())) {
          variants.add(p);
        }
      }
    }
  } else if (
    type === 'SSN' ||
    type === 'ITIN' ||
    type === 'EIN' ||
    type === 'NIR' ||
    type === 'FR_TAX_ID' ||
    type === 'SIRET' ||
    type === 'SIREN' ||
    type === 'IBAN' ||
    type === 'BANK_ACCOUNT' ||
    type === 'ROUTING'
  ) {
    const compact = trimmed.replace(/[\s.-]/g, '');
    if (compact.length >= 6) {
      variants.add(compact);
    }
    if ((type === 'SSN' || type === 'ITIN') && /^\d{9}$/.test(compact)) {
      variants.add(`${compact.slice(0, 3)}-${compact.slice(3, 5)}-${compact.slice(5)}`);
      variants.add(`${compact.slice(0, 3)} ${compact.slice(3, 5)} ${compact.slice(5)}`);
      const last4 = compact.slice(5);
      variants.add(`XXX-XX-${last4}`);
      variants.add(`***-**-${last4}`);
    }
    if (type === 'EIN' && /^\d{9}$/.test(compact)) {
      variants.add(`${compact.slice(0, 2)}-${compact.slice(2)}`);
    }
    if (type === 'IBAN' && compact.length >= 15) {
      variants.add(compact.replace(/(.{4})/g, '$1 ').trim());
    }
  }

  return [...variants].filter((v) => v.length >= 3 && !PROPAGATION_STOPWORDS.has(v.toLowerCase()));
}

function levenshteinAtMost1(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      edits++;
      if (edits > 1) return false;
      if (la > lb) i++;
      else if (lb > la) j++;
      else {
        i++;
        j++;
      }
    }
  }
  if (i < la || j < lb) edits++;
  return edits <= 1;
}

export function buildPropagationMatches(
  units: TextUnit[],
  existingByUnit: Map<string, Match[]>,
  extraSeeds: SeedPiiEntry[] = [],
): Map<string, Match[]> {
  const seeds: Array<{ variant: string; type: PiiType; detector: string }> = [];
  const seenVariant = new Set<string>();

  const registerSeed = (val: string, type: PiiType, detector: string, customVariants?: string[]) => {
    const allVars = [...generateVariants(val, type), ...(customVariants ?? [])];
    for (const v of allVars) {
      const key = `${type}:${v.toLowerCase()}`;
      if (seenVariant.has(key)) continue;
      if (v.length < 4 && !HARD_ID_TYPES.has(type)) continue;
      seenVariant.add(key);
      seeds.push({ variant: v, type, detector });
    }
  };

  for (const s of extraSeeds) {
    registerSeed(s.value, s.type, s.detector ?? 'vault:seed', s.variants);
  }

  for (const unit of units) {
    const matches = existingByUnit.get(unit.id) ?? [];
    for (const m of matches) {
      // Never propagate bare 5-digit ZIP/postal codes across a document — they collide with income/RFR amounts!
      if (m.type === 'ZIP') continue;
      if (m.score >= 0.75) {
        registerSeed(unit.text.slice(m.start, m.end), m.type, 'propagate');
      }
    }
  }

  // Sort longer variants first so full names match before single surnames
  seeds.sort((a, b) => b.variant.length - a.variant.length);

  const propagated = new Map<string, Match[]>();

  for (const unit of units) {
    const unitOut: Match[] = [];
    const text = unit.text;

    for (const seed of seeds) {
      const escaped = escapeRegExp(seed.variant);
      const startsAlnum = /^[A-Za-zÀ-ÿ0-9]/.test(seed.variant);
      const endsAlnum = /[A-Za-zÀ-ÿ0-9]$/.test(seed.variant);
      const prefix = startsAlnum ? '(?<![A-Za-zÀ-ÿ0-9])' : '';
      const suffix = endsAlnum ? '(?![A-Za-zÀ-ÿ0-9])' : '';
      const re = new RegExp(`${prefix}${escaped}${suffix}`, 'gi');

      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        // For single-word PERSON variants, require capitalized surface form unless full uppercase
        if (seed.type === 'PERSON' && !seed.variant.includes(' ')) {
          const surface = m[0];
          if (!/^[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ]/.test(surface)) continue;
        }
        unitOut.push({
          start: m.index,
          end: m.index + m[0].length,
          type: seed.type,
          score: seed.detector.startsWith('vault') ? 0.98 : 0.82,
          detector: seed.detector,
        });
      }
    }

    // Bounded fuzzy match (edit distance <= 1) on OCR tokens >= 7 chars for PERSON / ORG / IDs
    const hasOcrTokens = unit.tokens.some((t) => t.source === 'ocr');
    if (hasOcrTokens && seeds.length > 0) {
      const wordRe = /[A-Za-zÀ-ÿ0-9-]{7,}/g;
      let wm: RegExpExecArray | null;
      while ((wm = wordRe.exec(text)) !== null) {
        const wLower = wm[0].toLowerCase();
        for (const seed of seeds) {
          if (seed.variant.includes(' ') || seed.variant.length < 7) continue;
          const sLower = seed.variant.toLowerCase();
          if (wLower !== sLower && levenshteinAtMost1(wLower, sLower)) {
            unitOut.push({
              start: wm.index,
              end: wm.index + wm[0].length,
              type: seed.type,
              score: 0.78,
              detector: `${seed.detector}:fuzzy`,
            });
            break;
          }
        }
      }
    }

    if (unitOut.length > 0) {
      propagated.set(unit.id, unitOut);
    }
  }

  return propagated;
}

export function mergeUnitMatches(unit: TextUnit, matches: Match[]): Detection[] {
  if (matches.length === 0) return [];

  const typePriority = (t: PiiType): number => {
    if (HARD_ID_TYPES.has(t)) return 3;
    if (t === 'ADDRESS' || t === 'ZIP') return 2;
    return 1;
  };

  // Sort by start asc, priority desc, length desc, score desc
  const sorted = [...matches].sort(
    (a, b) =>
      a.start - b.start ||
      typePriority(b.type) - typePriority(a.type) ||
      b.end - b.start - (a.end - a.start) ||
      b.score - a.score,
  );

  const clusters: Array<{
    start: number;
    end: number;
    type: PiiType;
    score: number;
    detector: string;
    detectors: Set<string>;
  }> = [];

  for (const m of sorted) {
    if (m.end <= m.start) continue;
    const prev = clusters[clusters.length - 1];
    if (!prev || m.start >= prev.end) {
      clusters.push({
        start: m.start,
        end: m.end,
        type: m.type,
        score: m.score,
        detector: m.detector,
        detectors: new Set([m.detector]),
      });
      continue;
    }

    const prevPrio = typePriority(prev.type);
    const currPrio = typePriority(m.type);
    if (currPrio > prevPrio && m.start > prev.start + 2) {
      // Trim the lower-priority prefix before the higher-priority ID and keep both separate
      const prefixSlice = unit.text.slice(prev.start, m.start).replace(/[\s:;,.-]+$/, '');
      if (prefixSlice.length >= 2) {
        prev.end = prev.start + prefixSlice.length;
        clusters.push({
          start: m.start,
          end: m.end,
          type: m.type,
          score: m.score,
          detector: m.detector,
          detectors: new Set([m.detector]),
        });
        continue;
      }
    }
    prev.detectors.add(m.detector);
    if (currPrio > prevPrio || (currPrio === prevPrio && m.score > prev.score && m.end - m.start >= prev.end - prev.start)) {
      prev.type = m.type;
      prev.score = Math.max(prev.score, m.score);
      prev.detector = m.detector;
      prev.start = Math.min(prev.start, m.start);
      prev.end = Math.max(prev.end, m.end);
    } else {
      prev.score = Math.max(prev.score, m.score);
      if (prev.type === m.type || (prev.type === 'ADDRESS' && m.type === 'ZIP')) {
        prev.end = Math.max(prev.end, m.end);
      }
    }
  }

  return clusters.map((c) => ({
    id: uid('det_'),
    unitId: unit.id,
    docId: unit.docId,
    start: c.start,
    end: c.end,
    text: unit.text.slice(c.start, c.end),
    type: c.type,
    score: c.score,
    detector: c.detector,
    detectors: [...c.detectors],
    status: 'accepted',
  }));
}
