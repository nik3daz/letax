import type { Match, PiiType } from '../core/types';
import { isKnownGivenName } from './gazetteer';
import type { TextWindow } from './ner';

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
  // Tax/retirement plans, regulatory acronyms & common form terms often misclassified by multilingual NER
  'keogh', 'ira', 'roth', 'sep', 'simple', '401k', '403b', '457b', 'hsa', 'msa', 'fsa', 'cobra', 'erisa',
  'fica', 'futa', 'suta', 'amt', 'qbi', 'ptp', 'reit', 'mlp', 'etf', 'sipc', 'finra', 'fdic', 'sec',
  'statutory', 'payroll', 'biweekly', 'unitholder', 'shareholder', 'partner', 'partnership', 'turbotax',
  'off', 'www', 'http', 'https', 'com', 'org', 'gov',
]);

/** Single words that multilingual NER frequently mistakes for CITY/LOC/ADDRESS on tax & banking forms. */
const NON_ADDRESS_SINGLE_WORDS = new Set([
  'enclosed', 'swift', 'central', 'sample', 'online', 'access', 'general', 'national', 'international',
  'standard', 'common', 'direct', 'private', 'public', 'current', 'prior', 'annual', 'monthly', 'weekly',
  'hourly', 'original', 'amended', 'supplemental', 'additional', 'consolidated', 'qualified', 'nonqualified',
  'deferred', 'important', 'notice', 'package', 'schedule', 'partners', 'investment', 'brokerage', 'transfer',
  'transferred', 'dividend', 'capital', 'retirement', 'pension', 'benefit', 'benefits', 'deduction',
  'deductions', 'credit', 'credits', 'refund', 'balance', 'payment', 'payments', 'deposit', 'checking',
  'savings', 'branch', 'bic', 'iban', 'rib', 'adresse', 'domicile', 'lieu', 'commune', 'departement',
  'département', 'region', 'région', 'centre', 'service', 'direction', 'republique', 'république',
  'imposition', 'declaration', 'déclaration', 'banque', 'compte', 'titulaire', 'identifiant', 'reference',
  'référence', 'entreprise', 'etablissement', 'établissement', 'cotisation', 'fonciere', 'foncière', 'essoc',
]);

const BOILERPLATE_HEADING_RE =
  /\b(?:partner'?s\s+instructions\s+for\s+schedule|instructions\s+for\s+(?:recipient|employee|payer|form|schedule)|general\s+instructions|specific\s+instructions|salary\s+statement\s+guide|frequently\s+asked\s+questions|terms\s+and\s+conditions|legal\s+notices?|notes\/legal\s+notes|renseignements\s+utiles|informations\s+compl[eé]mentaires|notice\s+explicative|pour\s+comprendre\s+votre\s+avis|explications\s+relatives|mentions\s+l[eé]gales|conditions\s+g[eé]n[eé]rales|comment\s+lire\s+votre)\b/i;

/**
 * Identify dense legal/instruction/guide pages where running slow in-browser ONNX NER adds 10-30s
 * of latency with zero real client PII (Layer 1+2 rules + cross-page propagation STILL run on every page!).
 * Never skips Page 0 (first page of a document).
 */
export function isLikelyBoilerplateInstructionPage(text: string, pageIndex?: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;

  // Always skip brokerage "Notes/Legal Notes" & "Codes" pages
  if (/^(?:Notes\/Legal Notes|Codes)\b/.test(trimmed)) return true;

  // Never skip Page 1 of any document (where primary taxpayer/recipient info lives)
  if (pageIndex === undefined || pageIndex === 0) return false;

  // Skip explicit instruction/guide pages on pages 2+ when text is dense prose
  const head = trimmed.slice(0, 450);
  if (trimmed.length >= 900 && BOILERPLATE_HEADING_RE.test(head)) return true;

  // Skip dense French tax-notice numbered footnote walls ("(13) Intercommunalité...", "(14) ...", 5+ numbered notes)
  if (trimmed.length >= 1500) {
    const numberedNotes = trimmed.match(/\(\d{1,2}\)\s+[A-ZÀ-ÿa-zà-ÿ]{3,}/g);
    if (numberedNotes && numberedNotes.length >= 5) return true;
  }

  // Skip broken-kerning guide pages (e.g. "S a l a r y  s t a t e m e n t  g u i d e") where >38% of tokens
  // are 1-2 character letter fragments and text is dense explanatory copy
  if (trimmed.length >= 900) {
    const words = trimmed.split(/\s+/);
    if (words.length >= 140) {
      let shortAlpha = 0;
      for (const w of words) {
        if (w.length <= 2 && /^[A-Za-zÀ-ÿ]+$/.test(w)) shortAlpha++;
      }
      if (shortAlpha / words.length >= 0.38) return true;
    }
  }

  return false;
}

/**
 * Split page text into overlapping ONNX windows bounded by BOTH character count and word count,
 * so normal prose runs ~40% fewer forward passes (1200 chars) while weird spaced-kerning PDFs
 * never exceed the transformer's 512-token context limit.
 */
export function splitTextIntoOnnxWindows(
  text: string,
  maxChars = 1200,
  maxWords = 200,
  overlapChars = 140,
  maxWindows = 6,
): TextWindow[] {
  if (!text.trim()) return [];

  const windows: TextWindow[] = [];
  let pos = 0;
  let idx = 0;

  while (pos < text.length && idx < maxWindows) {
    let end = Math.min(text.length, pos + maxChars);

    // Enforce maxWords ceiling within [pos, end) so spaced-kerning text stays safely under 512 subword tokens
    let wordCount = 0;
    let inWord = false;
    for (let i = pos; i < end; i++) {
      const isWs = /\s/.test(text[i]);
      if (!isWs && !inWord) {
        inWord = true;
        wordCount++;
        if (wordCount > maxWords) {
          end = i;
          break;
        }
      } else if (isWs) {
        inWord = false;
      }
    }

    if (end < text.length) {
      const ws = text.lastIndexOf(' ', end);
      if (ws > pos + Math.floor((end - pos) * 0.55)) {
        end = ws;
      }
    }

    windows.push({
      windowIndex: idx++,
      charOffset: pos,
      text: text.slice(pos, end),
    });

    if (end >= text.length) break;
    const minAdvance = Math.max(80, Math.floor((end - pos) * 0.6));
    let nextPos = Math.max(pos + minAdvance, end - overlapChars);
    const nextWs = text.indexOf(' ', nextPos);
    if (nextWs > pos && nextWs < end) {
      nextPos = nextWs + 1;
    }
    if (nextPos <= pos) nextPos = end;
    pos = nextPos;
  }

  return windows;
}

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

/** Basic format sanity gate per PII type so noisy multilingual ONNX emissions never leak garbage labels. */
function passesOnnxFormatSanity(type: PiiType, raw: string, score: number): boolean {
  const lower = raw.toLowerCase();
  const digitCount = (raw.match(/\d/g) ?? []).length;

  switch (type) {
    case 'EMAIL':
      // Must actually look like an email address (blocks "transferred", "www", "edwardjones")
      return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw);
    case 'SSN':
      // Must contain at least 4 digits (blocks "MS", "SS", etc.)
      return digitCount >= 4;
    case 'CARD':
      return digitCount >= 12;
    case 'ID_OTHER':
    case 'BANK_ACCOUNT':
      // Must contain at least 2 digits (blocks "OF", "OPR", "PKWY NE")
      if (digitCount < 2) return false;
      // Reject copyright notices ("© 2025 EDWARD D") and Month+Year dates ("DEC 2026", "MAY 2025")
      if (raw.includes('©') || /\bcopyright\b/i.test(raw)) return false;
      if (/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|janv|f[eé]vr|avr|juil|ao[uû]t|d[eé]c)[a-z]*\.?\s+(?:19|20)\d{2}$/i.test(raw)) {
        return false;
      }
      return true;
    case 'PHONE': {
      if (digitCount < 7) return false;
      // Reject US ZIP+4 shapes ("30328 - 0000", "75379-9060")
      if (/^\d{5}\s*-\s*\d{4}$/.test(raw)) return false;
      // Reject FR public tax helplines (including spaced "0 809 401 401" / "0 811 368 368") & US 1-800/877/888
      const compact = raw.replace(/[\s.-]/g, '');
      if (/^(?:(?:\+?33)?0?8(?:0\d|1[01])\d{6}|(?:\+?1)?8(?:00|77|88|66|55|44|33)\d{7})$/.test(compact)) {
        return false;
      }
      return true;
    }
    case 'ADDRESS': {
      if (NON_ADDRESS_SINGLE_WORDS.has(lower)) return false;
      const isSingleWordNoDigits = !/[\s\d]/.test(raw);
      if (isSingleWordNoDigits) {
        // Must be capitalized (drops lowercase "enclosed") and not a common given name (drops "Edward" from "Edward Jones")
        if (!/^[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ]/.test(raw)) return false;
        if (raw.length < 4) return false;
        if (isKnownGivenName(raw)) return false;
        if (score < 0.78) return false;
      }
      return true;
    }
    case 'PERSON': {
      if (/\d/.test(raw)) return false;
      // Require higher confidence for bare single-word PERSON guesses (drops noisy "Keogh" @ 0.75)
      const isSingleWord = !/\s/.test(raw);
      if (isSingleWord && (raw.length < 3 || score < 0.80)) return false;
      return true;
    }
    default:
      return true;
  }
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

    // Skip single-token common tax/form boilerplate words
    if (TAX_STOPWORDS.has(raw.toLowerCase())) continue;

    // Per-type format & sanity gate (blocks "transferred"/"www" EMAIL, "MS" SSN, "OF"/"PKWY NE" ID, "Enclosed"/"Swift"/"Edward" ADDRESS, low-score single-word PERSON)
    if (!passesOnnxFormatSanity(sp.piiType, raw, sp.score)) continue;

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
