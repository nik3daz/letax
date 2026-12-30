import type { Match, PiiType, TextUnit } from '../../core/types';
import type { Detector } from '../detector';
import { US_STATE_CODES } from '../rules/us';

interface LabelRule {
  re: RegExp;
  type: PiiType;
}

const INLINE_LABEL_RULES: LabelRule[] = [
  {
    // Multi-word ORG labels allow colon OR 3-space table columns; bare "employeur" / "organisme" require explicit colon
    // so payroll table headers ("EMPLOYEUR   INFORMATIONS JOURNALIERES") and rows ("DUES PAR L'EMPLOYEUR   24701") never false-fire!
    re: /(?:(?:employer'?s?[ \t]+name|payer'?s?[ \t]+name|lender'?s?[ \t]+name|company[ \t]+name|bank[ \t]+name|nom[ \t]+de[ \t]+l['’]employeur|raison[ \t]+sociale|[eé]tablissement[ \t]+payeur)(?:[ \t]*:[ \t]*|[ \t]{3,})|\b(?:employeur|organisme)[ \t]*:[ \t]*)([^\n;|]{2,64})/gi,
    type: 'ORG',
  },
  {
    re: /(?:(?:employee'?s?[ \t]+name|taxpayer'?s?[ \t]+name|your[ \t]+first[ \t]+name(?:[ \t]+and[ \t]+middle[ \t]+initial)?|last[ \t]+name|spouse'?s?[ \t]+name|dependent'?s?[ \t]+name|recipient'?s?[ \t]+name|preparer'?s?[ \t]+name|account[ \t]+holder|financial[ \t]+(?:advisor|consultant)|nom[ \t]+de[ \t]+naissance|nom[ \t]+d['’]usage|nom[ \t]+et[ \t]+pr[eé]nom(?:s)?|pr[eé]nom(?:s)?|nom[ \t]+du[ \t]+salari[eé]|d[eé]clarant[ \t]*[12]|contribuable|titulaire(?:\(s\)|s)?(?:[ \t]+du[ \t]+compte)?|(?<!(?:employer'?s?|payer'?s?|lender'?s?|company|bank|branch|form|account|customer|security|file|state|country|plan|street|city|unit|basis)[ \t]+)(?:\bnom|\bname))(?:[ \t]*:[ \t]*|[ \t]{3,})|(?<!statutory[ \t]+)\b(?:employee|taxpayer|spouse|dependent|recipient|preparer)[ \t]*:[ \t]*)([^\n;|]{2,60})/gi,
    type: 'PERSON',
  },
  {
    re: /(?:home[ \t]+address|street[ \t]+address|mailing[ \t]+address|employer'?s?[ \t]+address|adresse(?:[ \t]+postale|[ \t]+du[ \t]+domicile)?|domicile)(?:[ \t]*:[ \t]*|[ \t]{3,})([^\n;|]{4,80})/gi,
    type: 'ADDRESS',
  },
];

const CONTEXT_FIELD_RULES: LabelRule[] = [
  { re: /(?:^|[^a-z])(?:ptin)(?:$|[^a-z])/i, type: 'PTIN' },
  { re: /(?:^|[^a-z])(?:ssn|social[_ -]?security)(?:$|[^a-z])/i, type: 'SSN' },
  { re: /(?:^|[^a-z])(?:ein|employer[_ -]?id|fein)(?:$|[^a-z])/i, type: 'EIN' },
  { re: /(?:^|[^a-z])(?:routing)(?:$|[^a-z])/i, type: 'ROUTING' },
  { re: /(?:^|[^a-z])(?:account[_ -]?no|account[_ -]?num)(?:$|[^a-z])/i, type: 'BANK_ACCOUNT' },
  { re: /(?:^|[^a-z])(?:identity[_ -]?protection[_ -]?pin|personal[_ -]?identification[_ -]?number|\(pin\))(?:$|[^a-z])/i, type: 'ID_OTHER' },
  { re: /(?:^|[^a-z])(?:nir|securite[_ -]?sociale)(?:$|[^a-z])/i, type: 'NIR' },
  { re: /(?:^|[^a-z])(?:spi|numero[_ -]?fiscal|fiscal[_ -]?id)(?:$|[^a-z])/i, type: 'FR_TAX_ID' },
  { re: /(?:^|[^a-z])(?:iban)(?:$|[^a-z])/i, type: 'IBAN' },
  { re: /(?:^|[^a-z])(?:dob|birth|naissance)(?:$|[^a-z])/i, type: 'DOB' },
  { re: /(?:^|[^a-z])(?:firm['’]?s?[_ -]?address)(?:$|[^a-z])/i, type: 'ADDRESS' },
  { re: /(?:^|[^a-z])(?:employer|employeur|payer|company|firm['’]?s?[_ -]?name|raison[_ -]?sociale|entreprise)(?:$|[^a-z])/i, type: 'ORG' },
  {
    re: /(?:^|[^a-z])(?:taxpayer|spouse|dependent|employee|recipient|preparer|designee|client[_ -]*name|first[_ -]*name|last[_ -]*name|full[_ -]*name|declarant|salarie|contribuable|nom|prenom|name)(?:$|[^a-z])/i,
    type: 'PERSON',
  },
  { re: /(?:^|[^a-z])(?:address|adresse|street|domicile|apt\.?\s*no|city,\s*town|foreign\s+province)(?:$|[^a-z])/i, type: 'ADDRESS' },
  { re: /(?:^|[^a-z])(?:zip|postal|code[_ -]?postal)(?:$|[^a-z])/i, type: 'ZIP' },
  { re: /(?:^|[^a-z])(?:phone|tel|telephone|mobile)(?:$|[^a-z])/i, type: 'PHONE' },
  { re: /(?:^|[^a-z])(?:email|courriel|mail)(?:$|[^a-z])/i, type: 'EMAIL' },
];

const IGNORED_FORM_CONTEXT_RE =
  /\b(?:occupation|relationship|signature)\b|^(?:state|date|foreign\s+country\s+name)$/i;

const NON_NAME_STOPWORDS =
  /^(?:none|n\/a|na|tbd|yes|no|oui|non|off|both|neither|either|single|married|joint|head\s+of\s+household|widow|statutory|statutory\s+employee|not\s+statutory\s+employee|total|subtotal|montant|amount|wages|salary|salaire|currency|usd|eur|chf|gbp|cad|jpy|reference|notes?|comments?|status|type|date|year|sheet|worksheet|primary|secondary|taxpayer|spouse|dependent|employer|employee|payer|recipient|client|french|american|english|impatriation|rental|loss|gross|net|profit|other|declarant\s*\d*|d[eé]clarant\s*\d*|contribuable|name|first\s+name|last\s+name|address|adresse|number|numbers|num[eé]ro|num[eé]ros|identification|account|plan|cusip|instructions?|information|summary|statement|description|property|quantity|proceeds|basis|federal|state|local|foreign|ordinary|qualified|capital|gain|covered|noncovered|securities|withheld|withholding|exempt|backup|section|return|document|copy|page|line|box|code|field|value|ssn|ein|itin|ptin|nir|iban|france|united\s+states|irs|direction\s+g[eé]n[eé]rale|imp[oô]ts|r[eé]publique\s+fran[cç]aise|avis\s+d['’]imp[oô]t|form\s+\d+|bulletin\s+de\s+paie)$/i;

/** Reject blank template table column headers captured after a 3-space gap ("Payroll Relationship Number", "Branch Name", "Account Number", "Preparer's signature", "Recipient ID #"). */
const TEMPLATE_COLUMN_HEADER_TAIL_RE =
  /\b(?:number|no\.?|id\s*#?|name|address|code|date|title|status|type|basis|indicator|instructions?|description|amount|rate|hours|period|employee|employer|taxpayer|identification|signature)\s*$/i;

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
      const ctxTrimmed = unit.context.trim();
      const trimmed = text.trim();
      const isIgnoredFormCtx = unit.kind === 'form' && IGNORED_FORM_CONTEXT_RE.test(ctxTrimmed);
      const isAptContext = /\bapt\.?\s*no\.?\b/i.test(ctxTrimmed);
      const isCurrencyCode = /^[A-Z]{3}$/.test(trimmed);
      const isTaxBoxHeading = unit.kind === 'cell' && (TAX_BOX_PREFIX_RE.test(trimmed) || TEMPLATE_OPTION_RE.test(trimmed));
      if (
        !isIgnoredFormCtx &&
        trimmed.length >= 2 &&
        !isCurrencyCode &&
        !isTaxBoxHeading &&
        !NON_NAME_STOPWORDS.test(trimmed) &&
        (isAptContext || !/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(trimmed))
      ) {
        for (const rule of CONTEXT_FIELD_RULES) {
          if (rule.re.test(ctxTrimmed)) {
            if (rule.type === 'DOB' && !DATE_LIKE_RE.test(trimmed)) continue;
            // Never redact bare 2-letter US state codes (e.g. "MA") as ADDRESS — preserve for state tax eligibility
            if (rule.type === 'ADDRESS' && !isAptContext && US_STATE_CODES.has(trimmed.toUpperCase())) continue;
            if (unit.kind === 'cell' && (rule.type === 'PERSON' || rule.type === 'ORG')) {
              if (!looksLikeCellPersonOrOrg(trimmed, rule.type)) continue;
              // In spreadsheets, bare "Declarant 1" / "Taxpayer" / "Spouse" column headers mean ownership,
              // not that every cell in the column is a name. Require an explicit name/company label in cell context.
              if (
                rule.type === 'PERSON' &&
                !/(?:^|[^a-z])(?:name|nom|pr[eé]nom|beneficiary|payee|landlord)(?:$|[^a-z])/i.test(ctxTrimmed)
              ) {
                continue;
              }
            }
            if (unit.kind === 'cell' && rule.type === 'ADDRESS') {
              if (!looksLikeCellAddress(trimmed)) continue;
            }
            if (
              ['SSN', 'EIN', 'NIR', 'FR_TAX_ID', 'ZIP', 'PHONE', 'ROUTING', 'BANK_ACCOUNT', 'ID_OTHER'].includes(rule.type) &&
              (!/\d{4}/.test(trimmed.replace(/\s+/g, '')) || /^\d+\.\d+$/.test(trimmed))
            ) {
              continue;
            }
            const start = text.indexOf(trimmed);
            out.push({
              start,
              end: start + trimmed.length,
              type: rule.type,
              score: 0.92,
              detector: this.name,
            });
            break;
          }
        }
      } else if (!isIgnoredFormCtx && trimmed.length >= 4 && /\d{4}/.test(trimmed.replace(/\s+/g, '')) && !/^\d+\.\d+$/.test(trimmed)) {
        // ID fields can be pure digits (SSN, ZIP, NIR, SPI, Routing, Account, PIN)
        for (const rule of CONTEXT_FIELD_RULES) {
          if (
            ['SSN', 'EIN', 'NIR', 'FR_TAX_ID', 'ZIP', 'PHONE', 'ROUTING', 'BANK_ACCOUNT', 'ID_OTHER'].includes(rule.type) &&
            rule.re.test(ctxTrimmed)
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
        if (
          (rule.type === 'PERSON' || rule.type === 'ORG') &&
          TEMPLATE_COLUMN_HEADER_TAIL_RE.test(cleaned)
        ) {
          continue;
        }
        if (rule.type === 'PERSON' && (/\d/.test(cleaned) || /\b(?:iban|amount|prior|current|code|symbol|statutory)\b/i.test(cleaned))) {
          continue;
        }
        if (rule.type === 'ADDRESS') {
          if (cleaned.length < 6) continue;
          if (/^(?:and|or|if|the|you|your|see|enter|check|attach|from|with|for|none|number|street|room\/suite|apt\.?\s*no|city\/town|state|zip|country|foreign)\b/i.test(cleaned)) {
            continue;
          }
          if (!/\d/.test(cleaned) && !cleaned.includes(',') && cleaned.split(/\s+/).length < 2) continue;
        }
        if (cleaned.includes('[[') || cleaned.includes('«REDACTED»')) continue;
        if (/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(cleaned)) continue;
        const relIdx = m[0].indexOf(cleaned);
        if (relIdx < 0) continue;
        const start = m.index + relIdx;
        out.push({ start, end: start + cleaned.length, type: rule.type, score: 0.89, detector: this.name });
      }
    }

    // 2b. Multi-line "Titulaire du compte\n<HOLDER NAME/ORG>" (standard French RIB layout)
    const ribHolderNextLineRe = /\btitulaire(?:\(s\)|s)?[ \t]+du[ \t]+compte[ \t]*:?[ \t]*\n([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ&'’ .,-]{3,64})/gi;
    let rm: RegExpExecArray | null;
    while ((rm = ribHolderNextLineRe.exec(text)) !== null) {
      const holder = cleanCapturedValue(rm[1]);
      if (
        holder.length < 4 ||
        /\d/.test(holder) ||
        NON_NAME_STOPWORDS.test(holder) ||
        /\b(?:identification|domiciliation|banque|guichet|num[eé]ro|iban|bic|swift|relev[eé]|adresse)\b/i.test(holder)
      ) {
        continue;
      }
      const start = rm.index + rm[0].lastIndexOf(holder);
      const isOrg = /\b(?:institut|soci[eé]t[eé]|association|universit[eé]|entreprise|gestion|sas|sarl|sa|eurl|sci|gmbh|ag|inc|llc|ltd)\b/i.test(holder);
      out.push({ start, end: start + holder.length, type: isOrg ? 'ORG' : 'PERSON', score: 0.9, detector: this.name });
    }

    // 3. Civility + Person Name ("M. Jean Dupont", "Mme Claire Martin", "M OU MME DUPONT JEAN", "M DUPONT JEAN", "Mr. John Smith")
    //    Strictly single-space (` `) separated so newlines & table columns are never bridged.
    const civilityRe =
      /\b(?:M\.? ou Mme|M OU MME|Monsieur ou Madame|M\.|Mme\.?|Mlle\.?|Monsieur|Madame|Mr\.|Mrs\.|Ms\.|M) ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}){1,3})\b/g;
    let cm: RegExpExecArray | null;
    while ((cm = civilityRe.exec(text)) !== null) {
      const namePart = cleanCapturedValue(cm[1]);
      if (namePart.length < 3 || /\d/.test(namePart) || NON_NAME_STOPWORDS.test(namePart)) continue;
      const nameStart = cm.index + cm[0].indexOf(namePart);
      out.push({
        start: nameStart,
        end: nameStart + namePart.length,
        type: 'PERSON',
        score: 0.9,
        detector: 'context:civility',
      });
    }

    // 3b. Standalone salutation line followed directly by a person name on the next line ("Mr.\nSample Sample", "Madame\nClaire Martin")
    const multilineCivilityRe =
      /(?:^|\n)[ \t]*(?:Mr\.|Mrs\.|Ms\.|M\.|Mme\.?|Mlle\.?|Monsieur|Madame)[ \t]*\n([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}){1,2})(?=[ \t]*(?:\n|$))/g;
    while ((cm = multilineCivilityRe.exec(text)) !== null) {
      const namePart = cleanCapturedValue(cm[1]);
      if (namePart.length < 3 || /\d/.test(namePart) || NON_NAME_STOPWORDS.test(namePart)) continue;
      const nameStart = cm.index + cm[0].lastIndexOf(namePart);
      out.push({
        start: nameStart,
        end: nameStart + namePart.length,
        type: 'PERSON',
        score: 0.89,
        detector: 'context:civility',
      });
    }

    // 4. Letter window address-block heuristic (recipient/company block above a street address line,
    //    handling intervening care-of / building lines like "CHEZ MARTIN", "NA BAT NA", "APT 4B" and multi-column headers!)
    if (unit.kind === 'page' && (unit.page ?? 0) === 0) {
      const lines = text.split('\n');
      let offset = 0;
      const lineSpans: Array<{ lineText: string; start: number; end: number }> = [];
      for (const ln of lines) {
        lineSpans.push({ lineText: ln, start: offset, end: offset + ln.length });
        offset += ln.length + 1;
      }

      const streetLineRe =
        /(?:^|[ \t]{3,})(?:\d{1,5}[A-Z]?(?: (?:bis|ter))? (?:[A-Za-z0-9.'-]+ ){0,3}(?:rue|avenue|av\.|boulevard|bd\.?|all[eé]e|impasse|chemin|route|place|street|st\.?|ave\.?|road|rd\.?|blvd\.?|drive|dr\.?|lane|ln\.?)\b|[A-ZÄÖÜ][A-Za-zÄÖÜäöüß-]*(?:strasse|straße|street|platz|weg|gasse|allee) \d{1,4}[a-zA-Z]?\b)/i;
      const buildingLineRe = /^(?:(?:na|n\/a)\s+)?(?:bat\.?|b[aâ]timent|apt\.?|appartement|esc\.?|escalier|etage|[eé]tage|porte|imm\.?|immeuble|r[eé]s\.?|r[eé]sidence)\b/i;
      const careOfLineRe = /^(?:chez|c\/o)[ \t]+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’ .-]{1,36})$/i;
      const headerBoilerplateRe =
        /\b(?:form|internal\s+revenue|department|treasury|direction|imp[oô]ts|r[eé]publique|centre\s+des\s+finances|sip\s+|said\s+|avis|w-2|1040|1099|bulletin\s+de\s+paie|convention|collective|p[eé]riode|date\s+de|no\s+de|siret|ape|votre\s+agence|banque\s+en\s+ligne|t[eé]l[eé]phone|relev[eé]|presidential|election|campaign|filing\s+status|standard\s+deduction|digital\s+assets)\b/i;

      const looksLikeRecipientName = (cand: string): boolean => {
        if (cand.length < 4 || cand.length > 48) return false;
        if (/\d|:|\//.test(cand)) return false;
        if (NON_NAME_STOPWORDS.test(cand) || buildingLineRe.test(cand) || headerBoilerplateRe.test(cand)) return false;
        const words = cand.split(' ').filter(Boolean);
        if (words.length < 2 || words.length > 4) return false;
        return words.every((w) => /^[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24}$/.test(w));
      };

      for (let i = 1; i < Math.min(lineSpans.length, 22); i++) {
        if (!streetLineRe.test(lineSpans[i].lineText)) continue;

        // Walk up to 2 lines above the street line if an intervening line is building/apt/care-of ("NA BAT NA", "CHEZ ...")
        for (let up = 1; up <= 2 && i - up >= 0; up++) {
          const prev = lineSpans[i - up];
          const segments = prev.lineText.split(/[ \t]{3,}/);
          let foundBuildingOrCareOf = false;
          let foundPerson = false;

          let searchPos = 0;
          for (const rawSeg of segments) {
            const seg = rawSeg.trim();
            const segIdx = prev.lineText.indexOf(seg, searchPos);
            if (segIdx >= 0) searchPos = segIdx + seg.length;
            if (!seg || segIdx < 0) continue;

            if (buildingLineRe.test(seg)) {
              foundBuildingOrCareOf = true;
              continue;
            }
            const coMatch = careOfLineRe.exec(seg);
            if (coMatch) {
              foundBuildingOrCareOf = true;
              out.push({
                start: prev.start + segIdx,
                end: prev.start + segIdx + seg.length,
                type: 'ADDRESS',
                score: 0.88,
                detector: 'context:address-window',
              });
              continue;
            }
            if (looksLikeRecipientName(seg)) {
              // Check if it looks like a company name directly above an employer street address (e.g. "ACME FRANCE")
              const isEmployerBox =
                /\b(?:france|gmbh|sas|sarl|llc|inc|ltd|corp|sa|ag|uk|usa)\b/i.test(seg) &&
                /\b(?:bulletin\s+de\s+paie|no\s+de\s+salari[eé]|siret)\b/i.test(text.slice(0, 400));
              out.push({
                start: prev.start + segIdx,
                end: prev.start + segIdx + seg.length,
                type: isEmployerBox ? 'ORG' : 'PERSON',
                score: 0.86,
                detector: 'context:address-window',
              });
              foundPerson = true;
            }
          }

          // Also keep walking up 1 more line if line i-1 was purely a right-column date/label line (e.g. "PERIODE D'EMPLOI DU : ...")
          const isInterveningMetaLine = up === 1 && !foundPerson && prev.lineText.includes(':');
          if (foundPerson || (!foundBuildingOrCareOf && !isInterveningMetaLine)) break;
        }
      }
    }

    // 5. Spatial boxed-form detector (IRS Form 1040, W-2, 1099, 2555, etc. — works on BOTH AcroForm & flattened PDFs!)
    if (unit.kind === 'page' && unit.tokens.length > 0) {
      out.push(...detectSpatialFormBoxes(unit));
    }

    return out;
  },
};

interface SpatialSeg {
  line: number;
  text: string;
  charStart: number;
  charEnd: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface StackedLabelSpec {
  re: RegExp;
  type: PiiType;
  mode: 'below' | 'right' | 'both' | 'below-table' | 'right-multi';
  allowShortAlnum?: boolean;
}

const SPATIAL_BOX_LABELS: StackedLabelSpec[] = [
  // Stacked header boxes (label directly above value box — IRS 1040, W-2, 1099)
  { re: /^(?:your|if\s+(?:a\s+)?joint\s+return,\s*spouse['’]s|employee['’]s)\s+first\s+name\s+and\s+(?:middle\s+)?initial$/i, type: 'PERSON', mode: 'below' },
  { re: /^last\s+name$/i, type: 'PERSON', mode: 'below' },
  { re: /^preparer['’]s\s+name$/i, type: 'PERSON', mode: 'below' },
  { re: /^(?:home\s+address|street\s+address)\b/i, type: 'ADDRESS', mode: 'below' },
  { re: /^apt\.?\s*no\.?$/i, type: 'ADDRESS', mode: 'below', allowShortAlnum: true },
  { re: /^city,\s*town,?\s*(?:or|and)\s*post\s*office\b/i, type: 'ADDRESS', mode: 'below' },
  { re: /^foreign\s+province\/state\/county$/i, type: 'ADDRESS', mode: 'below' },
  { re: /^(?:zip\s+code|foreign\s+postal\s+code)$/i, type: 'ZIP', mode: 'below' },
  // 2024 Form 1040 column-headed Dependents table ("(1) First name" + "Last name" on header row above rows 1..4)
  { re: /^\(1\)\s*first\s+name(?:\s+last\s+name)?$/i, type: 'PERSON', mode: 'below-table' },
  // 2025/2026 Form 1040 row-labeled Dependents table ("(1) First name  Zara  Soren", "(2) Last name  Kowalski  Kowalski")
  { re: /^\(1\)\s*first\s+name$/i, type: 'PERSON', mode: 'right-multi' },
  { re: /^\(2\)\s*last\s+name$/i, type: 'PERSON', mode: 'right-multi' },
  // Page 2 Designee & Paid Preparer side-labeled boxes
  { re: /^designee['’]s(?:\s+name)?$/i, type: 'PERSON', mode: 'right' },
  { re: /^firm['’]s\s+name$/i, type: 'ORG', mode: 'both' },
  { re: /^firm['’]s\s+address$/i, type: 'ADDRESS', mode: 'both' },
];

const PRINTED_FORM_VALUE_STOP_RE =
  /^(?:if\b|check\b|see\b|enter\b|under\b|your\b|spouse|form\b|go\s+to\b|self-employed|preparer|signature|yes\.?$|no\.?$|none$|n\/a$|checking$|savings$|full-time|permanently|child\s+tax|credit\s+for|filing\s+status|single$|married|head\s+of|qualifying|dependent\s+\d|foreign\s+|home\s+address|street\s+address|city,\s*town|city\/town|room\/suite|province|country|postal\s+code|state$|zip\s+code|apt\.?\s*no|last\s+name|first\s+name|relationship|ssn$|date$|ptin$|firm['’]s|phone(?:\s+no\.?)?$|email\s+address|designee|personal\s+id|direct\s+deposit|amount\b|income\b|refund\b|sign\s+here|paid\s+preparer|other\b|number$|to\s+you$|security$|description\s+of|\d[a-z]?\s+[A-Z]|\(\d\))|\bexample:/i;

function isPrintedFormBoundaryLabel(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (PRINTED_FORM_VALUE_STOP_RE.test(t)) return true;
  if (SPATIAL_BOX_LABELS.some((s) => s.re.test(t))) return true;
  return false;
}

function buildSpatialLineSegments(unit: TextUnit): SpatialSeg[] {
  // Compute exact [charStart, charEnd) for each token in unit.text
  const tokStarts = new Int32Array(unit.tokens.length).fill(-1);
  const tokEnds = new Int32Array(unit.tokens.length).fill(-1);
  for (let i = 0; i < unit.charToToken.length; i++) {
    const ti = unit.charToToken[i];
    if (ti < 0) continue;
    if (tokStarts[ti] < 0) tokStarts[ti] = i;
    tokEnds[ti] = i + 1;
  }

  // Group tokens by visual line (ignoring tokens without bbox or char offsets)
  const byLine = new Map<number, number[]>();
  for (let ti = 0; ti < unit.tokens.length; ti++) {
    const tok = unit.tokens[ti];
    if (!tok.bbox || tokStarts[ti] < 0) continue;
    const arr = byLine.get(tok.line);
    if (arr) arr.push(ti);
    else byLine.set(tok.line, [ti]);
  }

  const segs: SpatialSeg[] = [];
  for (const [line, indices] of byLine.entries()) {
    indices.sort((a, b) => (unit.tokens[a].bbox!.x) - (unit.tokens[b].bbox!.x));
    let cur: number[] = [];
    const flush = () => {
      if (cur.length === 0) return;
      const firstIdx = cur[0];
      const lastIdx = cur[cur.length - 1];
      const charStart = tokStarts[firstIdx];
      const charEnd = tokEnds[lastIdx];
      if (charStart >= 0 && charEnd > charStart) {
        const x0 = Math.min(...cur.map((i) => unit.tokens[i].bbox!.x));
        const y0 = Math.min(...cur.map((i) => unit.tokens[i].bbox!.y));
        const x1 = Math.max(...cur.map((i) => unit.tokens[i].bbox!.x + unit.tokens[i].bbox!.w));
        const y1 = Math.max(...cur.map((i) => unit.tokens[i].bbox!.y + unit.tokens[i].bbox!.h));
        segs.push({
          line,
          text: unit.text.slice(charStart, charEnd).trim(),
          charStart,
          charEnd,
          x: x0,
          y: y0,
          w: x1 - x0,
          h: y1 - y0,
        });
      }
      cur = [];
    };

    for (const ti of indices) {
      if (cur.length > 0) {
        const prevTok = unit.tokens[cur[cur.length - 1]];
        const currTok = unit.tokens[ti];
        const gap = currTok.bbox!.x - (prevTok.bbox!.x + prevTok.bbox!.w);
        const isCombDigits = /^\d$/.test(prevTok.text) && /^\d$/.test(currTok.text) && gap <= 16;
        // Split on visual column gaps (> 11pt) OR source transitions (printed native label <-> AcroForm widget value)
        const sourceSwitched = prevTok.source !== currTok.source;
        if (sourceSwitched || (!isCombDigits && gap > Math.max(11, Math.max(prevTok.bbox!.h, currTok.bbox!.h) * 1.45))) {
          flush();
        }
      }
      cur.push(ti);
    }
    flush();
  }
  return segs;
}

function validateSpatialBoxValue(val: string, spec: StackedLabelSpec): boolean {
  const cleaned = val.trim();
  if (!cleaned || cleaned.includes('[[')) return false;
  if (!spec.allowShortAlnum && cleaned.length < 2) return false;
  if (isPrintedFormBoundaryLabel(cleaned)) return false;
  if (NON_NAME_STOPWORDS.test(cleaned)) return false;

  if (spec.type === 'PERSON') {
    if (/\d/.test(cleaned)) return false;
    if (cleaned.length > 48 || cleaned.split(/\s+/).length > 5) return false;
    // Reject obvious non-name sentences/instructions
    if (/[?:;%]/.test(cleaned) || cleaned.endsWith('.')) return false;
    return true;
  }
  if (spec.type === 'ORG') {
    if (/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(cleaned)) return false;
    if (cleaned.length < 3 || cleaned.length > 64) return false;
    return true;
  }
  if (spec.type === 'ADDRESS') {
    if (spec.allowShortAlnum) {
      // Apt. no. ("4B", "12", "PH2", "301")
      return cleaned.length >= 1 && cleaned.length <= 16 && /^[A-Za-z0-9#./ -]+$/.test(cleaned);
    }
    if (US_STATE_CODES.has(cleaned.toUpperCase())) return false;
    if (/^[$€]?\s*-?\d[\d,.\s]*[$€]?$/.test(cleaned)) return false;
    return cleaned.length >= 3 && cleaned.length <= 80;
  }
  if (spec.type === 'ZIP') {
    return /\d{4,}/.test(cleaned) && cleaned.length <= 16;
  }
  return true;
}

function detectSpatialFormBoxes(unit: TextUnit): Match[] {
  const segs = buildSpatialLineSegments(unit);
  if (segs.length === 0) return [];
  const out: Match[] = [];
  const seenSpan = new Set<string>();

  const pushMatch = (seg: SpatialSeg, type: PiiType, score = 0.91) => {
    const key = `${seg.charStart}:${seg.charEnd}:${type}`;
    if (seenSpan.has(key)) return;
    seenSpan.add(key);
    out.push({
      start: seg.charStart,
      end: seg.charEnd,
      type,
      score,
      detector: 'context:form-box',
    });
  };

  for (const labelSeg of segs) {
    // Also handle merged single-segment "Label Value" on same row when gap was tight (e.g. "Designee's Benoit Marchand", "(1) First name Zara", "Firm's name Moreau Cross-Border Tax LLP")
    const inlinePrefixRules: Array<{ prefixRe: RegExp; type: PiiType; allowMulti?: boolean }> = [
      { prefixRe: /^(?:\(see instructions\)\s+)?\(1\)\s*first\s+name\s+/i, type: 'PERSON', allowMulti: true },
      { prefixRe: /^\(2\)\s*last\s+name\s+/i, type: 'PERSON', allowMulti: true },
      { prefixRe: /^designee['’]s(?:\s+name)?\s+/i, type: 'PERSON' },
      { prefixRe: /^firm['’]s\s+name\s+/i, type: 'ORG' },
      { prefixRe: /^firm['’]s\s+address\s+/i, type: 'ADDRESS' },
    ];
    let matchedInlinePrefix = false;
    for (const pr of inlinePrefixRules) {
      const pm = pr.prefixRe.exec(labelSeg.text);
      if (pm && pm[0].length < labelSeg.text.length) {
        const rest = labelSeg.text.slice(pm[0].length).trim();
        const spec: StackedLabelSpec = { re: pr.prefixRe, type: pr.type, mode: 'right' };
        if (validateSpatialBoxValue(rest, spec)) {
          const restOffset = labelSeg.text.indexOf(rest, pm[0].length);
          const absStart = labelSeg.charStart + restOffset;
          const absEnd = absStart + rest.length;
          const key = `${absStart}:${absEnd}:${pr.type}`;
          if (!seenSpan.has(key)) {
            seenSpan.add(key);
            out.push({ start: absStart, end: absEnd, type: pr.type, score: 0.91, detector: 'context:form-box' });
          }
          matchedInlinePrefix = true;
          // If row-multi ("(1) First name Zara   Soren"), also grab any further value segments on the same row!
          if (pr.allowMulti) {
            const rightSibs = segs
              .filter(
                (s) =>
                  s !== labelSeg &&
                  Math.abs(s.y - labelSeg.y) <= 8 &&
                  s.x >= labelSeg.x + labelSeg.w - 4,
              )
              .sort((a, b) => a.x - b.x);
            for (const sib of rightSibs) {
              if (isPrintedFormBoundaryLabel(sib.text)) break;
              if (validateSpatialBoxValue(sib.text, spec)) {
                pushMatch(sib, pr.type, 0.91);
              }
            }
          }
          break;
        }
      }
    }
    if (matchedInlinePrefix) continue;

    // Find matching stacked/row label spec(s)
    const matchingSpecs = SPATIAL_BOX_LABELS.filter((spec) => spec.re.test(labelSeg.text));
    if (matchingSpecs.length === 0) continue;

    // Determine horizontal column ceiling from the next printed label to the right on the same visual row
    const sameRowRightSegs = segs
      .filter((s) => s !== labelSeg && Math.abs(s.y - labelSeg.y) <= 6 && s.x > labelSeg.x + labelSeg.w - 4)
      .sort((a, b) => a.x - b.x);
    const nextLabelRight = sameRowRightSegs.find((s) => isPrintedFormBoundaryLabel(s.text));

    for (const spec of matchingSpecs) {
      if (spec.mode === 'below' || spec.mode === 'both' || spec.mode === 'below-table') {
        const colLeft = labelSeg.x - 14;
        const colRight = nextLabelRight ? nextLabelRight.x - 6 : labelSeg.x + Math.max(labelSeg.w + 90, 180);
        const maxDy = spec.mode === 'below-table' ? 62 : 22;

        const belowCands = segs
          .filter((s) => {
            if (s === labelSeg) return false;
            const dy = s.y - (labelSeg.y + labelSeg.h);
            if (dy < -2 || dy > maxDy) return false;
            // Must start inside this column box
            return s.x >= colLeft && s.x <= colRight;
          })
          .sort((a, b) => a.y - b.y || a.x - b.x);

        if (spec.mode === 'below-table') {
          // Multi-row column table (e.g. 2024 Form 1040 Dependents: Row 1..4 beneath "(1) First name   Last name")
          // Only trigger if there isn't a value directly to the right on the same row (which means 2025/2026 row-labeled table!)
          const hasRightRowValue = sameRowRightSegs.some((s) => !isPrintedFormBoundaryLabel(s.text));
          if (!hasRightRowValue) {
            for (const cand of belowCands) {
              if (isPrintedFormBoundaryLabel(cand.text)) {
                // Stop scanning rows once we hit the next section ("Income", "(2) Last name", etc.)
                if (/\b(?:income|last\s+name|standard|filing)\b/i.test(cand.text)) break;
                continue;
              }
              if (validateSpatialBoxValue(cand.text, spec)) {
                pushMatch(cand, spec.type, 0.9);
              }
            }
          }
        } else {
          // Single value directly beneath the header label
          for (const cand of belowCands) {
            if (isPrintedFormBoundaryLabel(cand.text)) break;
            if (validateSpatialBoxValue(cand.text, spec)) {
              pushMatch(cand, spec.type, 0.91);
              break;
            }
          }
        }
      }

      if (spec.mode === 'right' || spec.mode === 'both' || spec.mode === 'right-multi') {
        const maxDx = spec.mode === 'right-multi' ? 420 : 60;
        const rowRight = segs
          .filter(
            (s) =>
              s !== labelSeg &&
              Math.abs(s.y - labelSeg.y) <= 8 &&
              s.x >= labelSeg.x + labelSeg.w - 4 &&
              s.x - (labelSeg.x + labelSeg.w) <= maxDx,
          )
          .sort((a, b) => a.x - b.x);

        for (const cand of rowRight) {
          if (isPrintedFormBoundaryLabel(cand.text)) break;
          if (validateSpatialBoxValue(cand.text, spec)) {
            pushMatch(cand, spec.type, 0.91);
            if (spec.mode !== 'right-multi') break;
          }
        }
      }
    }
  }

  return out;
}
