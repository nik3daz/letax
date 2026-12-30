// Checksum / validity helpers for US & FR identifier recognizers.

export const digitsOnly = (s: string) => s.replace(/\D/g, '');

/**
 * Normalize common OCR digit confusables inside candidate numeric/ID strings:
 * O/o -> 0, I/l/| -> 1, S -> 5, B -> 8.
 */
export function normalizeOcrDigits(s: string): string {
  return s
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/S/g, '5')
    .replace(/B/g, '8');
}

/** Luhn (mod 10) — credit cards, SIREN, SIRET. */
export function luhnValid(num: string): boolean {
  const d = digitsOnly(num);
  if (d.length < 2) return false;
  let sum = 0;
  let dbl = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const IBAN_LENGTHS: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22,
  CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22,
  GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30,
  KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31,
  MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24,
  SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

export function ibanValid(raw: string): boolean {
  const s = raw.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(s)) return false;
  const len = IBAN_LENGTHS[s.slice(0, 2)];
  if (!len || s.length !== len) return false;
  const re = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of re) {
    const v = ch >= 'A' ? (ch.charCodeAt(0) - 55).toString() : ch;
    for (const c of v) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** US ABA routing number: 3-7-1 weighted checksum + valid Federal Reserve prefix. */
export function abaValid(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 9) return false;
  const w = [3, 7, 1, 3, 7, 1, 3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (d.charCodeAt(i) - 48) * w[i];
  if (sum === 0) return false;
  const prefix = Number(d.slice(0, 2));
  const validPrefix =
    (prefix >= 0 && prefix <= 12) ||
    (prefix >= 21 && prefix <= 32) ||
    (prefix >= 61 && prefix <= 72) ||
    prefix === 80;
  return sum % 10 === 0 && validPrefix;
}

/**
 * US SSN structural validity (SSA rules; excludes ITIN range 9xx, except SSA's
 * documented reserved fictitious advertising range 987-65-4320..987-65-4329 used in synthetic fixtures).
 */
export function ssnValid(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 9) return false;
  if (/^98765432\d$/.test(d)) return true;
  const area = d.slice(0, 3);
  const group = d.slice(3, 5);
  const serial = d.slice(5);
  if (area === '000' || area === '666' || area[0] === '9') return false;
  if (group === '00' || serial === '0000') return false;
  return true;
}

/** US ITIN: 9xx-[50-65|70-88|90-92|94-99]-xxxx (excluding synthetic SSN range 987-65-432x). */
export function itinValid(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 9 || d[0] !== '9') return false;
  if (/^98765432\d$/.test(d)) return false;
  const g = Number(d.slice(3, 5));
  return (g >= 50 && g <= 65) || (g >= 70 && g <= 88) || (g >= 90 && g <= 92) || (g >= 94 && g <= 99);
}

// IRS EIN campus prefixes (publicly documented valid prefixes).
const EIN_PREFIXES = new Set(
  (
    '01 02 03 04 05 06 10 11 12 13 14 15 16 20 21 22 23 24 25 26 27 30 31 32 33 34 35 36 37 38 39 ' +
    '40 41 42 43 44 45 46 47 48 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 71 72 73 74 75 76 77 ' +
    '80 81 82 83 84 85 86 87 88 90 91 92 93 94 95 98 99'
  ).split(' '),
);

export function einValid(raw: string, allowZeroSuffix = false): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 9) return false;
  if (!allowZeroSuffix && d.slice(2) === '0000000') return false;
  return EIN_PREFIXES.has(d.slice(0, 2));
}

/**
 * French NIR (n° de sécurité sociale): 13 chars + 2-digit key.
 * key = 97 - (NIR mod 97); Corsica: 2A -> 19, 2B -> 18.
 */
export function nirValid(raw: string): boolean {
  const s = raw.replace(/[\s.-]/g, '').toUpperCase();
  const m = /^([123478])(\d{2})(\d{2})(\d{2}|2A|2B)(\d{3})(\d{3})(\d{2})$/.exec(s);
  if (!m) return false;
  const month = Number(m[3]);
  if (!((month >= 1 && month <= 12) || (month >= 20 && month <= 42) || (month >= 50 && month <= 99))) {
    return false;
  }
  const key = Number(m[7]);
  if (key < 1 || key > 97) return false;
  let body = s.slice(0, 13);
  if (body.includes('2A')) {
    body = body.replace('2A', '19');
  } else if (body.includes('2B')) {
    body = body.replace('2B', '18');
  }
  const n = BigInt(body);
  return 97 - Number(n % 97n) === key;
}

/** Compute the 2-digit mod-97 NIR key for a 13-char NIR body (handy for tests & synthetic fixtures). */
export function computeNirKey(body13: string): string {
  let b = body13.replace(/[\s.-]/g, '').toUpperCase();
  if (b.includes('2A')) b = b.replace('2A', '19');
  else if (b.includes('2B')) b = b.replace('2B', '18');
  const key = 97 - Number(BigInt(b) % 97n);
  return String(key).padStart(2, '0');
}

/** Structural check for 13-char NIR body without the 2-digit key (used when near NIR/SS label). */
export function nirBody13Valid(raw: string): boolean {
  const s = raw.replace(/[\s.-]/g, '').toUpperCase();
  const m = /^([123478])(\d{2})(\d{2})(\d{2}|2A|2B)(\d{3})(\d{3})$/.exec(s);
  if (!m) return false;
  const month = Number(m[3]);
  return (month >= 1 && month <= 12) || (month >= 20 && month <= 42) || (month >= 50 && month <= 99);
}

/** French numéro fiscal (SPI): 13 digits, first digit 0–3. */
export function frTaxIdShape(raw: string): boolean {
  const d = digitsOnly(raw);
  return d.length === 13 && /^[0-3]/.test(d) && !/^0+$/.test(d);
}

export function sirenValid(raw: string): boolean {
  const d = digitsOnly(raw);
  return d.length === 9 && !/^0+$/.test(d) && luhnValid(d);
}

export function siretValid(raw: string): boolean {
  const d = digitsOnly(raw);
  if (d.length !== 14 || /^0+$/.test(d)) return false;
  // La Poste SIRETs (SIREN 356000000) use digit sum % 5 == 0.
  if (d.startsWith('356000000')) {
    return [...d].reduce((a, c) => a + Number(c), 0) % 5 === 0;
  }
  return luhnValid(d);
}

/** French intra-community VAT: FR + 2-digit/alphanumeric key + SIREN. */
export function frVatValid(raw: string): boolean {
  const s = raw.replace(/[\s.-]/g, '').toUpperCase();
  const m = /^FR(\d{2})(\d{9})$/.exec(s);
  if (!m) return false;
  if (!sirenValid(m[2])) return false;
  const siren = Number(m[2]);
  return (12 + 3 * (siren % 97)) % 97 === Number(m[1]);
}

const FR_RIB_LETTER_MAP: Record<string, string> = {
  A: '1', J: '1',
  B: '2', K: '2', S: '2',
  C: '3', L: '3', T: '3',
  D: '4', M: '4', U: '4',
  E: '5', N: '5', V: '5',
  F: '6', O: '6', W: '6',
  G: '7', P: '7', X: '7',
  H: '8', Q: '8', Y: '8',
  I: '9', R: '9', Z: '9',
};

/** French national RIB (NF Z63-010): 5-digit bank + 5-digit branch + 11-char account + 2-digit mod-97 key. */
export function frRibValid(bank: string, branch: string, account: string, key: string): boolean {
  if (!/^\d{5}$/.test(bank) || !/^\d{5}$/.test(branch) || !/^[0-9A-Z]{11}$/i.test(account) || !/^\d{2}$/.test(key)) {
    return false;
  }
  const keyNum = Number(key);
  if (keyNum < 1 || keyNum > 97) return false;
  const acctDigits = account
    .toUpperCase()
    .replace(/[A-Z]/g, (ch) => FR_RIB_LETTER_MAP[ch] ?? '0');
  const rem = (89n * BigInt(bank) + 15n * BigInt(branch) + 3n * BigInt(acctDigits)) % 97n;
  return 97 - Number(rem) === keyNum;
}
