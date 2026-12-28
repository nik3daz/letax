import type { Match, TextUnit } from '../core/types';
import type { Detector } from './detector';

const SAFE_STRUCTURAL_WORDS = new Set([
  'form', 'forms', 'schedule', 'schedules', 'line', 'lines', 'box', 'boxes', 'page', 'pages',
  'part', 'parts', 'section', 'item', 'total', 'subtotal', 'amount', 'amounts', 'wages', 'tips',
  'other', 'compensation', 'federal', 'state', 'local', 'social', 'security', 'medicare',
  'withheld', 'tax', 'taxes', 'taxable', 'income', 'adjusted', 'gross', 'net', 'standard',
  'deduction', 'itemized', 'credit', 'credits', 'refund', 'owed', 'married', 'single', 'filing',
  'jointly', 'separately', 'head', 'household', 'spouse', 'taxpayer', 'dependent', 'dependents',
  'employer', 'employee', 'payer', 'recipient', 'preparer', 'internal', 'revenue', 'service',
  'department', 'treasury', 'united', 'states', 'direction', 'generale', 'finances', 'publiques',
  'republique', 'francaise', 'avis', 'imposition', 'impot', 'impots', 'revenu', 'revenus',
  'fiscal', 'reference', 'declarant', 'nombre', 'salaires', 'traitements', 'bulletin', 'paie',
  'releve', 'identite', 'bancaire', 'interest', 'dividends', 'qualified', 'ordinary', 'capital',
  'gain', 'loss', 'business', 'profit', 'rental', 'royalties', 'usd', 'eur', 'yes', 'no', 'oui', 'non',
  'date', 'year', 'birth', 'address', 'adresse', 'routing', 'account', 'iban', 'bic', 'siret', 'siren',
  'ssn', 'ein', 'itin', 'ptin', 'nir', 'checked', 'off',
]);

function normWord(w: string): string {
  return w
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');
}

/**
 * Paranoid Mode Detector (`DESIGN.md` §5 / M8):
 * High-caution opt-in pass that flags any multi-word proper-noun phrase or alphanumeric reference code
 * not on the structural tax-vocabulary allowlist, while leaving labels, amounts, and years visible.
 */
export const paranoidModeDetector: Detector = {
  name: 'paranoid:strict',
  detect(unit: TextUnit): Match[] {
    if (unit.kind === 'cell') return [];
    const text = unit.text;
    const out: Match[] = [];

    // 1. Any multi-word capitalized proper noun phrase separated by single spaces where words are not structural tax labels
    const properPhraseRe =
      /\b([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{2,}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{2,}){1,3})\b/g;
    let m: RegExpExecArray | null;
    while ((m = properPhraseRe.exec(text)) !== null) {
      const words = m[1].split(/\s+/);
      const nonSafe = words.filter((w) => !SAFE_STRUCTURAL_WORDS.has(normWord(w)));
      if (nonSafe.length === words.length) {
        out.push({
          start: m.index,
          end: m.index + m[1].length,
          type: 'PERSON',
          score: 0.65,
          detector: this.name,
        });
      }
    }

    // 2. Mixed letter+digit identifier tokens (>= 6 chars, containing both letters and >= 3 digits, excluding Box/Line codes)
    const codeRe = /\b(?=[A-Z0-9-]{6,24}\b)(?=[A-Z0-9-]*[A-Z])(?=(?:[A-Z0-9-]*\d){3})[A-Z0-9-]+\b/gi;
    while ((m = codeRe.exec(text)) !== null) {
      const tok = m[0];
      if (/^(?:1099|1040|2042|2044|2047|3916|8938|8621|3520|f\d+_)/i.test(tok)) continue;
      out.push({
        start: m.index,
        end: m.index + tok.length,
        type: 'ID_OTHER',
        score: 0.65,
        detector: this.name,
      });
    }

    return out;
  },
};
