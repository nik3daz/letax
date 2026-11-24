import type { Match, PiiType, TextUnit } from '../core/types';
import { hasNearbyKeyword } from './detector';

export interface ProtectedSpan {
  start: number;
  end: number;
  kind: 'amount' | 'year';
}

const AMOUNT_CONTEXT_RE =
  /\b(?:wages|tips|compensation|amount|total|subtotal|tax|withheld|withholding|federal|medicare|social\s+security\s+(?:wages|tax)|interest|dividends|income|adjusted\s+gross|deduction|credit|refund|balance|payment|salary|gross|net|montant|revenu|revenus|salaire|salaires|traitements|brut|imposable|imp[oô]t|pr[eé]l[eè]vement|cotisations|retenue|solde|versement|frais|d[eé]duction|1aj|1bj|1cj|2dc|2tr|box\s*\d+|usd|eur)\b|[$€]/i;

const EXPLICIT_CURRENCY_RE =
  /(?:[$€]\s*\(?-?\d{1,3}(?:[,.\s\u00a0]\d{3})*(?:[.,]\d{2})?\)?|-?\d{1,3}(?:[\s\u00a0.]\d{3})*(?:,\d{2})?\s*(?:€|EUR\b)|-?\d{1,3}(?:,\d{3})+(?:\.\d{2})?\s*(?:USD\b)?)/gi;

const CONTEXTUAL_DECIMAL_RE = /\b-?\d{1,3}(?:[,\s\u00a0]\d{3})*[.,]\d{2}\b/g;

const TAX_YEAR_CONTEXT_RE =
  /\b(?:tax\s+year|year|calendar\s+year|for\s+20\d{2}|ann[eé]e|revenus\s+(?:de\s+)?|avis\s+\d+|form\s+1040|w-2|1099)\b/i;

/**
 * High-specificity identifier types that ALWAYS beat amount classification on conflict
 * (DESIGN.md §5.8: "Redaction wins every conflict").
 */
export const HARD_ID_TYPES = new Set<PiiType>([
  'SSN',
  'ITIN',
  'EIN',
  'PTIN',
  'ROUTING',
  'BANK_ACCOUNT',
  'IBAN',
  'BIC',
  'CARD',
  'PHONE',
  'EMAIL',
  'URL',
  'IP',
  'DOB',
  'NIR',
  'FR_TAX_ID',
  'FR_AVIS_REF',
  'SIREN',
  'SIRET',
  'VAT',
  'DOC_REF',
]);

const ID_LABEL_RE =
  /\b(?:ssn|social\s+security\s+number|itin|ein|employer\s+id|ptin|routing|account\s*(?:no|number|#)|iban|bic|swift|nir|s[eé]curit[eé]\s+sociale|num[eé]ro\s+fiscal|n[°o]\s*fiscal|spi|r[eé]f[eé]rence\s+de\s+l'avis|siren|siret|zip|code\s+postal)\b/i;

export function findKeepVisibleSpans(unit: TextUnit): ProtectedSpan[] {
  const spans: ProtectedSpan[] = [];
  const text = unit.text;

  // 1. Explicit currency formatting ($85,000.00, 42 500,00 €, 1,234.56 USD)
  EXPLICIT_CURRENCY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPLICIT_CURRENCY_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!hasNearbyKeyword(unit, start, end, ID_LABEL_RE, 32, 12)) {
      spans.push({ start, end, kind: 'amount' });
    }
  }

  // 2. Contextual decimal amounts (85,000.00 or 42 500,00 near Wages / Montant / Box 1 / 1AJ)
  CONTEXTUAL_DECIMAL_RE.lastIndex = 0;
  while ((m = CONTEXTUAL_DECIMAL_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (
      hasNearbyKeyword(unit, start, end, AMOUNT_CONTEXT_RE, 60, 24) &&
      !hasNearbyKeyword(unit, start, end, ID_LABEL_RE, 36, 12)
    ) {
      spans.push({ start, end, kind: 'amount' });
    }
  }

  // 3. Standalone 4-digit tax years (2015..2035) in year context (and not part of a full DOB or hyphenated ID)
  const yearRe = /(?<![0-9/-])\b(20(?:1[5-9]|2\d|3[0-5]))\b(?![/-]\d)/g;
  while ((m = yearRe.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (hasNearbyKeyword(unit, start, end, TAX_YEAR_CONTEXT_RE, 48, 24)) {
      spans.push({ start, end, kind: 'year' });
    }
  }

  return spans;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return Math.max(aStart, bStart) < Math.min(aEnd, bEnd);
}

/**
 * Filter raw detector matches against keep-visible monetary amounts & tax years:
 * - Hard ID matches (SSN, EIN, NIR, IBAN, FR_TAX_ID, etc.) or matches next to an ID label ALWAYS win.
 * - Soft/generic matches that accidentally collide with a clear monetary amount or standalone tax year are dropped.
 */
export function filterAmountConflicts(unit: TextUnit, matches: Match[]): Match[] {
  const protectedSpans = findKeepVisibleSpans(unit);
  if (protectedSpans.length === 0) return matches;

  return matches.filter((m) => {
    if (HARD_ID_TYPES.has(m.type) && m.score >= 0.8) {
      return true;
    }
    if (hasNearbyKeyword(unit, m.start, m.end, ID_LABEL_RE, 40, 12)) {
      return true;
    }
    const hitsProtected = protectedSpans.some((p) => overlaps(m.start, m.end, p.start, p.end));
    return !hitsProtected;
  });
}
