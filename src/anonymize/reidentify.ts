export interface ReidentifyReplacement {
  matched: string;
  canonicalTag: string;
  restored: string;
}

export interface ReidentifyResult {
  restoredText: string;
  restoredCount: number;
  replacements: ReidentifyReplacement[];
  unknownTags: string[];
}

/**
 * Normalize a placeholder token (`[[SSN_TAXPAYER]]`, `[ssn taxpayer]`, `Ssn-Taxpayer`)
 * into a canonical lookup key like `SSN_TAXPAYER`.
 */
export function normalizeTagLookupKey(rawTag: string): string {
  return rawTag
    .replace(/^\[+|\]+$/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_')
    .replace(/_+/g, '_');
}

const KNOWN_TAG_PREFIXES =
  /^(?:TAXPAYER|SPOUSE|DEPENDENT|EMPLOYER|PREPARER|BANK|PAYER|PERSON|ORG|SSN|ITIN|EIN|PTIN|ROUTING|BANK_ACCOUNT|IBAN|BIC|CARD|PHONE|EMAIL|URL|IP|DOB|NIR|FR_TAX_ID|FR_AVIS_REF|SIREN|SIRET|VAT|DOC_REF|ADDRESS|ZIP|ID_OTHER)(?:_[A-Z0-9]+)*$/;

/**
 * Local re-identification of LLM output text:
 * - Restores exact `[[TAG]]` occurrences.
 * - Tolerates LLM mutations: single-bracket `[TAG]`, lowercase/mixed-case `[[taxpayer]]`,
 *   space/hyphen separators `[[SSN TAXPAYER]]` / `[Person 1]`, and bare `SSN_TAXPAYER`.
 * - Flags invented/unknown `[[UNKNOWN_TAG]]` tokens without corrupting them.
 */
export function reidentifyText(
  llmOutput: string,
  tagMap: ReadonlyMap<string, string> | Record<string, string>,
): ReidentifyResult {
  const lookup = new Map<string, { canonicalTag: string; realValue: string }>();
  const entries = tagMap instanceof Map ? [...tagMap.entries()] : Object.entries(tagMap);

  for (const [rawTag, realValue] of entries) {
    if (!realValue) continue;
    const canonicalTag = rawTag.startsWith('[[') ? rawTag : `[[${normalizeTagLookupKey(rawTag)}]]`;
    lookup.set(normalizeTagLookupKey(rawTag), { canonicalTag, realValue });
  }

  const replacements: ReidentifyReplacement[] = [];
  const unknownSet = new Set<string>();

  // Pass 1: Double-bracket tags [[...]] (also strip trailing generalized metadata like " [age at 31 Dec 2025: 41]" if echoed)
  let text = llmOutput.replace(
    /\[\[\s*([A-Za-z0-9_ -]{2,52}?)\s*\]\](?:\s*\[(?:age at 31 Dec \d{4}: \d+|state: [A-Z]{2}|département: [0-9AB]{2,3}|country: [A-Z]{2})\])?/g,
    (fullMatch, inner: string) => {
      const key = normalizeTagLookupKey(inner);
      if (key === 'ZIP_REDACTED') return fullMatch;
      const hit = lookup.get(key);
      if (hit) {
        replacements.push({ matched: fullMatch, canonicalTag: hit.canonicalTag, restored: hit.realValue });
        return hit.realValue;
      }
      unknownSet.add(`[[${key}]]`);
      return fullMatch;
    },
  );

  // Pass 2: Single-bracket mutated tags [PERSON_1], [SSN TAXPAYER], [Taxpayer] (ignoring Markdown links [txt](url) and non-tags)
  text = text.replace(/(?<!\[)\[\s*([A-Za-z][A-Za-z0-9_ -]{1,44}?)\s*\](?!\]|\()/g, (fullMatch, inner: string) => {
    // Ignore generalized annotations like [state: MA] or [age at ...]
    if (inner.includes(':')) return fullMatch;
    const key = normalizeTagLookupKey(inner);
    const hit = lookup.get(key);
    if (hit) {
      replacements.push({ matched: fullMatch, canonicalTag: hit.canonicalTag, restored: hit.realValue });
      return hit.realValue;
    }
    if (KNOWN_TAG_PREFIXES.test(key) && key.includes('_')) {
      unknownSet.add(`[[${key}]]`);
    }
    return fullMatch;
  });

  // Pass 3: Bare unbracketed tags with underscores (e.g. SSN_TAXPAYER, EMPLOYER_1, PERSON_1) when in lookup
  text = text.replace(/(?<![[\w])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?![\]\w])/g, (fullMatch, token: string) => {
    const key = normalizeTagLookupKey(token);
    const hit = lookup.get(key);
    if (hit) {
      replacements.push({ matched: fullMatch, canonicalTag: hit.canonicalTag, restored: hit.realValue });
      return hit.realValue;
    }
    return fullMatch;
  });

  return {
    restoredText: text,
    restoredCount: replacements.length,
    replacements,
    unknownTags: [...unknownSet],
  };
}
