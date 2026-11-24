import type { Match, TextUnit } from '../../core/types';
import { hasNearbyKeyword, type Detector } from '../detector';
import {
  frTaxIdShape,
  frVatValid,
  nirBody13Valid,
  nirValid,
  normalizeOcrDigits,
  sirenValid,
  siretValid,
} from './checksums';

const NIR_LABEL_RE =
  /\b(?:nir|n[°o]\s*(?:de\s+)?s[eé]curit[eé]\s+sociale|s[eé]curit[eé]\s+sociale|n[°o]\s*ss\b|immatriculation)\b/i;
const SPI_LABEL_RE =
  /\b(?:num[eé]ro\s+fiscal|n[°o]\s*fiscal|identifiant\s+fiscal|spi\b|fip\b)/i;
const AVIS_REF_LABEL_RE =
  /\b(?:r[eé]f[eé]rence\s+de\s+l['’]avis|r[eé]f\.?\s*avis)\b/i;
const SIREN_LABEL_RE =
  /\b(?:siren|rcs|num[eé]ro\s+d['’]identification)\b/i;

export const frTaxIdDetector: Detector = {
  name: 'fr:tax-ids',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. Full 15-char NIR (with 2-digit mod-97 key, including Corsica 2A / 2B)
    const nir15Re =
      /(?<![0-9A-Za-z])([123478][\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?(?:\d{2}|2[AaBb])[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{2})(?![0-9A-Za-z])/g;
    let m: RegExpExecArray | null;
    while ((m = nir15Re.exec(text)) !== null) {
      const candidate = m[1];
      if (nirValid(candidate)) {
        out.push({ start: m.index, end: m.index + candidate.length, type: 'NIR', score: 0.99, detector: this.name });
      }
    }

    // OCR-tolerant 15-char NIR near NIR/SS label
    const nirOcrRe =
      /(?<![0-9A-Za-z])([123478OIl][\s.-]?[0-9OIlS]{2}[\s.-]?[0-9OIlS]{2}[\s.-]?(?:[0-9OIlS]{2}|2[AaBb])[\s.-]?[0-9OIlS]{3}[\s.-]?[0-9OIlS]{3}[\s.-]?[0-9OIlS]{2})(?![0-9A-Za-z])/g;
    while ((m = nirOcrRe.exec(text)) !== null) {
      if (!/[OIlS]/.test(m[1])) continue;
      if (!hasNearbyKeyword(unit, m.index, m.index + m[1].length, NIR_LABEL_RE, 72, 24)) continue;
      const fixed = m[1].replace(/2[Aa]/g, '__2A__').replace(/2[Bb]/g, '__2B__');
      const norm = normalizeOcrDigits(fixed).replace('__2A__', '2A').replace('__2B__', '2B');
      if (nirValid(norm)) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'NIR', score: 0.96, detector: this.name });
      }
    }

    // 13-char NIR body without key when explicitly labeled NIR / Sécurité sociale
    const nir13Re =
      /(?<![0-9A-Za-z])([123478][\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?(?:\d{2}|2[AaBb])[\s.-]?\d{3}[\s.-]?\d{3})(?![0-9A-Za-z])/g;
    while ((m = nir13Re.exec(text)) !== null) {
      if (
        hasNearbyKeyword(unit, m.index, m.index + m[1].length, NIR_LABEL_RE, 64, 16) &&
        nirBody13Valid(m[1])
      ) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'NIR', score: 0.93, detector: this.name });
      }
    }

    // 2. French numéro fiscal (SPI): 13 digits starting 0..3 (often grouped "01 23 456 789 012" or contiguous)
    const spiGroupedRe = /(?<![0-9A-Za-z])([0-3]\d\s\d{2}\s\d{3}\s\d{3}\s\d{3}|[0-3]\d{12})(?![0-9A-Za-z])/g;
    while ((m = spiGroupedRe.exec(text)) !== null) {
      const nearSpi = hasNearbyKeyword(unit, m.index, m.index + m[1].length, SPI_LABEL_RE, 80, 24);
      const isSpaced = m[1].includes(' ');
      if ((nearSpi || isSpaced) && frTaxIdShape(m[1])) {
        out.push({
          start: m.index,
          end: m.index + m[1].length,
          type: 'FR_TAX_ID',
          score: nearSpi ? 0.99 : 0.9,
          detector: this.name,
        });
      }
    }

    // 3. Référence de l'avis (13 alphanumerics on avis d'imposition, e.g. "25 75 A012345 67" or "2575A01234567")
    const avisRefRe = /(?<![0-9A-Za-z])(\d{2}\s?\d{2}\s?[A-Z0-9]{7}\s?\d{2})(?![0-9A-Za-z])/g;
    while ((m = avisRefRe.exec(text)) !== null) {
      if (hasNearbyKeyword(unit, m.index, m.index + m[1].length, AVIS_REF_LABEL_RE, 80, 24)) {
        out.push({
          start: m.index,
          end: m.index + m[1].length,
          type: 'FR_AVIS_REF',
          score: 0.98,
          detector: this.name,
        });
      }
    }

    // 4. SIRET (14 digits, Luhn / La Poste)
    const siretRe = /(?<![0-9A-Za-z])(\d{3}\s?\d{3}\s?\d{3}\s?\d{5}|\d{14})(?![0-9A-Za-z])/g;
    while ((m = siretRe.exec(text)) !== null) {
      if (siretValid(m[1])) {
        const nearLabel = hasNearbyKeyword(
          unit,
          m.index,
          m.index + m[1].length,
          /\b(?:siret|employeur|[eé]tablissement)\b/i,
          72,
          24,
        );
        out.push({
          start: m.index,
          end: m.index + m[1].length,
          type: 'SIRET',
          score: nearLabel ? 0.99 : 0.91,
          detector: this.name,
        });
      }
    }

    // 5. SIREN (9 digits Luhn, requires SIREN/RCS context to avoid US SSN/routing collisions)
    const sirenRe = /(?<![0-9A-Za-z-])(\d{3}\s\d{3}\s\d{3}|\d{9})(?![0-9A-Za-z-])/g;
    while ((m = sirenRe.exec(text)) !== null) {
      if (
        hasNearbyKeyword(unit, m.index, m.index + m[1].length, SIREN_LABEL_RE, 64, 24) &&
        sirenValid(m[1])
      ) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'SIREN', score: 0.95, detector: this.name });
      }
    }

    // 6. French TVA intracommunautaire (FR + 2-digit key + SIREN)
    const vatRe = /\b(FR\s?\d{2}\s?\d{3}\s?\d{3}\s?\d{3})\b/gi;
    while ((m = vatRe.exec(text)) !== null) {
      if (frVatValid(m[1])) {
        out.push({ start: m.index, end: m.index + m[1].length, type: 'VAT', score: 0.98, detector: this.name });
      }
    }

    // 7. Numéro d'accès en ligne / Numéro allocataire CAF
    const frRefLineRe =
      /(?:num[eé]ro\s+d['’]acc[eè]s\s+en\s+ligne|n[°o]\s*allocataire(?:\s+caf)?|num[eé]ro\s+fip)\s*[:#-]?\s*([A-Z0-9 ]{6,16})\b/gi;
    while ((m = frRefLineRe.exec(text)) !== null) {
      const val = m[1].trim();
      if (!/\d/.test(val)) continue;
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({ start: valStart, end: valStart + val.length, type: 'DOC_REF', score: 0.94, detector: this.name });
    }

    return out;
  },
};

export const frAddressPostalDetector: Detector = {
  name: 'fr:address-postal',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. French street address ("12 rue de la Paix", "45 bis boulevard Haussmann, 75008 PARIS")
    const frStreetRe =
      /\b\d{1,4}(?:\s*(?:bis|ter|quater))?\s*,?\s*(?:rue|avenue|av\.|boulevard|bd\.?|all[eé]e|impasse|chemin|route|place|quai|cours|passage|square|voie|r[eé]sidence|lieu-dit)\s+[A-Za-zÀ-ÿ0-9'’ .-]{3,48}?(?=(?:[,;\n]|$|\s+\d{5}\b))/gi;
    let m: RegExpExecArray | null;
    while ((m = frStreetRe.exec(text)) !== null) {
      let end = m.index + m[0].length;
      // Optionally consume trailing ", 75008 PARIS" on the same or next segment
      const tail = /^[, ]+\s*((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3}|97[1-6]\d{2}))\s+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ' -]{1,30})/.exec(
        text.slice(end),
      );
      if (tail) {
        end += tail[0].length;
      }
      out.push({ start: m.index, end, type: 'ADDRESS', score: 0.93, detector: this.name });
    }

    // 2. French code postal + uppercase commune ("75008 PARIS", "69100 VILLEURBANNE", "97400 SAINT-DENIS")
    const cpCommuneRe =
      /\b((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3}|97[1-6]\d{2}))\s+([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ' -]{2,30})(?:\s+CEDEX(?:\s+\d+)?)?\b/g;
    while ((m = cpCommuneRe.exec(text)) !== null) {
      const commune = m[2].trim();
      // Reject currency/form abbreviations like EUR, USD, TTC, NET, BRUT
      if (/^(?:EUR|USD|TTC|NET|BRUT|TOTAL|IMPOT|AVIS|CERFA)$/.test(commune)) continue;
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.9, detector: this.name });
      out.push({ start: m.index, end: m.index + 5, type: 'ZIP', score: 0.88, detector: this.name });
    }

    return out;
  },
};

export const FR_DETECTORS: Detector[] = [frTaxIdDetector, frAddressPostalDetector];
