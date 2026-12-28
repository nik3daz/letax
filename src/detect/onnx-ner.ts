import type { Match, PiiType } from '../core/types';

export interface RawOnnxTokenPrediction {
  entity?: string;
  entity_group?: string;
  score: number;
  index?: number;
  word: string;
  start?: number | null;
  end?: number | null;
}

const IGNORED_BASE_LABELS = new Set(['O', 'DATE', 'TIME', 'AGE', 'GENDER', 'SEX', 'TITLE']);

const LABEL_TO_PII_TYPE: Record<string, PiiType> = {
  GIVENNAME: 'PERSON',
  SURNAME: 'PERSON',
  PER: 'PERSON',
  PERSON: 'PERSON',
  ORG: 'ORG',
  ORGANIZATION: 'ORG',
  COMPANY: 'ORG',
  STREET: 'ADDRESS',
  BUILDINGNUM: 'ADDRESS',
  CITY: 'ADDRESS',
  LOC: 'ADDRESS',
  LOCATION: 'ADDRESS',
  ADDRESS: 'ADDRESS',
  ZIPCODE: 'ZIP',
  EMAIL: 'EMAIL',
  TELEPHONENUM: 'PHONE',
  PHONE: 'PHONE',
  SOCIALNUM: 'SSN',
  TAXNUM: 'ID_OTHER',
  IDCARDNUM: 'ID_OTHER',
  PASSPORTNUM: 'ID_OTHER',
  DRIVERLICENSENUM: 'ID_OTHER',
  ACCOUNTNUM: 'BANK_ACCOUNT',
  CREDITCARDNUMBER: 'CARD',
};

const TAX_STOPWORDS = new Set([
  'total', 'subtotal', 'amount', 'wages', 'salary', 'tax', 'income', 'proceeds', 'basis', 'gain', 'loss',
  'dividends', 'interest', 'net', 'gross', 'brut', 'impot', 'impots', 'revenu', 'revenus', 'salaire',
  'montant', 'solde', 'plafond', 'abattement', 'box', 'line', 'page', 'form', 'copy', 'payer', 'recipient',
  'employee', 'employer', 'taxpayer', 'spouse', 'account', 'number', 'date', 'year', 'period', 'usd', 'eur',
  'chf', 'gbp', 'france', 'united states', 'switzerland', 'summary', 'statement', 'transfers', 'quantity',
  'symbol', 'cusip', 'covered', 'noncovered', 'securities', 'federal', 'state', 'withheld', 'social security',
  'medicare', 'bulletin', 'paie', 'avis', 'cotisations', 'retraite', 'chomage', 'sante', 'famille', 'cadre',
  'non', 'oui', 'yes', 'no', 'na', 'n/a', 'bat', 'na bat na', 'part', 'total long term',
]);

/**
 * Guard: never allow ONNX NER to redact standalone financial amounts, percentages, quantities,
 * dates, or bare numbers (preserves 100% of tax numbers!).
 */
function looksLikeProtectedNumberOrAmount(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  // Pure currency / decimal / signed integer / percentage ("$8,698.37", "43,491.84", "10,37 €", "-1.62", "12.57%")
  if (/^[$€£]?\s*[+-]?\d[\d,.\s'/-]*[%$€£-]?$/.test(s)) return true;
  // Trailing currency code ("18,437.65 CHF", "10.15 EUR")
  if (/^[+-]?\d[\d,.\s']*\s*(?:USD|EUR|CHF|GBP|CAD|JPY)$/i.test(s)) return true;
  // ISO or slash date ("2025-09-03", "11/15/17", "05/07/2024")
  if (/^\d{1,4}[/-]\d{1,2}[/-]\d{2,4}$/.test(s)) return true;
  return false;
}

interface RawSpan {
  start: number;
  end: number;
  baseLabel: string;
  piiType: PiiType;
  score: number;
}

function parseBioTag(rawTag: string): { prefix: 'B' | 'I' | 'O'; base: string } {
  const upper = rawTag.trim().toUpperCase();
  if (!upper || upper === 'O') return { prefix: 'O', base: 'O' };
  if (upper.startsWith('B-')) return { prefix: 'B', base: upper.slice(2) };
  if (upper.startsWith('I-')) return { prefix: 'I', base: upper.slice(2) };
  return { prefix: 'B', base: upper };
}

/**
 * Convert raw `@huggingface/transformers` token-classification predictions on a single text window
 * into exact character-offset `Match[]` in the parent `TextUnit`, merging multi-word person names
 * (`GIVENNAME` + `SURNAME`) and street/city addresses (`BUILDINGNUM` + `STREET`, `ZIPCODE` + `CITY`)
 * while strictly protecting financial numbers, dates, and tax boilerplate.
 */
export function mapOnnxTokenPredictionsToMatches(
  windowText: string,
  predictions: RawOnnxTokenPrediction[],
  windowCharOffset = 0,
  minScore = 0.68,
): Match[] {
  if (!windowText || predictions.length === 0) return [];

  // 1. Align each predicted token back to exact [start, end) character offsets inside `windowText`
  const aligned: Array<{ start: number; end: number; prefix: 'B' | 'I'; base: string; score: number }> = [];
  let cursor = 0;

  for (const pred of predictions) {
    const rawTag = pred.entity ?? pred.entity_group ?? 'O';
    const { prefix, base } = parseBioTag(rawTag);
    if (prefix === 'O' || IGNORED_BASE_LABELS.has(base)) continue;
    if (!LABEL_TO_PII_TYPE[base]) continue;

    let start = typeof pred.start === 'number' && pred.start >= 0 ? pred.start : -1;
    let end = typeof pred.end === 'number' && pred.end > start ? pred.end : -1;

    if (start < 0 || end <= start || end > windowText.length) {
      // Fallback cursor alignment for SentencePiece (`▁word`) or WordPiece (`##word`) tokens
      const cleanPiece = pred.word.replace(/^(?:▁|##)/, '').trim();
      if (!cleanPiece) continue;
      let idx = windowText.indexOf(cleanPiece, cursor);
      if (idx < 0) {
        // Case-insensitive search within a small forward window
        const slice = windowText.slice(cursor, cursor + 160).toLowerCase();
        const rel = slice.indexOf(cleanPiece.toLowerCase());
        if (rel >= 0) idx = cursor + rel;
      }
      if (idx < 0) continue;
      start = idx;
      end = idx + cleanPiece.length;
    }

    if (end > cursor) cursor = end;
    aligned.push({ start, end, prefix, base, score: pred.score });
  }

  if (aligned.length === 0) return [];

  // 2. Group consecutive BIO tokens of the same base label into contiguous spans
  const spans: RawSpan[] = [];
  for (const tok of aligned) {
    const prev = spans[spans.length - 1];
    const gap = prev ? windowText.slice(prev.end, tok.start) : '';
    const canJoinSame =
      prev &&
      prev.baseLabel === tok.base &&
      tok.start >= prev.end &&
      tok.start - prev.end <= 2 &&
      !/[\r\n]/.test(gap) &&
      !/ {2,}/.test(gap) &&
      (tok.prefix === 'I' || gap === '' || gap === '-' || gap === "'" || gap === '’');

    if (canJoinSame) {
      prev.end = Math.max(prev.end, tok.end);
      prev.score = Math.max(prev.score, tok.score);
    } else {
      spans.push({
        start: tok.start,
        end: tok.end,
        baseLabel: tok.base,
        piiType: LABEL_TO_PII_TYPE[tok.base],
        score: tok.score,
      });
    }
  }

  // 3. Merge adjacent complementary PII tokens on the SAME single-spaced column segment:
  //    - GIVENNAME + SURNAME / SURNAME + GIVENNAME -> single PERSON
  //    - BUILDINGNUM + STREET / STREET + BUILDINGNUM -> single ADDRESS
  //    - ZIPCODE + CITY / CITY + ZIPCODE -> single ADDRESS
  const merged: RawSpan[] = [];
  for (const sp of spans) {
    const prev = merged[merged.length - 1];
    if (prev && sp.start >= prev.end) {
      const gap = windowText.slice(prev.end, sp.start);
      const isTightInlineGap = gap.length <= 2 && /^[ ,.'’/-]*$/.test(gap) && !/ {2,}/.test(gap);

      const isPersonPair = isTightInlineGap && prev.piiType === 'PERSON' && sp.piiType === 'PERSON';
      const isAddressPair =
        isTightInlineGap &&
        ((prev.piiType === 'ADDRESS' && (sp.piiType === 'ADDRESS' || sp.piiType === 'ZIP')) ||
          (prev.piiType === 'ZIP' && sp.piiType === 'ADDRESS'));

      if (isPersonPair || isAddressPair) {
        prev.end = sp.end;
        prev.piiType = isPersonPair ? 'PERSON' : 'ADDRESS';
        prev.baseLabel = isPersonPair ? 'PERSON' : 'ADDRESS';
        prev.score = Math.max(prev.score, sp.score);
        continue;
      }
    }
    merged.push({ ...sp });
  }

  // 4. Filter out standalone ZIPs, numeric/currency amounts, multi-column spans, and boilerplate stopwords
  const out: Match[] = [];
  for (const sp of merged) {
    if (sp.score < minScore) continue;

    // Expand to full word boundaries if subword clipping stopped mid-word
    let start = sp.start;
    let end = sp.end;
    while (start > 0 && /[A-Za-zÀ-ÿ0-9]/.test(windowText[start - 1])) start--;
    while (end < windowText.length && /[A-Za-zÀ-ÿ0-9]/.test(windowText[end])) end++;

    // Trim surrounding punctuation
    while (start < end && /[\s,.;:()[\]«»"']/.test(windowText[start])) start++;
    while (end > start && /[\s,.;:()[\]«»"']/.test(windowText[end - 1])) end--;

    const raw = windowText.slice(start, end);
    if (raw.length < 2) continue;
    // Never bridge multi-column gaps or newlines
    if (/[\r\n]| {2,}/.test(raw)) continue;

    // Standalone BUILDINGNUM ("25") or standalone ZIPCODE ("38509") without street/city is too risky on tax forms!
    if (sp.baseLabel === 'BUILDINGNUM' || sp.baseLabel === 'ZIPCODE' || sp.piiType === 'ZIP') continue;

    // Never touch standalone financial amounts, decimals, dates, or percentages
    if (looksLikeProtectedNumberOrAmount(raw)) continue;

    // Never redact toll-free tax/broker helplines
    if (sp.piiType === 'PHONE' && /^(?:080\d|1[- ]?8(?:00|77|88|66|55|44|33))\b/.test(raw)) continue;

    // Skip single-token common tax/form boilerplate words
    if (TAX_STOPWORDS.has(raw.toLowerCase())) continue;
    if (sp.piiType === 'PERSON' && /\d/.test(raw)) continue;

    // Keep ONNX NER score capped at 0.87 so deterministic checksum IDs (0.95-0.99) always win type ties
    out.push({
      start: windowCharOffset + start,
      end: windowCharOffset + end,
      type: sp.piiType,
      score: Math.min(0.87, Math.max(0.75, sp.score)),
      detector: 'ner:onnx-pii',
    });
  }

  return out;
}
