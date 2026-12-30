import type { Detection, PiiType } from '../core/types';
import { buildUnitFromString } from '../core/units';
import { escapeRegExp } from '../core/util';
import { runDetectionEnsemble } from '../detect/ensemble';
import { generateVariants } from '../detect/propagate';

export interface TextVerificationReport {
  passed: boolean;
  leakedValues: string[];
  residualDetections: Array<{ type: PiiType; text: string; detector: string }>;
}

const HIGH_SENSITIVITY_UNREDACTED_TYPES = new Set<PiiType>([
  'PERSON',
  'SSN',
  'ITIN',
  'EIN',
  'PTIN',
  'NIR',
  'FR_TAX_ID',
  'FR_AVIS_REF',
  'SIREN',
  'SIRET',
  'IBAN',
  'BIC',
  'ROUTING',
  'BANK_ACCOUNT',
  'CARD',
  'EMAIL',
  'PHONE',
  'DOB',
  'ADDRESS',
]);

const TABLE_PERSON_LABEL_RE =
  /\b(?:first\s+name|last\s+name|middle\s+initial|spouse(?:'s)?\s+(?:first\s+|last\s+)?name|dependent(?:'s)?\s+name|taxpayer(?:'s)?\s+name|employee(?:'s)?\s+name|recipient(?:'s)?\s+name|preparer(?:'s)?\s+name|designee(?:'s)?\s+name|nom\s+et\s+pr[eé]nom|pr[eé]nom|titulaire)\b/i;

const TABLE_SSN_LABEL_RE =
  /\b(?:social\s+security|ssn|itin|payer(?:'s)?\s+tin|recipient(?:'s)?\s+tin|num[eé]ro\s+fiscal|n°\s*fiscal)\b/i;

const TABLE_NON_PII_VALUES_RE =
  /^(?:—|-|n\/a|none|off|yes|no|single|married|head\s+of\s+household|true|false|\$?\s*\d[\d,]*(?:\.\d{2})?)$|\b(?:social\s+security|first\s+name|last\s+name|middle\s+initial|home\s+address|zip\s+code|filing\s+status|see\s+instructions|field\s+description)\b/i;

const STRUCTURED_TABLE_CODE_RE = /^(?:AcroForm|Box\s+[0-9a-z]+|Line\s+[0-9a-z]+|[1-8][A-Z]{2}|—)$/i;

function textContainsValue(haystack: string, rawNeedle: string, type: PiiType): boolean {
  const needle = rawNeedle.trim();
  if (!needle) return false;
  const startsAlnum = /^[A-Za-zÀ-ÿ0-9]/.test(needle);
  const endsAlnum = /[A-Za-zÀ-ÿ0-9]$/.test(needle);
  const prefix = startsAlnum ? '(?<![A-Za-zÀ-ÿ0-9])' : '';
  const suffix = endsAlnum ? '(?![A-Za-zÀ-ÿ0-9])' : '';
  const exactRe = new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`, 'i');
  if (exactRe.test(haystack)) return true;

  // Catch spaced comb-field IDs (e.g. "123456789" vs "1 2 3 4 5 6 7 8 9")
  if (type === 'SSN' || type === 'ITIN' || type === 'EIN' || type === 'ROUTING' || type === 'BANK_ACCOUNT' || type === 'NIR') {
    const digits = needle.replace(/\D/g, '');
    if (digits.length >= 7) {
      const spaced = digits.split('').join('[\\s.-]*');
      if (new RegExp(`(?<!\\d)${spaced}(?!\\d)`).test(haystack)) return true;
    }
  }
  return false;
}

/**
 * Outbound Verification Gate on anonymized text/Markdown/JSON:
 * 1. Confirms ZERO accepted PII strings (or their variants >= 4 chars) appear anywhere in `exportedText`.
 * 2. Masks `[[TAGS]]` and `[age/state/département/country: ...]` annotations, then:
 *    - checks any un-redacted (`status === 'rejected'`) sensitive detections that remain visibly exposed,
 *    - scans structured Markdown table rows for unredacted name/SSN form fields, and
 *    - re-runs the rule detector ensemble over `exportedText` to catch residual high-confidence IDs.
 */
export function verifyAnonymizedText(
  exportedText: string,
  allDetections: Detection[],
  extraForbiddenValues: string[] = [],
): TextVerificationReport {
  const leaked = new Set<string>();

  // Replace [[TAGS]] with a non-whitespace sentinel so "Employer: [[EMPLOYER_1]]" never collapses onto the next label
  const textWithoutTags = exportedText
    .replace(/\[\[[^\]]+\]\]/g, '«REDACTED»')
    .replace(/\[(?:age at 31 Dec \d{4}: \d+|state: [A-Z]{2}|département: [0-9AB]{2,3}|country: [A-Z]{2})\]/g, '');

  const accepted = allDetections.filter((d) => d.status !== 'rejected');
  const candidates = new Set<string>();
  for (const det of accepted) {
    const raw = det.text.trim();
    if (!raw || raw === '[MANUAL_REGION]') continue;
    if (raw.length >= 4) candidates.add(raw);
    for (const v of generateVariants(raw, det.type)) {
      if (v.length >= 4 && !/^[X*•]/.test(v)) {
        candidates.add(v);
      }
    }
  }
  for (const extra of extraForbiddenValues) {
    if (extra.trim().length >= 4) candidates.add(extra.trim());
  }

  for (const needle of candidates) {
    const startsAlnum = /^[A-Za-zÀ-ÿ0-9]/.test(needle);
    const endsAlnum = /[A-Za-zÀ-ÿ0-9]$/.test(needle);
    const prefix = startsAlnum ? '(?<![A-Za-zÀ-ÿ0-9])' : '';
    const suffix = endsAlnum ? '(?![A-Za-zÀ-ÿ0-9])' : '';
    const re = new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`, 'i');
    if (re.test(textWithoutTags)) {
      leaked.add(needle);
    }
  }

  const residual: Array<{ type: PiiType; text: string; detector: string }> = [];
  const seenResidual = new Set<string>();
  const pushResidual = (type: PiiType, text: string, detector: string) => {
    const clean = text.trim();
    if (!clean) return;
    const key = `${type}:${clean.toLowerCase().replace(/\s+/g, ' ')}`;
    if (seenResidual.has(key)) return;
    seenResidual.add(key);
    residual.push({ type, text: clean, detector });
  };

  // 1. Surface high-sensitivity detections left un-redacted (`status === 'rejected'`) if still visible in output
  for (const det of allDetections) {
    if (det.status !== 'rejected') continue;
    if (!HIGH_SENSITIVITY_UNREDACTED_TYPES.has(det.type)) continue;
    if (det.score < 0.78) continue;
    const raw = det.text.trim();
    if (!raw || raw === '[MANUAL_REGION]') continue;
    if (raw.length < (det.type === 'PERSON' ? 2 : 3)) continue;
    // Skip if another accepted detection on the exact same unit covers this span
    const coveredOnSameUnit = accepted.some(
      (a) => a.unitId === det.unitId && a.start <= det.start && a.end >= det.end,
    );
    if (coveredOnSameUnit) continue;
    if (textContainsValue(textWithoutTags, raw, det.type)) {
      pushResidual(det.type, raw, det.detector);
    }
  }

  // 2. Scan structured Markdown table rows (e.g. `| AcroForm | First name and middle initial | Nikhil S |`)
  for (const line of textWithoutTags.split('\n')) {
    const m = /^\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/.exec(line.trim());
    if (!m) continue;
    const codeCol = m[1].trim();
    const fieldLabel = m[2].trim();
    const fieldVal = m[3].trim();
    if (!STRUCTURED_TABLE_CODE_RE.test(codeCol)) continue;
    if (!fieldVal || fieldVal.includes('«REDACTED»') || TABLE_NON_PII_VALUES_RE.test(fieldVal)) continue;
    if (TABLE_PERSON_LABEL_RE.test(fieldLabel) && /[A-Za-zÀ-ÿ]{2}/.test(fieldVal) && fieldVal.length <= 60) {
      pushResidual('PERSON', fieldVal, 'verify:table-field');
    } else if (TABLE_SSN_LABEL_RE.test(fieldLabel) && fieldVal.replace(/\D/g, '').length >= 6) {
      pushResidual('SSN', fieldVal, 'verify:table-field');
    }
  }

  // 3. Re-run rule detectors on the tag-masked output
  const probeUnit = buildUnitFromString('verify_probe', 'verify', textWithoutTags, { kind: 'page', page: 0 });
  for (const d of runDetectionEnsemble([probeUnit], { enablePropagation: false })) {
    if (d.score >= 0.89) {
      pushResidual(d.type, d.text, d.detector);
    }
  }

  return {
    passed: leaked.size === 0 && residual.length === 0,
    leakedValues: [...leaked],
    residualDetections: residual,
  };
}
