import { US_STATE_CODES } from '../detect/rules/us';

const WORD_MONTHS: Record<string, number> = {
  jan: 1, january: 1, janvier: 1,
  feb: 2, february: 2, fev: 2, fevr: 2, fevrier: 2, févr: 2, février: 2,
  mar: 3, march: 3, mars: 3,
  apr: 4, april: 4, avr: 4, avril: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juin: 6,
  jul: 7, july: 7, juil: 7, juillet: 7,
  aug: 8, august: 8, aout: 8, août: 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, december: 12, déc: 12, decembre: 12, décembre: 12,
};

export function parseBirthYear(rawDob: string): number | undefined {
  const s = rawDob.trim();
  const iso = /^(\d{4})[/-]\d{1,2}[/-]\d{1,2}$/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    return y >= 1900 && y <= 2100 ? y : undefined;
  }
  const slash = /^\d{1,2}[/. -]\d{1,2}[/. -](\d{4})$/.exec(s);
  if (slash) {
    const y = Number(slash[1]);
    return y >= 1900 && y <= 2100 ? y : undefined;
  }
  const wordMatch = /\b(19\d{2}|20\d{2})\b/.exec(s);
  if (wordMatch) {
    const lower = s.toLowerCase();
    if (Object.keys(WORD_MONTHS).some((m) => lower.includes(m))) {
      return Number(wordMatch[1]);
    }
  }
  return undefined;
}

export function generalizeDob(
  rawDob: string,
  taxYear: number,
  tag: string,
): { display: string; age?: number; birthYear?: number } {
  const birthYear = parseBirthYear(rawDob);
  if (birthYear === undefined || birthYear > taxYear) {
    return { display: tag };
  }
  const age = taxYear - birthYear;
  return {
    display: `${tag} [age at 31 Dec ${taxYear}: ${age}]`,
    age,
    birthYear,
  };
}

export function generalizeAddress(
  rawAddress: string,
  tag: string,
): { display: string; state?: string; departement?: string } {
  // Check US state abbreviation before ZIP or at end of address
  const usMatch = /,\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?\b/.exec(rawAddress);
  if (usMatch && US_STATE_CODES.has(usMatch[1])) {
    return {
      display: `${tag} [state: ${usMatch[1]}]`,
      state: usMatch[1],
    };
  }

  // Check French 5-digit code postal -> département (971..976 overseas = 3 digits + 2 digits; mainland = 2 digits + 3 digits)
  const frMatch = /\b((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3})|(?:97[1-6]\d{2}))\b/.exec(rawAddress);
  if (frMatch) {
    const cp = frMatch[1];
    const dept = cp.startsWith('97') ? cp.slice(0, 3) : cp.slice(0, 2);
    return {
      display: `${tag} [département: ${dept}]`,
      departement: dept,
    };
  }

  // 3. Swiss postal code + city ("8004 Zürich", "1204 Genève", "CH-8004 Zurich")
  if (
    /\b(?:CH-)?[1-9]\d{3}[ \t]+(?:Zürich|Zurich|Genève|Geneva|Basel|Bern|Lausanne|Zug|Winterthur|Luzern|Lucerne|Lugano)\b/i.test(
      rawAddress,
    )
  ) {
    return {
      display: `${tag} [country: CH]`,
    };
  }

  return { display: tag };
}

export function generalizeIban(rawIban: string, tag: string): string {
  const compact = rawIban.replace(/[\s-]/g, '').toUpperCase();
  const cc = /^[A-Z]{2}/.exec(compact)?.[0];
  return cc ? `${tag} [country: ${cc}]` : tag;
}

/**
 * Drop gender-revealing civilities immediately preceding an anonymized person placeholder
 * (DESIGN.md §6A.3: "Civility (M./Mme, né/née) dropped by default").
 */
export function stripAdjacentCivilities(text: string): string {
  return text
    .replace(
      /\b(?:M\.\s+ou\s+Mme|M\s+OU\s+MME|Monsieur\s+ou\s+Madame|Monsieur|Madame|Mademoiselle|Mlle\.?|Mme\.?|M\.|Mr\.|Mrs\.|Ms\.)\s+(?=\[\[(?:TAXPAYER|SPOUSE|DEPENDENT|PREPARER|PERSON))/g,
      '',
    )
    .replace(/\b(?:n[eé]\(e\)|n[eé]e|n[eé])\s+le\b/gi, 'DOB:');
}

/**
 * Optional "general advice" quasi-identifier mitigation: round currency amounts to the nearest 100.
 */
export function roundAmountsToNearest100(text: string): string {
  // US $ amounts: $128,437.52 -> $128,400
  const usRounded = text.replace(/\$\s*(-?\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/g, (full, numStr: string) => {
    const val = Number(numStr.replace(/,/g, ''));
    if (!Number.isFinite(val)) return full;
    const rounded = Math.round(val / 100) * 100;
    return '$' + rounded.toLocaleString('en-US');
  });

  // FR € / EUR amounts: 52 438,20 € -> 52 400 €
  return usRounded.replace(
    /(-?\d{1,3}(?:[\s\u00a0.]\d{3})*(?:,\d{2})?)\s*(€|\bEUR\b)/g,
    (full, numStr: string, unit: string) => {
      const normalized = numStr.replace(/[\s\u00a0.]/g, '').replace(',', '.');
      const val = Number(normalized);
      if (!Number.isFinite(val)) return full;
      const rounded = Math.round(val / 100) * 100;
      const formatted = rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      return `${formatted} ${unit}`;
    },
  );
}
