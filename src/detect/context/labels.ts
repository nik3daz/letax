import type { Match, PiiType, TextUnit } from '../../core/types';
import type { Detector } from '../detector';

interface LabelRule {
  re: RegExp;
  type: PiiType;
}

const INLINE_LABEL_RULES: LabelRule[] = [
  {
    re: /(?:employer'?s?[ \t]+name|payer'?s?[ \t]+name|lender'?s?[ \t]+name|company[ \t]+name|bank[ \t]+name|nom[ \t]+de[ \t]+l['’]employeur|employeur|raison[ \t]+sociale|[eé]tablissement[ \t]+payeur|organisme)(?:[ \t]*:[ \t]*|[ \t]{3,})([^\n;|]{2,64})/gi,
    type: 'ORG',
  },
  {
    re: /(?:employee(?:'?s?[ \t]+name)?|taxpayer(?:'?s?[ \t]+name)?|your[ \t]+first[ \t]+name(?:[ \t]+and[ \t]+middle[ \t]+initial)?|last[ \t]+name|spouse(?:'?s?[ \t]+name)?|dependent(?:'?s?[ \t]+name)?|recipient(?:'?s?[ \t]+name)?|preparer(?:'?s?[ \t]+name)?|nom[ \t]+de[ \t]+naissance|nom[ \t]+d['’]usage|nom[ \t]+et[ \t]+pr[eé]nom(?:s)?|pr[eé]nom(?:s)?|nom[ \t]+du[ \t]+salari[eé]|d[eé]clarant[ \t]*[12]|contribuable|titulaire(?:[ \t]+du[ \t]+compte)?|(?<!(?:employer'?s?|payer'?s?|lender'?s?|company|bank|form|account|customer|security|file)[ \t]+)(?:\bnom|\bname))(?:[ \t]*:[ \t]*|[ \t]{3,})([^\n;|]{2,60})/gi,
    type: 'PERSON',
  },
  {
    re: /(?:home[ \t]+address|street[ \t]+address|mailing[ \t]+address|employer'?s?[ \t]+address|adresse(?:[ \t]+postale|[ \t]+du[ \t]+domicile)?|domicile)(?:[ \t]*:[ \t]*|[ \t]{3,})([^\n;|]{4,80})/gi,
    type: 'ADDRESS',
  },
];

const CONTEXT_FIELD_RULES: LabelRule[] = [
  { re: /(?:^|[^a-z])(?:ssn|social[_ -]?security)(?:$|[^a-z])/i, type: 'SSN' },
  { re: /(?:^|[^a-z])(?:ein|employer[_ -]?id|fein)(?:$|[^a-z])/i, type: 'EIN' },
  { re: /(?:^|[^a-z])(?:nir|securite[_ -]?sociale)(?:$|[^a-z])/i, type: 'NIR' },
  { re: /(?:^|[^a-z])(?:spi|numero[_ -]?fiscal|fiscal[_ -]?id)(?:$|[^a-z])/i, type: 'FR_TAX_ID' },
  { re: /(?:^|[^a-z])(?:iban)(?:$|[^a-z])/i, type: 'IBAN' },
  { re: /(?:^|[^a-z])(?:dob|birth|naissance)(?:$|[^a-z])/i, type: 'DOB' },
  { re: /(?:^|[^a-z])(?:employer|employeur|payer|company|raison[_ -]?sociale|entreprise)(?:$|[^a-z])/i, type: 'ORG' },
  {
    re: /(?:^|[^a-z])(?:taxpayer|spouse|dependent|employee|recipient|preparer|client[_ -]*name|first[_ -]*name|last[_ -]*name|full[_ -]*name|declarant|salarie|contribuable|nom|prenom|name)(?:$|[^a-z])/i,
    type: 'PERSON',
  },
  { re: /(?:^|[^a-z])(?:address|adresse|street|domicile)(?:$|[^a-z])/i, type: 'ADDRESS' },
  { re: /(?:^|[^a-z])(?:zip|postal|code[_ -]?postal)(?:$|[^a-z])/i, type: 'ZIP' },
  { re: /(?:^|[^a-z])(?:phone|tel|telephone|mobile)(?:$|[^a-z])/i, type: 'PHONE' },
  { re: /(?:^|[^a-z])(?:email|courriel|mail)(?:$|[^a-z])/i, type: 'EMAIL' },
];

const NON_NAME_STOPWORDS =
  /^(?:none|n\/a|na|tbd|yes|no|oui|non|both|neither|either|single|married|joint|head\s+of\s+household|widow|total|subtotal|montant|amount|wages|salary|salaire|currency|usd|eur|chf|gbp|cad|jpy|reference|notes?|comments?|status|type|date|year|sheet|worksheet|primary|secondary|taxpayer|spouse|dependent|employer|employee|client|french|american|english|impatriation|rental|loss|gross|net|profit|other|declarant\s*\d*|d[eé]clarant\s*\d*|contribuable|name|first\s+name|last\s+name|address|adresse|ssn|ein|itin|ptin|nir|iban|france|united\s+states|irs|direction\s+g[eé]n[eé]rale|imp[oô]ts|r[eé]publique\s+fran[cç]aise|avis\s+d['’]imp[oô]t|form\s+\d+|bulletin\s+de\s+paie)$/i;

const TAX_BOX_PREFIX_RE = /^(?:[1-8][A-Z]{1,3}|155[A-Z]?|204[247]|Box\s+\d+|Line\s+\d+|N\/A\s*[-–—])\b/i;

const TEMPLATE_OPTION_RE = /\((?:USD|EUR|CHF|GBP)\)|^(?:Yes|No|N\/A|Other|Both|French|American)\b/i;

const TEMPLATE_QUESTION_WORDS_RE =
  /\b(?:confirmed|saly|filing|status|dependents?|info|reference|checked?|updated?|complete|spelling|start\s+date|end\s+date|ownership|residency|amount|total|income|rental|gross|net|loss|profit|return|schedule|nombre\s+de|inclus|enfants|changement|landlord|prerempli|mentions?\s+express|canopy|finishing\s+when|years?\s+in)\b/i;

const DATE_LIKE_RE =
  /(?:\d{1,4}[/. -]\d{1,2}[/. -]\d{2,4}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|janv|f[eé]vr|avr|juil|ao[uû]t|d[eé]c)[a-z]*\b)/i;

function looksLikeCellPersonOrOrg(trimmed: string, type: PiiType): boolean {
  if (/[?:%/]/.test(trimmed)) return false;
  if (/\d/.test(trimmed) && type === 'PERSON') return false;
  if (TEMPLATE_QUESTION_WORDS_RE.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (type === 'PERSON' && words.length > 4) return false;
  if (type === 'ORG' && words.length > 6) return false;
  return true;
}

function looksLikeCellAddress(trimmed: string): boolean {
  if (trimmed.length < 8 || /[?<>]/.test(trimmed) || TEMPLATE_QUESTION_WORDS_RE.test(trimmed)) return false;
  if (/^(?:nom|name)\s+de\b/i.test(trimmed)) return false;
  if (/\b(?:form|sch|schedule|line|box|dsca|obligatoire)\b/i.test(trimmed)) return false;
  // Require either a 5-digit postal/ZIP, or street number + street word, or "City, ST" comma structure
  return (
    (/\b\d{1,5}\s+[A-Za-zÀ-ÿ]/.test(trimmed) && /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|rue|avenue|bd|all[eé]e|impasse|chemin|place)\b/i.test(trimmed)) ||
    /,\s*[A-Z]{2}\b/.test(trimmed) ||
    /\b\d{5}\b/.test(trimmed)
  );
}

const TRAILING_COLUMN_SPLIT_RE =
  /\s{3,}|\s+(?=(?:SSN|EIN|ITIN|PTIN|DOB|Date|Wages|Box\s+\d|N[°o]\s*(?:fiscal|SS|sécurité)|SIRET|SIREN|IBAN|Montant)\b)/i;

function cleanCapturedValue(raw: string): string {
  const firstCol = raw.split(TRAILING_COLUMN_SPLIT_RE)[0] ?? raw;
  return firstCol.trim().replace(/[,.;:]+$/, '').trim();
}

export const labelContextDetector: Detector = {
  name: 'context:labels',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Form widget / spreadsheet cell context matching
    if ((unit.kind === 'form' || unit.kind === 'cell') && unit.context) {
      const trimmed = text.trim();
      const isCurrencyCode = /^[A-Z]{3}$/.test(trimmed);
      const isTaxBoxHeading = TAX_BOX_PREFIX_RE.test(trimmed) || TEMPLATE_OPTION_RE.test(trimmed);
      if (
        trimmed.length >= 2 &&
        !isCurrencyCode &&
        !isTaxBoxHeading &&
        !NON_NAME_STOPWORDS.test(trimmed) &&
        !/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(trimmed)
      ) {
        for (const rule of CONTEXT_FIELD_RULES) {
          if (rule.re.test(unit.context)) {
            if (rule.type === 'DOB' && !DATE_LIKE_RE.test(trimmed)) continue;
            if (unit.kind === 'cell' && (rule.type === 'PERSON' || rule.type === 'ORG')) {
              if (!looksLikeCellPersonOrOrg(trimmed, rule.type)) continue;
              // In spreadsheets, bare "Declarant 1" / "Taxpayer" / "Spouse" column headers mean ownership,
              // not that every cell in the column is a name. Require an explicit name/company label in cell context.
              if (
                rule.type === 'PERSON' &&
                !/(?:^|[^a-z])(?:name|nom|pr[eé]nom|beneficiary|payee|landlord)(?:$|[^a-z])/i.test(unit.context)
              ) {
                continue;
              }
            }
            if (unit.kind === 'cell' && rule.type === 'ADDRESS') {
              if (!looksLikeCellAddress(trimmed)) continue;
            }
            if (
              ['SSN', 'EIN', 'NIR', 'FR_TAX_ID', 'ZIP', 'PHONE'].includes(rule.type) &&
              (!/\d{4}/.test(trimmed) || /^\d+\.\d+$/.test(trimmed))
            ) {
              continue;
            }
            const start = text.indexOf(trimmed);
            out.push({
              start,
              end: start + trimmed.length,
              type: rule.type,
              score: 0.91,
              detector: this.name,
            });
            break;
          }
        }
      } else if (trimmed.length >= 4 && /\d{4}/.test(trimmed) && !/^\d+\.\d+$/.test(trimmed)) {
        // ID fields can be pure digits (SSN, ZIP, NIR, SPI)
        for (const rule of CONTEXT_FIELD_RULES) {
          if (
            ['SSN', 'EIN', 'NIR', 'FR_TAX_ID', 'ZIP', 'PHONE'].includes(rule.type) &&
            rule.re.test(unit.context)
          ) {
            const start = text.indexOf(trimmed);
            out.push({ start, end: start + trimmed.length, type: rule.type, score: 0.92, detector: this.name });
            break;
          }
        }
      }
    }

    // 2. Inline "Label: Value" on page lines
    for (const rule of INLINE_LABEL_RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(text)) !== null) {
        const cleaned = cleanCapturedValue(m[1]);
        if (cleaned.length < 2 || NON_NAME_STOPWORDS.test(cleaned)) continue;
        if (rule.type === 'PERSON' && (/\d/.test(cleaned) || /\b(?:iban|amount|prior|current|code|symbol)\b/i.test(cleaned))) {
          continue;
        }
        if (cleaned.includes('[[') || cleaned.includes('«REDACTED»')) continue;
        if (/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(cleaned)) continue;
        const relIdx = m[0].indexOf(cleaned);
        if (relIdx < 0) continue;
        const start = m.index + relIdx;
        out.push({ start, end: start + cleaned.length, type: rule.type, score: 0.89, detector: this.name });
      }
    }

    // 3. Civility + Person Name ("M. Jean Dupont", "Mme Claire Martin", "M OU MME DUPONT JEAN", "Mr. John Smith")
    const civilityRe =
      /\b(?:M\.\s+ou\s+Mme|M\s+OU\s+MME|Monsieur\s+ou\s+Madame|M\.|Mme\.?|Mlle\.?|Monsieur|Madame|Mr\.|Mrs\.|Ms\.)\s+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]+(?:\s+[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]+){1,3})\b/g;
    let cm: RegExpExecArray | null;
    while ((cm = civilityRe.exec(text)) !== null) {
      const namePart = cleanCapturedValue(cm[1]);
      if (namePart.length < 3 || NON_NAME_STOPWORDS.test(namePart)) continue;
      const nameStart = cm.index + cm[0].indexOf(namePart);
      out.push({
        start: nameStart,
        end: nameStart + namePart.length,
        type: 'PERSON',
        score: 0.9,
        detector: 'context:civility',
      });
    }

    // 4. Letter window address-block heuristic (page 0 recipient block above a street address line)
    if (unit.kind === 'page' && (unit.page ?? 0) === 0) {
      const lines = text.split('\n');
      let offset = 0;
      const lineSpans: Array<{ lineText: string; start: number; end: number }> = [];
      for (const ln of lines) {
        lineSpans.push({ lineText: ln, start: offset, end: offset + ln.length });
        offset += ln.length + 1;
      }

      const streetLineRe =
        /^\s*\d{1,5}(?:\s*(?:bis|ter))?\s+(?:[A-Za-z0-9.'-]+\s+){0,3}(?:rue|avenue|av\.|boulevard|bd|all[eé]e|impasse|chemin|route|place|street|st\.?|ave\.?|road|rd\.?|blvd\.?|drive|dr\.?|lane|ln\.?)\b/i;

      for (let i = 1; i < Math.min(lineSpans.length, 18); i++) {
        if (!streetLineRe.test(lineSpans[i].lineText)) continue;
        const prev = lineSpans[i - 1];
        const candidate = prev.lineText.trim();
        if (
          candidate.length >= 4 &&
          candidate.length <= 48 &&
          !/\d/.test(candidate) &&
          !candidate.includes(':') &&
          !NON_NAME_STOPWORDS.test(candidate) &&
          !/\b(?:form|internal\s+revenue|department|treasury|direction|imp[oô]ts|r[eé]publique|centre\s+des\s+finances|avis|w-2|1040|1099)\b/i.test(
            candidate,
          ) &&
          /^[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’ .-]+$/.test(candidate) &&
          candidate.includes(' ')
        ) {
          const trimStart = prev.start + prev.lineText.indexOf(candidate);
          out.push({
            start: trimStart,
            end: trimStart + candidate.length,
            type: 'PERSON',
            score: 0.85,
            detector: 'context:address-window',
          });
        }
      }
    }

    return out;
  },
};
