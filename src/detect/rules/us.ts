import type { Match, TextUnit } from '../../core/types';
import { hasNearbyKeyword, type Detector } from '../detector';
import { abaValid, einValid, itinValid, normalizeOcrDigits, ssnValid } from './checksums';

export const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY',
  'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH',
  'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'PR', 'VI', 'GU',
]);

const SSN_LABEL_RE = /\b(?:ssn|social\s+security|soc\.?\s*sec|taxpayer\s+id|tin|itin|box\s*a\b)\b/i;
const EIN_LABEL_RE = /\b(?:ein|employer\s+id(?:entification)?|payer'?s?\s+(?:tin|id)|fein|box\s*b\b)\b/i;
const ROUTING_LABEL_RE = /\b(?:routing|aba|rtn|transit)\b/i;
const BANK_ACCT_LABEL_RE = /\b(?:account\s*(?:number|no\.?|#)|acct\.?\s*(?:no\.?|#)|direct\s+deposit\s+account)\b/i;

export const usTaxIdDetector: Detector = {
  name: 'us:tax-ids',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Formatted SSN / ITIN: NNN-NN-NNNN or NNN NN NNNN (allowing OCR confusables O/I/l/S/B)
    const formatted9Re = /(?<![0-9A-Za-z])([0-9OIlSB]{3})[- ]([0-9OIlSB]{2})[- ]([0-9OIlSB]{4})(?![0-9A-Za-z])/g;
    let m: RegExpExecArray | null;
    while ((m = formatted9Re.exec(text)) !== null) {
      const hasOcrLetters = /[A-Za-z|]/.test(m[0]);
      const nearLabel = hasNearbyKeyword(unit, m.index, m.index + m[0].length, SSN_LABEL_RE, 72, 24);
      // If OCR letters were substituted, require either hyphen delimiter or SSN label context
      if (hasOcrLetters && !m[0].includes('-') && !nearLabel) continue;

      const norm = normalizeOcrDigits(m[1] + m[2] + m[3]);
      if (ssnValid(norm)) {
        out.push({
          start: m.index,
          end: m.index + m[0].length,
          type: 'SSN',
          score: nearLabel ? 0.99 : 0.94,
          detector: this.name,
        });
      } else if (itinValid(norm)) {
        out.push({
          start: m.index,
          end: m.index + m[0].length,
          type: 'ITIN',
          score: nearLabel ? 0.99 : 0.93,
          detector: this.name,
        });
      }
    }

    // 2. Unformatted 9-digit SSN / ITIN when adjacent to SSN/ITIN label (tight 80-char window normally;
    //    wider 320-char window ONLY inside Dependents tables; NEVER match 9-digit 1099-B CUSIPs!)
    const bare9Re = /(?<![0-9-])\b(\d{9})\b(?![0-9-])/g;
    while ((m = bare9Re.exec(text)) !== null) {
      const lineStart = text.lastIndexOf('\n', m.index) + 1;
      const lineEndIdx = text.indexOf('\n', m.index + 9);
      const sameLine = text.slice(lineStart, lineEndIdx < 0 ? text.length : lineEndIdx);
      const looksLikeSecurityRow =
        /\b\d{2}\/\d{2}\/\d{2,4}\b/.test(sameLine) && /\$[\d,]+|\b(?:INC|CORP|ETF|TRUST|FUND|CL\s+[A-Z])\b/i.test(sameLine);
      if (looksLikeSecurityRow) continue;
      if (hasNearbyKeyword(unit, m.index, m.index + 9, /\bcusip\b/i, 120, 40)) continue;

      const nearTightSsn = hasNearbyKeyword(unit, m.index, m.index + 9, SSN_LABEL_RE, 80, 24);
      const nearDependentSsn =
        hasNearbyKeyword(unit, m.index, m.index + 9, /\bdependents?\b/i, 360, 40) &&
        hasNearbyKeyword(unit, m.index, m.index + 9, SSN_LABEL_RE, 320, 24);
      if (nearTightSsn || nearDependentSsn) {
        if (ssnValid(m[1])) {
          out.push({ start: m.index, end: m.index + 9, type: 'SSN', score: 0.95, detector: this.name });
        } else if (itinValid(m[1])) {
          out.push({ start: m.index, end: m.index + 9, type: 'ITIN', score: 0.95, detector: this.name });
        }
      }
    }

    // 2b. Flattened IRS PDF comb-field SSNs: 9 single-spaced digits ("1 2 3 4 5 6 7 8 9"),
    //     including multi-row / adjacent dependent comb SSNs ("4 5 6 7 8 9 0 1 2 3 2 1 5 4 8 7 6 5")
    const comb9Re = /(?<![0-9])(\d(?: \d){8})(?![0-9])/g;
    while ((m = comb9Re.exec(text)) !== null) {
      const compact = m[1].replace(/ /g, '');
      const nearSsn = hasNearbyKeyword(unit, m.index, m.index + m[1].length, SSN_LABEL_RE, 340, 40);
      const nearRouting = hasNearbyKeyword(unit, m.index, m.index + m[1].length, ROUTING_LABEL_RE, 80, 32);
      if (nearRouting && abaValid(compact)) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'ROUTING', score: 0.98, detector: this.name });
      } else if (nearSsn) {
        if (ssnValid(compact)) {
          out.push({ start: m.index, end: m.index + m[1].length, type: 'SSN', score: 0.98, detector: this.name });
        } else if (itinValid(compact)) {
          out.push({ start: m.index, end: m.index + m[1].length, type: 'ITIN', score: 0.97, detector: this.name });
        }
      }
    }

    // 2c. Flattened PDF comb-field bank account numbers ("8 8 4 7 2 9 1 0 3 4") & 5-6 digit IRS PINs ("4 9 2 8 1", "6 5 4 3 2 1")
    const combAcctRe = /(?<![0-9])(\d(?: \d){4,16})(?![0-9])/g;
    while ((m = combAcctRe.exec(text)) !== null) {
      const compact = m[1].replace(/ /g, '');
      if (compact.length >= 6 && hasNearbyKeyword(unit, m.index, m.index + m[1].length, BANK_ACCT_LABEL_RE, 96, 56)) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'BANK_ACCOUNT', score: 0.95, detector: this.name });
      } else if (
        (compact.length === 5 || compact.length === 6) &&
        hasNearbyKeyword(
          unit,
          m.index,
          m.index + m[1].length,
          /\b(?:identity\s+protection\s+pin|personal\s+identification\s+number\s*\(pin\))|\(pin\)/i,
          140,
          32,
        )
      ) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'ID_OTHER', score: 0.95, detector: this.name });
      }
    }

    // 2d. Contiguous 5-6 digit IRS Identity Protection PIN / Third Party Designee PIN
    const pinRe = /\b(\d{5,6})\b/g;
    while ((m = pinRe.exec(text)) !== null) {
      if (
        hasNearbyKeyword(
          unit,
          m.index,
          m.index + m[1].length,
          /\b(?:identity\s+protection\s+pin|personal\s+identification\s+number\s*\(pin\))|\(pin\)/i,
          120,
          24,
        )
      ) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'ID_OTHER', score: 0.94, detector: this.name });
      }
    }

    // 3. Masked SSNs: XXX-XX-1234, ***-**-1234, •••-••-1234
    const maskedSsnRe = /(?:[Xx*•]{3}[- ][Xx*•]{2}[- ]\d{4})/g;
    while ((m = maskedSsnRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'SSN', score: 0.96, detector: this.name });
    }

    // 4. EIN: NN-NNNNNNN (also supports spaced hyphen "41 - 1492048" on 1099-B statements when near EIN/Payer ID label)
    const einRe = /(?<![0-9A-Za-z-])([0-9OIlS]{2})( ?- ?)([0-9OIlS]{7})(?![0-9A-Za-z-])/g;
    while ((m = einRe.exec(text)) !== null) {
      const hasOcr = /[A-Za-z]/.test(m[0]);
      const hasSpace = m[2].includes(' ');
      const nearEin = hasNearbyKeyword(unit, m.index, m.index + m[0].length, EIN_LABEL_RE, 96, 24);
      if ((hasOcr || hasSpace) && !nearEin) continue;
      const norm = normalizeOcrDigits(m[1] + m[3]);
      if (einValid(norm, nearEin)) {
        out.push({
          start: m.index,
          end: m.index + m[0].length,
          type: 'EIN',
          score: nearEin ? 0.99 : 0.9,
          detector: this.name,
        });
      }
    }

    // 4b. Unformatted 9-digit EIN when explicitly labeled ("Employer Identification Number (EIN): 130000000")
    bare9Re.lastIndex = 0;
    while ((m = bare9Re.exec(text)) !== null) {
      if (hasNearbyKeyword(unit, m.index, m.index + 9, EIN_LABEL_RE, 64, 16) && einValid(m[1], true)) {
        out.push({ start: m.index, end: m.index + 9, type: 'EIN', score: 0.96, detector: this.name });
      }
    }

    // 5. PTIN: P + 8 digits
    const ptinRe = /\bP\d{8}\b/g;
    while ((m = ptinRe.exec(text)) !== null) {
      const nearPtin = hasNearbyKeyword(unit, m.index, m.index + 9, /\b(?:ptin|preparer)\b/i, 64, 24);
      out.push({
        start: m.index,
        end: m.index + m[0].length,
        type: 'PTIN',
        score: nearPtin ? 0.99 : 0.85,
        detector: this.name,
      });
    }

    // 6. ABA Routing Number (9 digits passing 3-7-1 checksum, near routing/bank context)
    while ((m = bare9Re.exec(text)) !== null) {
      if (
        hasNearbyKeyword(unit, m.index, m.index + 9, ROUTING_LABEL_RE, 64, 24) &&
        abaValid(m[1])
      ) {
        out.push({ start: m.index, end: m.index + 9, type: 'ROUTING', score: 0.98, detector: this.name });
      }
    }

    // 7. Bank & Brokerage Account Numbers (supports colon or multi-space table rows like "Account   U98765432",
    //    as well as IBKR/brokerage transfer account IDs like "U98765432" or "MS87654321", while never touching 12-char ISINs!)
    const isIsinCode = (s: string) => /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s);
    const acctLineRe =
      /\b(?:account(?:[ \t]*(?:number|no\.?|#|id))?|acct\.?(?:[ \t]*(?:no\.?|#))?|direct[ \t]+deposit[ \t]+account|xfer[ \t]+account)(?:[ \t]*[:#-][ \t]*|[ \t]{2,})([A-Z]{0,4}\d[A-Z0-9*•-]{4,17})\b/gi;
    while ((m = acctLineRe.exec(text)) !== null) {
      const val = m[1];
      if (!/\d/.test(val) || isIsinCode(val)) continue;
      // Never misclassify a US phone number ("800-282-0829") as a bank account
      if (/^\d{3}-\d{3}-\d{4}$/.test(val)) continue;
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({
        start: valStart,
        end: valStart + val.length,
        type: 'BANK_ACCOUNT',
        score: 0.94,
        detector: this.name,
      });
    }

    // Brokerage account codes (IBKR U12345678 / DU12345678, or transfer account MS87654321 in Transfers section)
    const brokerAcctRe = /\b(D?U\d{7,9}|MS\d{7,10})\b/g;
    while ((m = brokerAcctRe.exec(text)) !== null) {
      const val = m[1];
      if (isIsinCode(val)) continue;
      const nearAcctOrXfer = hasNearbyKeyword(
        unit,
        m.index,
        m.index + val.length,
        /\b(?:account|transfers?|xfer|fop|acat)\b/i,
        180,
        40,
      );
      if (nearAcctOrXfer) {
        out.push({
          start: m.index,
          end: m.index + val.length,
          type: 'BANK_ACCOUNT',
          score: 0.93,
          detector: this.name,
        });
      }
    }

    if (
      (unit.kind === 'form' || unit.kind === 'cell') &&
      unit.context &&
      BANK_ACCT_LABEL_RE.test(unit.context) &&
      /^[A-Z0-9*• -]{5,20}$/i.test(text.trim()) &&
      /\d{3}/.test(text)
    ) {
      out.push({ start: 0, end: text.length, type: 'BANK_ACCOUNT', score: 0.94, detector: this.name });
    }

    // 8. IRS Notice / Letter references (CP2000, CP14, LTR 226J, etc.) & Transcript Tracking/Control Numbers
    const noticeRe = /\b(?:CP\s?\d{2,4}[A-Z]?|LTR\s?\d{3,4}[A-Z]?)\b/g;
    while ((m = noticeRe.exec(text)) !== null) {
      if (hasNearbyKeyword(unit, m.index, m.index + m[0].length, /\b(?:notice|irs|letter|ref)\b/i, 64, 32)) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOC_REF', score: 0.88, detector: this.name });
      }
    }

    const trackingRe =
      /\b(?:tracking[ \t]*(?:number|no\.?|#)|control[ \t]*(?:number|no\.?|#))(?:[ \t]*:[ \t]*|[ \t]{2,})([A-Z0-9-]{4,20}(?: [0-9]{4}){0,2})\b/gi;
    while ((m = trackingRe.exec(text)) !== null) {
      const val = m[1].trim();
      if ((val.match(/\d/g) ?? []).length < 5) continue;
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({ start: valStart, end: valStart + val.length, type: 'DOC_REF', score: 0.93, detector: this.name });
    }

    return out;
  },
};

export const usAddressZipDetector: Detector = {
  name: 'us:address-zip',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Street address (Title Case OR ALL-CAPS, optional trailing NE/NW/SE/SW, optional Apt/Suite, optional City, ST ZIP)
    //    (ignore regulatory broker masthead boilerplate lines like "Authorised and regulated by...")
    const streetRe =
      /\b\d{1,6}[ \t]+(?:[NSEW]\.?[ \t]+)?[A-Z][A-Za-z0-9.'-]+(?:[ \t]+[A-Z][A-Za-z0-9.'-]+){0,3}[ \t]+(?:Street|STREET|St|ST|Avenue|AVENUE|Ave|AVE|Road|ROAD|Rd|RD|Boulevard|BOULEVARD|Blvd|BLVD|Drive|DRIVE|Dr|DR|Lane|LANE|Ln|LN|Court|COURT|Ct|CT|Way|WAY|Place|PLACE|Pl|PL|Parkway|PARKWAY|Pkwy|PKWY|Circle|CIRCLE|Cir|CIR|Trail|TRAIL|Trl|TRL|Terrace|TERRACE|Ter|TER|Highway|HIGHWAY|Hwy|HWY)\b\.?(?:[ \t]+(?:NE|NW|SE|SW|N|S|E|W)\b\.?)?(?:,?[ \t]*(?:Apt|APT|Suite|SUITE|Ste|STE|Unit|UNIT|#)\.?[ \t]*[A-Za-z0-9-]+)?(?:,?[ \t]+[A-Z][A-Za-z .'-]{1,28},[ \t]*[A-Z]{2}[ \t]+\d{5}(?:[ \t]*-[ \t]*\d{4})?)?/g;
    let m: RegExpExecArray | null;
    while ((m = streetRe.exec(text)) !== null) {
      const lineSlice = text.slice(Math.max(0, m.index - 80), Math.min(text.length, m.index + m[0].length + 120));
      if (/\b(?:authorised\s+and\s+regulated\s+by|member\s+of\s+sipc|financial\s+conduct\s+authority)\b/i.test(lineSlice)) {
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.92, detector: this.name });
    }

    // 1b. US P.O. Box ("PO Box 505005", "P.O. Box 1234")
    const poBoxRe = /\bP\.?\s*O\.?\s+Box\s+\d{1,8}\b/gi;
    while ((m = poBoxRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.92, detector: this.name });
    }

    // 2. City, ST ZIP(+4) OR "NEW YORK NY 10004" (supports spaced ZIP+4 like "ATLANTA, GA 30328 - 0000" and "40233-500 5")
    const cityStateZipRe =
      /\b([A-Z][A-Za-z.'-]+(?: [A-Za-z.'-]+){0,2})(?:,[ \t]*| )([A-Z]{2})[ \t]+(\d{5}(?:[ \t]*-[ \t]*\d{3,4}(?: \d)?)?)\b/g;
    while ((m = cityStateZipRe.exec(text)) !== null) {
      if (!US_STATE_CODES.has(m[2])) continue;
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.91, detector: this.name });
      const zipStart = m.index + m[0].lastIndexOf(m[3]);
      out.push({ start: zipStart, end: zipStart + m[3].length, type: 'ZIP', score: 0.9, detector: this.name });
    }

    // 3. Standalone ZIP / ZIP+4 near ZIP label or state code (never equity quantities like "10000 UNITS")
    const zipRe = /\b(\d{5}(?:[ \t]*-[ \t]*\d{4})?)\b/g;
    while ((m = zipRe.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (/^[ \t]+(?:UNITS?|SHARES?|DOLLARS?|STOCKS?|OPTIONS?|BONDS?|PERCENT)\b/i.test(text.slice(end, end + 18))) {
        continue;
      }
      const before = text.slice(Math.max(0, start - 16), start);
      const stateBefore = /\b([A-Z]{2})\s+$/.exec(before);
      const hasState = Boolean(stateBefore && US_STATE_CODES.has(stateBefore[1]));
      const hasZipLabel = hasNearbyKeyword(unit, start, end, /\b(?:zip(?:\s*code)?|postal\s*code)\b/i, 40, 12);
      if (hasState || hasZipLabel) {
        out.push({ start, end, type: 'ZIP', score: 0.89, detector: this.name });
      }
    }

    return out;
  },
};

export const US_DETECTORS: Detector[] = [usTaxIdDetector, usAddressZipDetector];
