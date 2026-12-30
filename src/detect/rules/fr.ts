import type { Match, TextUnit } from '../../core/types';
import { hasNearbyKeyword, type Detector } from '../detector';
import {
  frRibValid,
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

    // 3. Référence de l'avis (13 alphanumerics on avis d'imposition, e.g. "25 75 A012345 67" or "25 75 0123456 78")
    //    Official DGFiP PDFs sometimes draw the label as vector paths, so also accept exact spaced format on Avis pages.
    const isAvisDoc = /\b(?:imp[oô]t\s+sur\s+les\s+revenus|avis\s+d['’]imp[oô]t|revenu\s+fiscal|AVIS_IR)\b/i.test(text);
    const avisRefRe = /(?<![0-9A-Za-z])(\d{2}[ ]?\d{2}[ ]?[A-Z0-9]{7}[ ]?\d{2})(?![0-9A-Za-z])/g;
    while ((m = avisRefRe.exec(text)) !== null) {
      const val = m[1];
      const nearLabel = hasNearbyKeyword(unit, m.index, m.index + val.length, AVIS_REF_LABEL_RE, 80, 24);
      const isSpacedOfficial =
        isAvisDoc && /^(?:1\d|2\d|3[0-5]) (?:0[1-9]|[1-8]\d|9[0-5]|97|2[AB]) [A-Z0-9]{7} \d{2}$/.test(val);
      if (nearLabel || isSpacedOfficial) {
        out.push({
          start: m.index,
          end: m.index + val.length,
          type: 'FR_AVIS_REF',
          score: nearLabel ? 0.98 : 0.95,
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

    // 5. SIREN (9 digits Luhn, requires SIREN/RCS context; skip bank/institution legal footers like "société anonyme au capital de")
    const frFooterRe =
      /\b(?:soci[eé]t[eé]\s+anonyme\s+au\s+capital|agr[eé][eé]e\s+en\s+qualit[eé]|autorit[eé]\s+de\s+contr[oô]le\s+prudentiel|acpr|orias|si[eè]ge\s+social)\b/i;
    const sirenRe = /(?<![0-9A-Za-z-])(\d{3} \d{3} \d{3}|\d{9})(?![0-9A-Za-z-])/g;
    while ((m = sirenRe.exec(text)) !== null) {
      const ctxSlice = text.slice(Math.max(0, m.index - 160), Math.min(text.length, m.index + m[1].length + 120));
      if (frFooterRe.test(ctxSlice)) continue;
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

    // 7. Numéro d'accès en ligne / Numéro allocataire CAF / Numéro FIP / SEPA RUM
    const frRefLineRe =
      /(?:num[eé]ro[ \t]+d['’]acc[eè]s[ \t]+en[ \t]+ligne|n[°o][ \t]*allocataire(?:[ \t]+caf)?|num[eé]ro[ \t]+fip|r[eé]f[eé]rence[ \t]+unique[ \t]+(?:de[ \t]+)?mandat)[ \t]*[:#-]?[ \t]*([A-Z0-9](?:[A-Z0-9]| (?![ ])){5,35})\b/gi;
    while ((m = frRefLineRe.exec(text)) !== null) {
      const val = m[1].trim();
      if (!/\d/.test(val)) continue;
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({ start: valStart, end: valStart + val.length, type: 'DOC_REF', score: 0.95, detector: this.name });
    }

    // 7b. Official DGFiP spaced Numéro FIP ("751 12 34 9876543210 9 B") even when label is drawn as vector paths
    const fipShapeRe = /(?<![0-9A-Za-z])(\d{3} \d{2} \d{2} \d{10} \d [A-Z])(?![0-9A-Za-z])/g;
    while ((m = fipShapeRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[1].length, type: 'DOC_REF', score: 0.96, detector: this.name });
    }

    // 7c. SEPA Creditor/Mandate RUM ("FR46ZZZ0050023...")
    const sepaRumRe = /\b([A-Z]{2}\d{2}ZZZ[A-Z0-9]{14,28})\b/g;
    while ((m = sepaRumRe.exec(text)) !== null) {
      out.push({ start: m.index, end: m.index + m[1].length, type: 'DOC_REF', score: 0.95, detector: this.name });
    }

    // 7d. French labeled Bank Account ("Compte 12345678 90", "N° de compte : 00012345678")
    const frBankAcctRe =
      /\b(?:n[°o][ \t]+(?:de[ \t]+)?compte|compte(?:[ \t]+n[°o])?)(?:[ \t]*:[ \t]*|[ \t]+)(\d{6,14}(?: \d{2,4})?)\b/gi;
    while ((m = frBankAcctRe.exec(text)) !== null) {
      const val = m[1].trim();
      const valStart = m.index + m[0].lastIndexOf(val);
      out.push({ start: valStart, end: valStart + val.length, type: 'BANK_ACCOUNT', score: 0.96, detector: this.name });
    }

    // 7d2. Checksum-validated French National RIB row: banque (5) + guichet (5) + compte (11) + clé RIB (2)
    //      Matches single-space OR multi-space PDF table rows ("30003   01098   00050794983   80") with mod-97 certainty!
    const frRibRowRe = /(?<![0-9A-Za-z])(\d{5})[ \t]{1,6}(\d{5})[ \t]{1,6}([0-9A-Z]{11})[ \t]{1,6}(\d{2})(?![0-9A-Za-z])/g;
    while ((m = frRibRowRe.exec(text)) !== null) {
      if (frRibValid(m[1], m[2], m[3], m[4])) {
        out.push({
          start: m.index,
          end: m.index + m[0].length,
          type: 'BANK_ACCOUNT',
          score: 0.99,
          detector: this.name,
        });
      }
    }

    // 7e. DGFiP 2D-DOC barcode font text rows (20..32-char uppercase A-P barcode glyph blocks on 2D-DOC pages)
    if (/\b2D-DOC\b/.test(text)) {
      const twoDDocRowRe = /\b[A-P]{20,32}(?: [A-P]{20,32})+\b/g;
      while ((m = twoDDocRowRe.exec(text)) !== null) {
        out.push({ start: m.index, end: m.index + m[0].length, type: 'DOC_REF', score: 0.97, detector: this.name });
      }
    }

    return out;
  },
};

const FR_LEGAL_FOOTER_RE =
  /\b(?:si[eè]ge\s+social|autorit[eé]\s+de\s+contr[oô]le\s+prudentiel|acpr|immatricul[eé]e?\s+au\s+rcs|soci[eé]t[eé]\s+anonyme\s+au\s+capital|orias)\b/i;

const NON_COMMUNE_TOKENS = new Set([
  'EUR', 'USD', 'CHF', 'GBP', 'TTC', 'NET', 'BRUT', 'TOTAL', 'IMPOT', 'AVIS', 'CERFA', 'BNC', 'BIC',
  'TAX', 'ID', 'NUMBER', 'PLAFOND', 'EPARGNE', 'RETRAITE', 'DATE', 'PAIEMENT', 'SALAIRE', 'REVENU',
  'SOLDE', 'CODE', 'BOX', 'LINE', 'PAGE', 'FORM', 'MONTANT', 'PART', 'PAYER', 'BASE', 'TAUX', 'CS',
  // Equity, quantity, and English/French tax nouns that follow 5-digit numbers ("10000 UNITS", "25000 SHARES")
  'UNITS', 'UNIT', 'SHARES', 'SHARE', 'STOCK', 'STOCKS', 'BONDS', 'OPTIONS', 'DOLLARS', 'EUROS',
  'FRANCS', 'POUNDS', 'PER', 'YEAR', 'YEARS', 'DAYS', 'MONTHS', 'HOURS', 'MILES', 'PERCENT', 'ACTIONS',
  'PARTS', 'TITRES', 'POINTS', 'HEURES', 'JOURS', 'MOIS', 'ANS', 'WITH', 'FROM', 'ONLY', 'EACH', 'PLUS',
  'LESS', 'MIN', 'MAX', 'REF', 'NO', 'NUM', 'STATE', 'FEDERAL', 'LOCAL', 'TAXES', 'WAGES', 'INCOME',
  'LOSS', 'GAIN', 'CREDIT', 'REFUND', 'DUE', 'OWED', 'PAID', 'VALUE', 'RATE', 'LIMIT', 'CAP', 'FLOOR',
  'SCHEDULE', 'SAMPLE', 'TEST', 'NOTE', 'NOTES', 'ITEM', 'ITEMS', 'SECTION', 'SUBTOTAL', 'GROSS',
  'ANNUAL', 'MONTHLY', 'WEEKLY',
]);

export const frAddressPostalDetector: Detector = {
  name: 'fr:address-postal',
  detect(unit: TextUnit): Match[] {
    const out: Match[] = [];
    const text = unit.text;

    // 1. French street address ("12 rue de la Paix", "0018 RUE DE RIVOLI", "6A BD VOLTAIRE", "45 bis boulevard Haussmann, 75008 PARIS")
    //    Strictly single-space separated so multi-column PDF breaks (`   `) and newlines (`\n`) are NEVER bridged!
    const frStreetRe =
      /\b\d{1,4}[A-Z]?(?: (?:bis|ter|quater))?,? (?:rue|avenue|av\.|boulevard|bd\.?|all[eé]e|impasse|chemin|route|place|quai|cours|passage|square|voie|r[eé]sidence|lieu-dit) (?:[A-Za-zÀ-ÿ0-9'’.-]| (?![ ])){2,48}?(?=(?:[,;\n]|[ \t]{2,}|$| \d{5}\b))/gi;
    let m: RegExpExecArray | null;
    while ((m = frStreetRe.exec(text)) !== null) {
      const ctxSlice = text.slice(Math.max(0, m.index - 110), Math.min(text.length, m.index + m[0].length + 60));
      if (FR_LEGAL_FOOTER_RE.test(ctxSlice)) continue;
      let end = m.index + m[0].length;
      // Optionally consume trailing ", 75008 PARIS" on the same column segment (single spaces only)
      const tail = /^,?[ ]+((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3}|97[1-6]\d{2})) ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'-]{1,24}(?: [A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'-]{1,24}){0,2})/.exec(
        text.slice(end),
      );
      if (tail && !NON_COMMUNE_TOKENS.has(tail[2].split(' ')[0].toUpperCase())) {
        end += tail[0].length;
      }
      out.push({ start: m.index, end, type: 'ADDRESS', score: 0.93, detector: this.name });
    }

    // 2. French code postal + uppercase commune ("75008 PARIS", "69100 VILLEURBANNE", "75844 PARIS CEDEX 17")
    //    STRICTLY single-space (` `) between postal code and commune — NEVER match across `\n` or `   ` column gaps!
    const cpCommuneRe =
      /(?<![0-9.,+-])\b((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3}|97[1-6]\d{2})) ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ'-]{2,24}(?: (?:DE|DU|DES|LA|LE|LES|SUR|EN|ET|SAINT|SAINTE|ST|(?!CEDEX\b)[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ'-]{2,20})){0,3})(?: CEDEX(?: \d{1,2})?)?\b/g;
    while ((m = cpCommuneRe.exec(text)) !== null) {
      const ctxSlice = text.slice(Math.max(0, m.index - 110), Math.min(text.length, m.index + m[0].length + 40));
      if (FR_LEGAL_FOOTER_RE.test(ctxSlice)) continue;
      // Reject monetary lines ("- 14824", "+ 38509", "= 16755")
      const pre = text.slice(Math.max(0, m.index - 3), m.index);
      if (/[-+=€$]\s*$/.test(pre)) continue;
      const commune = m[2].trim();
      const firstWord = commune.split(' ')[0].toUpperCase();
      if (NON_COMMUNE_TOKENS.has(firstWord)) continue;
      // Reject table headers like "DATE DE PAIEMENT" or "TAX ID NUMBER"
      if (commune.split(' ').some((tok) => NON_COMMUNE_TOKENS.has(tok.toUpperCase()))) continue;
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.9, detector: this.name });
      out.push({ start: m.index, end: m.index + 5, type: 'ZIP', score: 0.88, detector: this.name });
    }

    // 3. US/international mailing order for French cities ("PARIS 75011", "Paris 75011", "LYON 69002")
    const cityBeforeCpRe =
      /\b(Paris|Lyon|Marseille|Toulouse|Nice|Nantes|Strasbourg|Montpellier|Bordeaux|Lille|Rennes|Reims|Clichy|Neuilly-sur-Seine|Boulogne-Billancourt|Levallois-Perret|Vincennes|Versailles|Grenoble|Annecy|Cannes|Antibes|Aix-en-Provence|Saint-Denis) ((?:(?:0[1-9]|[1-8]\d|9[0-5])\d{3}|97[1-6]\d{2}))\b/gi;
    while ((m = cityBeforeCpRe.exec(text)) !== null) {
      const ctxSlice = text.slice(Math.max(0, m.index - 110), Math.min(text.length, m.index + m[0].length + 40));
      if (FR_LEGAL_FOOTER_RE.test(ctxSlice)) continue;
      out.push({ start: m.index, end: m.index + m[0].length, type: 'ADDRESS', score: 0.91, detector: this.name });
      const zipStart = m.index + m[0].lastIndexOf(m[2]);
      out.push({ start: zipStart, end: zipStart + 5, type: 'ZIP', score: 0.88, detector: this.name });
    }

    return out;
  },
};

export const FR_DETECTORS: Detector[] = [frTaxIdDetector, frAddressPostalDetector];
