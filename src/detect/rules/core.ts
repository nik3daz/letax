import { findPhoneNumbersInText } from 'libphonenumber-js';
import type { Match, TextUnit } from '../../core/types';
import { hasNearbyKeyword, type Detector } from '../detector';
import { ibanValid, luhnValid, normalizeOcrDigits, siretValid } from './checksums';

const IBAN_COUNTRY_LEN: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22,
  CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22,
  GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30,
  KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31,
  MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24,
  SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

const BOILERPLATE_LEGAL_RE =
  /\b(?:available\s+on\s+our\s+website|help\s+desk\s+at|customer\s+service\s+team|contact\s+ibuk|authorised\s+and\s+regulated\s+by|personal\s+inspection\s+at|document\s+library\s+on|questions\s+call|appelez\s+le|impots\.gouv\.fr|service-public\.fr|garantiedesdepots\.fr|orias\.fr|irs\.gov|immatricul[eé]e?\s+au\s+rcs|soci[eé]t[eé]\s+anonyme\s+au\s+capital|autorit[eé]\s+de\s+contr[oô]le\s+prudentiel|acpr|orias)\b/i;

export const emailUrlIpDetector: Detector = {
  name: 'core:email-url-ip',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    const emailRe = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g;
    let m: RegExpExecArray | null;
    while ((m = emailRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'EMAIL', score: 0.99, detector: this.name });
    }

    const urlRe = /\bhttps?:\/\/[^\s<>()"']+/gi;
    while ((m = urlRe.exec(text)) !== null) {
      const cleaned = m[0].replace(/[.,;:!?)]+$/, '');
      // Skip public institution helpdesk/disclosure URLs in boilerplate legal notes
      const lineCtx = text.slice(Math.max(0, m.index - 90), Math.min(text.length, m.index + cleaned.length + 40));
      if (BOILERPLATE_LEGAL_RE.test(lineCtx)) continue;
      out.push({ start: m.index, end: m.index + cleaned.length, type: 'URL', score: 0.96, detector: this.name });
    }

    const ipRe = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
    while ((m = ipRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'IP', score: 0.88, detector: this.name });
    }

    return out;
  },
};

export const ibanBicCardDetector: Detector = {
  name: 'core:iban-bic-card',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Full IBAN: scan candidate country + check digits, then consume exact country length
    const ibanHeadRe = /\b([A-Z]{2})([0-9OIlS]{2})(?=[\s-]?[A-Z0-9])/g;
    let m: RegExpExecArray | null;
    while ((m = ibanHeadRe.exec(text)) !== null) {
      const cc = m[1];
      const expectedLen = IBAN_COUNTRY_LEN[cc];
      if (!expectedLen) continue;

      let pos = m.index;
      let alnumCount = 0;
      let rawChars = '';
      let lineWraps = 0;
      while (pos < text.length && alnumCount < expectedLen) {
        const ch = text[pos];
        if (/[A-Za-z0-9|]/.test(ch)) {
          rawChars += ch;
          alnumCount++;
          pos++;
        } else if (ch === ' ' || ch === '-') {
          // Stop on multi-column table separation (2+ spaces)
          if (ch === ' ' && text[pos + 1] === ' ') break;
          pos++;
        } else if ((ch === '\n' || ch === '\r') && alnumCount >= 8 && lineWraps === 0) {
          // Allow single line-wrapped IBAN (common in French payslip virement boxes)
          lineWraps++;
          pos++;
          while (pos < text.length && (text[pos] === '\n' || text[pos] === '\r' || text[pos] === ' ' || text[pos] === '\t')) {
            pos++;
          }
        } else {
          break;
        }
      }

      if (alnumCount !== expectedLen) continue;
      if (pos < text.length && /[A-Za-z0-9]/.test(text[pos])) continue;

      const candidate = cc + normalizeOcrDigits(rawChars.slice(2)).toUpperCase();
      if (ibanValid(candidate)) {
        out.push({ start: m.index, end: pos, type: 'IBAN', score: 0.99, detector: this.name });
      }
    }

    // 1b. Masked IBAN / Bank Account:
    //     - Spaced/grouped masked IBAN ("FR76 1009 6000 500X XXXX XXX4 321")
    //     - Contiguous masked account ("XXXXXXXX9K7P", "****1234", "XXXXXX7890")
    const maskedSpacedIbanRe = /\b([A-Z]{2}\d{2}(?:[ -]?[0-9X*•]{3,5}){3,7})\b/g;
    while ((m = maskedSpacedIbanRe.exec(text)) !== null) {
      const val = m[1];
      const cc = val.slice(0, 2);
      if (!IBAN_COUNTRY_LEN[cc]) continue;
      const maskCount = (val.match(/[X*•]/g) ?? []).length;
      const digitCount = (val.match(/\d/g) ?? []).length;
      if (maskCount >= 3 && digitCount >= 4) {
        out.push({ start: m.index, end: m.index + val.length, type: 'IBAN', score: 0.98, detector: this.name });
      }
    }

    const maskedAcctRe = /(?<![A-Za-z0-9])([Xx*•]{4,}[A-Z0-9]{2,10})\b/g;
    while ((m = maskedAcctRe.exec(text)) !== null) {
      const val = m[1];
      // Require at least one digit in the unmasked suffix so pure "XXXXXXX" placeholders don't match
      if (!/\d/.test(val)) continue;
      const nearIban = hasNearbyKeyword(unit, m.index, m.index + val.length, /\biban\b/i, 120, 24);
      out.push({
        start: m.index,
        end: m.index + val.length,
        type: nearIban ? 'IBAN' : 'BANK_ACCOUNT',
        score: 0.95,
        detector: this.name,
      });
    }

    // 2. BIC / SWIFT (require tight BIC/SWIFT/bank-code context and reject common 8-letter dictionary words like "INSTITUT")
    const bicStrictContextRe = /\b(?:bic|swift|code\s+banque|identifiant\s+de\s+la\s+banque|bank\s+identifier)\b/i;
    const bicLooseContextRe = /\b(?:iban|rib)\b/i;
    const BIC_DICTIONARY_STOPWORDS = new Set([
      'INSTITUT', 'SECURITY', 'POSITION', 'IDENTITY', 'ACTIVITY', 'PRIORITY', 'BENEFITS', 'CREDITED',
      'DEPOSITS', 'INTEREST', 'BUSINESS', 'RESIDENT', 'ACCIDENT', 'EVIDENCE', 'DOCUMENT', 'ELEMENTS',
      'GENERALE', 'CENTRALE', 'VERIFIED', 'CERTIFIE', 'MODIFIED', 'NOTIFIED', 'SPECIFIE', 'QUALIFIE',
      'CAPITALE', 'MONETARY', 'VALIDITY', 'CAPACITY', 'QUANTITY', 'FACILITY', 'MAJORITY', 'MINORITY',
      'OPTIONAL', 'INTERNAL', 'EXTERNAL', 'REVENUES', 'CREDITOR', 'DIRECTLY', 'ADVISORY', 'ACCOUNTS',
    ]);
    const bicRe = /\b[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/g;
    while ((m = bicRe.exec(text)) !== null) {
      if (BIC_DICTIONARY_STOPWORDS.has(m[0])) continue;
      const cc = m[0].slice(4, 6);
      if (!IBAN_COUNTRY_LEN[cc] && cc !== 'US' && cc !== 'CA') continue;
      const hasStrictBicCtx = hasNearbyKeyword(unit, m.index, m.index + m[0].length, bicStrictContextRe, 64, 32);
      // Only accept loose IBAN/RIB context on the SAME line (prevents page-header "IBAN" matching an org name 2 lines down)
      const lineStart = text.lastIndexOf('\n', m.index) + 1;
      const lineEndIdx = text.indexOf('\n', m.index + m[0].length);
      const sameLine = text.slice(lineStart, lineEndIdx < 0 ? text.length : lineEndIdx);
      const hasSameLineIbanCtx = bicLooseContextRe.test(sameLine);
      if (hasStrictBicCtx || hasSameLineIbanCtx) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'BIC', score: 0.9, detector: this.name });
      }
    }

    // 3. Payment cards (13–19 digits passing Luhn, single-space or hyphen only, never across table columns)
    const cardRe = /\b(?:\d[ -]?){12,18}\d\b/g;
    while ((m = cardRe.exec(text)) !== null) {
      if (/\s{2,}/.test(m[0])) continue;
      const digits = m[0].replace(/\D/g, '');
      if (digits.length < 13 || digits.length > 19) continue;
      if (
        digits.length === 14 &&
        siretValid(digits) &&
        hasNearbyKeyword(unit, m.index, m.index + m[0].length, /\b(?:siret|siren|rcs|employeur|établissement)\b/i)
      ) {
        continue;
      }
      if (
        digits.length === 13 &&
        hasNearbyKeyword(unit, m.index, m.index + m[0].length, /\b(?:fiscal|spi|nir|sécurité|avis)\b/i)
      ) {
        continue;
      }
      const hasCardPrefix = /^[3456]/.test(digits);
      const hasCardLabel = hasNearbyKeyword(
        unit,
        m.index,
        m.index + m[0].length,
        /\b(?:card|visa|mastercard|amex|carte\s+bancaire|cb)\b/i,
      );
      if ((hasCardPrefix || hasCardLabel) && luhnValid(digits)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'CARD', score: 0.93, detector: this.name });
      }
    }

    return out;
  },
};

const PHONE_LABEL_RE = /\b(?:phone|tel|t[eé]l[eé]phone|mobile|cell|fax)\b/i;

export const phoneDetector: Detector = {
  name: 'core:phone',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const seen = new Set<string>();
    const text = unit.text;

    for (const defaultCountry of ['US', 'FR'] as const) {
      for (const found of findPhoneNumbersInText(text, defaultCountry)) {
        const start = found.startsAt;
        const end = found.endsAt;
        const raw = text.slice(start, end);
        const trimmed = raw.trim();
        const key = `${start}:${end}`;
        if (seen.has(key)) continue;

        // 1. Never allow phone matches to span multi-column table gaps (2+ spaces), newlines, or thousand-commas
        if (/\s{2,}|\r|\n|,/.test(raw)) continue;

        // 2. Reject mid-number slices (e.g. "56" sliced from "70,812.56", "2,093" before ".41", or "-1.62")
        const prevCh = start > 0 ? text[start - 1] : '';
        const nextCh = end < text.length ? text[end] : '';
        const nextTwo = text.slice(end, Math.min(text.length, end + 2));
        if (/[0-9.,$]/.test(prevCh)) continue;
        if (prevCh === '-' && !trimmed.startsWith('+')) continue;
        if (/[0-9]/.test(nextCh) || /^[.,]\d/.test(nextTwo)) continue;

        // 3. Reject decimal floats ("139.751128", "0.790832662"), ISO dates ("2025-03-17"), and flattened PDF comb-field single-spaced digits ("1 2 3 4 5 6 7 8 9")
        if (/^\d+\.\d+$/.test(trimmed)) continue;
        if (/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/.test(raw)) continue;
        if (/^\d(?: \d){5,}$/.test(trimmed)) continue;

        // 4. Skip currency symbols, SSN/EIN/ZIP+4 shapes, account numbers ("Compte 12345678 90"), and legal/helpline disclaimers
        const around = text.slice(Math.max(0, start - 90), Math.min(text.length, end + 30));
        const beforeShort = text.slice(Math.max(0, start - 24), start);
        if (/[$€]/.test(text.slice(Math.max(0, start - 4), Math.min(text.length, end + 4)))) continue;
        if (/^\d{3}-\d{2}-\d{4}$/.test(trimmed) || /^\d{2}\s*-\s*\d{7}$/.test(trimmed)) continue;
        // Reject US ZIP+4 codes ("30328 - 0000", "75379-9060", "40233-500 5") — never a phone number!
        if (/^\d{5}\s*-\s*\d[\d ]{2,5}\d$/.test(trimmed)) continue;
        if (/\b(?:compte|account|acct|contrat|police|mandat|fip|avis|rcs|siren|siret|num[eé]ro)\s*(?:n[°o])?\s*:?\s*$/i.test(beforeShort)) continue;
        if (BOILERPLATE_LEGAL_RE.test(around)) continue;
        // Skip public toll-free/tax helplines (FR 0 80x / 0 810 / 0 811 DGFiP numbers, US 1-800/877/888)
        const compactPhone = trimmed.replace(/[\s.-]/g, '');
        if (
          /^(?:(?:\+?33)?0?8(?:0\d|1[01])\d{6}|18(?:00|77|88|66|55|44|33)\d{7})$/.test(compactPhone) ||
          /^(?:0\s*8(?:0\d|1[01])|1[- ]?8(?:00|77|88|66|55|44|33))\b/.test(trimmed)
        ) {
          continue;
        }

        // 5. Bare contiguous integer strings (e.g. 9-digit security Conids "238760476") require an explicit phone label
        const nearPhoneLabel = hasNearbyKeyword(unit, start, end, PHONE_LABEL_RE, 48, 16);
        if (/^\d+$/.test(trimmed) && !nearPhoneLabel) continue;

        seen.add(key);
        out.push({ start, end, type: 'PHONE', score: 0.92, detector: this.name });
      }
    }

    // Fallback US (617) 555-0142 test numbers and FR 01 23 45 67 89 spaced numbers (single space/dot/hyphen only)
    const fallbackPhoneRe =
      /(?:\+1[ .-]?)?\(\d{3}\)[ .-]?\d{3}[ .-]?\d{4}\b|\b(?:\+33[ .-]?0?|0)[1-9](?:[ .-]\d{2}){4}\b/g;
    let m: RegExpExecArray | null;
    while ((m = fallbackPhoneRe.exec(text)) !== null) {
      const key = `${m.index}:${m.index + m[0].length}`;
      if (seen.has(key)) continue;
      const prevCh = m.index > 0 ? text[m.index - 1] : '';
      const nextTwo = text.slice(m.index + m[0].length, m.index + m[0].length + 2);
      if (/[0-9.,-]/.test(prevCh) || /^[.,]\d/.test(nextTwo)) continue;
      const compactFb = m[0].replace(/[\s.-]/g, '');
      if (/^(?:(?:\+?33)?0?8(?:0\d|1[01])\d{6})$/.test(compactFb)) continue;
      const around = text.slice(Math.max(0, m.index - 90), Math.min(text.length, m.index + m[0].length + 30));
      if (BOILERPLATE_LEGAL_RE.test(around)) continue;
      seen.add(key);
      out.push({ start: m.index, end: m.index + m[0].length, type: 'PHONE', score: 0.9, detector: this.name });
    }

    return out;
  },
};

const DOB_CONTEXT_RE =
  /\b(?:dob|date\s+of\s+birth|birth\s*date|born|date\s+de\s+naissance|n[eé]\(e\)\s+le|n[eé]e?\s+le|naissance)\b/i;

const MONTHS_WORD_RE =
  '(?:jan(?:uary|vier)?|feb(?:ruary)|f[eé]vr(?:ier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|jun(?:e)?|juin|jul(?:y)?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sep(?:t(?:ember|embre)?)?|oct(?:ober|obre)?|nov(?:ember|embre)?|dec(?:ember)?|d[eé]c(?:embre)?)';

export const dobDetector: Detector = {
  name: 'core:dob',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    const numericDateRe =
      /\b(?:\d{4}[/-](?:0[1-9]|1[0-2])[/-](?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[/. -](?:0?[1-9]|1[0-2])[/. -](?:19\d{2}|20[0-2]\d)|(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19\d{2}|20[0-2]\d))\b/g;

    const isStaticEligibilityCutoff = (idx: number): boolean => {
      const pre = text.slice(Math.max(0, idx - 26), idx);
      return /\bborn\s+(?:before|after|on\s+or\s+before|on\s+or\s+after)\s+$/i.test(pre);
    };

    let m: RegExpExecArray | null;
    while ((m = numericDateRe.exec(text)) !== null) {
      if (isStaticEligibilityCutoff(m.index)) continue;
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, DOB_CONTEXT_RE, 64, 24)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOB', score: 0.95, detector: this.name });
      }
    }

    const wordDateRe = new RegExp(
      `\\b(?:\\d{1,2}\\s+${MONTHS_WORD_RE}\\s+(?:19\\d{2}|20[0-2]\\d)|${MONTHS_WORD_RE}\\s+\\d{1,2},?\\s+(?:19\\d{2}|20[0-2]\\d))\\b`,
      'gi',
    );
    while ((m = wordDateRe.exec(text)) !== null) {
      if (isStaticEligibilityCutoff(m.index)) continue;
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, DOB_CONTEXT_RE, 64, 24)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOB', score: 0.95, detector: this.name });
      }
    }

    return out;
  },
};

/**
 * International / European (Swiss, German, Austrian) addresses & labeled Employee/Personnel IDs:
 * - Germanic street-first format: `Bahnhofstrasse 25`, `Europa-Platz 1`, `Hauptstraße 12a`
 * - Swiss/AT/BE 4-digit postal code + city (`8004 Zürich`, `1204 Genève`, `CH-8004 Zurich`)
 * - Labeled Employee / Staff / Matricule IDs (`Employee ID: 847466`, `Matricule : 004821`)
 */
export const intlAddressAndIdDetector: Detector = {
  name: 'core:intl-address-id',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Germanic / Swiss / compound street + house number ("Bahnhofstrasse 25", "Europa-Platz 1", "Samplestreet 1")
    const deChStreetRe =
      /\b[A-ZÄÖÜ][A-Za-zÄÖÜäöüß-]*(?:[Ss]trasse|[Ss]traße|[Ss]treet|[Pp]latz|[Ww]eg|[Gg]asse|[Aa]llee|[Qq]uai|[Rr]ing|[Dd]amm|[Uu]fer|[Ss]teig)[ \t]+\d{1,4}[a-zA-Z]?\b/g;
    let m: RegExpExecArray | null;
    while ((m = deChStreetRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.93, detector: this.name });
    }

    // 2. Swiss / European 4-digit postal code + known city (or CH-NNNN prefix)
    const chPostalCityRe =
      /\b(?:CH-)?([1-9]\d{3})[ \t]+(Zürich|Zurich|Genève|Geneva|Basel|Bern|Lausanne|Zug|Zoug|Winterthur|Luzern|Lucerne|St\.[ \t]*Gallen|Lugano|Biel|Bienne|Thun|Köniz|Fribourg|Schaffhausen|Chur|Neuchâtel|Vernier|Uster|Sion|Lancy|Yverdon|Nyon|Vevey|Montreux|Meyrin|Carouge|Baar|Kloten|Opfikon|Adliswil|Horgen|Thalwil|Küsnacht|Zollikon|Meilen|Wien|Vienna|Bruxelles|Brussels|Luxembourg)\b/g;
    while ((m = chPostalCityRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.92, detector: this.name });
    }

    // 3. Labeled Employee / Personnel / Staff / Matricule / N° de salarié ID
    //    ("Employee ID: 847466", "Matricule : 88412", "NO DE SALARIE : 00084219 EK00091234")
    const empIdRe =
      /\b(?:employee[ \t]*(?:id|no\.?|number|#)|personnel[ \t]*(?:id|no\.?|number)|staff[ \t]*id|matricule|n[°o][ \t]+(?:de[ \t]+)?salari[eé])[ \t]*(?::[ \t]*|[ \t]{2,})([A-Z0-9-]{4,16}(?: [A-Z0-9-]{4,16})?)\b/gi;
    while ((m = empIdRe.exec(text)) !== null) {
      const val = m[1].trim();
      if (!/\d/.test(val)) continue;
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({ start: valStart, end: valStart + val.length, type: 'ID_OTHER', score: 0.94, detector: this.name });
    }

    return out;
  },
};

export const CORE_DETECTORS: Detector[] = [
  emailUrlIpDetector,
  ibanBicCardDetector,
  phoneDetector,
  dobDetector,
  intlAddressAndIdDetector,
];
