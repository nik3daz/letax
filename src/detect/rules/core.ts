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

    // 1. IBAN: scan candidate country + check digits, then consume exact country length
    const ibanHeadRe = /\b([A-Z]{2})([0-9OIlS]{2})(?=[\s-]?[A-Z0-9])/g;
    let m: RegExpExecArray | null;
    while ((m = ibanHeadRe.exec(text)) !== null) {
      const cc = m[1];
      const expectedLen = IBAN_COUNTRY_LEN[cc];
      if (!expectedLen) continue;

      let pos = m.index;
      let alnumCount = 0;
      let rawChars = '';
      while (pos < text.length && alnumCount < expectedLen) {
        const ch = text[pos];
        if (/[A-Za-z0-9|]/.test(ch)) {
          rawChars += ch;
          alnumCount++;
          pos++;
        } else if (ch === ' ' || ch === '-' || ch === '\n') {
          // Stop if double newline
          if (ch === '\n' && text[pos + 1] === '\n') break;
          pos++;
        } else {
          break;
        }
      }

      if (alnumCount !== expectedLen) continue;
      // Next char must not be alphanumeric (word boundary)
      if (pos < text.length && /[A-Za-z0-9]/.test(text[pos])) continue;

      const candidate = cc + normalizeOcrDigits(rawChars.slice(2)).toUpperCase();
      if (ibanValid(candidate)) {
        out.push({ start: m.index, end: pos, type: 'IBAN', score: 0.99, detector: this.name });
      }
    }

    // 2. BIC / SWIFT (require nearby BIC/SWIFT/IBAN/RIB/Bank context so 8-letter uppercase words aren't flagged)
    const bicContextRe = /\b(?:bic|swift|iban|rib|code\s+banque|bank\s+identifier)\b/i;
    const bicRe = /\b[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/g;
    while ((m = bicRe.exec(text)) !== null) {
      const cc = m[0].slice(4, 6);
      if (!IBAN_COUNTRY_LEN[cc] && cc !== 'US' && cc !== 'CA') continue;
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, bicContextRe, 64, 32)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'BIC', score: 0.9, detector: this.name });
      }
    }

    // 3. Payment cards (13–19 digits passing Luhn, excluding 14-digit French SIRET context)
    const cardRe = /\b(?:\d[ -]?){12,18}\d\b/g;
    while ((m = cardRe.exec(text)) !== null) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length < 13 || digits.length > 19) continue;
      // Avoid flagging 13-digit French SPI / NIR or 14-digit SIRET as credit card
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
      // Require valid card IIN prefix (3=Amex/Diners, 4=Visa, 5=MC, 6=Discover) or explicit card label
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
        const key = `${start}:${end}`;
        if (seen.has(key)) continue;
        // Skip currency or SSN/EIN/SIRET shapes
        if (/[$€]/.test(text.slice(Math.max(0, start - 3), Math.min(text.length, end + 3)))) continue;
        if (/^\d{3}-\d{2}-\d{4}$/.test(raw.trim()) || /^\d{2}-\d{7}$/.test(raw.trim())) continue;
        seen.add(key);
        out.push({ start, end, type: 'PHONE', score: 0.92, detector: this.name });
      }
    }

    // Fallback US 555 test phone numbers (libphonenumber rejects 555-01xx fictitious numbers!) and FR 01..09 spaced numbers
    const fallbackPhoneRe =
      /(?:\+1[\s.-]?)?\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}\b|\b(?:\+33[\s.-]?0?|0)[1-9](?:[\s.-]\d{2}){4}\b/g;
    let m: RegExpExecArray | null;
    while ((m = fallbackPhoneRe.exec(text)) !== null) {
      const key = `${m.index}:${m.index + m[0].length}`;
      if (seen.has(key)) continue;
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

    let m: RegExpExecArray | null;
    while ((m = numericDateRe.exec(text)) !== null) {
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, DOB_CONTEXT_RE, 64, 24)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOB', score: 0.95, detector: this.name });
      }
    }

    const wordDateRe = new RegExp(
      `\\b(?:\\d{1,2}\\s+${MONTHS_WORD_RE}\\s+(?:19\\d{2}|20[0-2]\\d)|${MONTHS_WORD_RE}\\s+\\d{1,2},?\\s+(?:19\\d{2}|20[0-2]\\d))\\b`,
      'gi',
    );
    while ((m = wordDateRe.exec(text)) !== null) {
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, DOB_CONTEXT_RE, 64, 24)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOB', score: 0.95, detector: this.name });
      }
    }

    return out;
  },
};

export const CORE_DETECTORS: Detector[] = [emailUrlIpDetector, ibanBicCardDetector, phoneDetector, dobDetector];
