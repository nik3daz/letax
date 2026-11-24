import { describe, expect, it } from 'vitest';
import { buildUnitFromString } from '../../src/core/units';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import {
  abaValid,
  computeNirKey,
  einValid,
  frTaxIdShape,
  frVatValid,
  ibanValid,
  itinValid,
  luhnValid,
  nirValid,
  sirenValid,
  siretValid,
  ssnValid,
} from '../../src/detect/rules/checksums';

describe('M2 — Checksum validators (US, FR, International)', () => {
  it('validates Luhn, IBAN, and US ABA routing numbers with positive & negative cases', () => {
    expect(luhnValid('4532015112830366')).toBe(true);
    expect(luhnValid('4532015112830367')).toBe(false);

    expect(ibanValid('FR76 3000 6000 0112 3456 7890 189')).toBe(true);
    expect(ibanValid('DE89 3704 0044 0532 0130 00')).toBe(true);
    expect(ibanValid('FR76 3000 6000 0112 3456 7890 180')).toBe(false); // bad mod-97
    expect(ibanValid('FR76 3000 6000')).toBe(false); // wrong length

    expect(abaValid('021000021')).toBe(true);
    expect(abaValid('011000015')).toBe(true);
    expect(abaValid('021000022')).toBe(false); // bad 3-7-1 checksum
    expect(abaValid('550000000')).toBe(false); // invalid Fed prefix
  });

  it('validates US SSN, ITIN, and EIN rules', () => {
    expect(ssnValid('123-45-6789')).toBe(true);
    expect(ssnValid('987-65-4320')).toBe(true); // reserved synthetic advertising range
    expect(ssnValid('000-45-6789')).toBe(false);
    expect(ssnValid('666-45-6789')).toBe(false);
    expect(ssnValid('123-00-6789')).toBe(false);
    expect(ssnValid('123-45-0000')).toBe(false);

    expect(itinValid('911-53-1234')).toBe(true);
    expect(itinValid('950-78-9999')).toBe(true);
    expect(itinValid('911-40-1234')).toBe(false); // group 40 outside ITIN group ranges

    expect(einValid('12-3456789')).toBe(true);
    expect(einValid('07-3456789')).toBe(false); // 07 is unassigned IRS campus prefix
    expect(einValid('12-0000000')).toBe(false);
  });

  it('validates French NIR (including Corsica 2A/2B), SPI, SIREN, SIRET (incl. La Poste), and FR VAT', () => {
    const bodyMainland = '1850575116042';
    const keyMainland = computeNirKey(bodyMainland);
    expect(nirValid(`1 85 05 75 116 042 ${keyMainland}`)).toBe(true);
    expect(nirValid(`1 85 05 75 116 042 01`)).toBe(keyMainland === '01');

    const bodyCorsica2A = '290072A004018';
    const key2A = computeNirKey(bodyCorsica2A);
    expect(nirValid(`2 90 07 2A 004 018 ${key2A}`)).toBe(true);

    const bodyCorsica2B = '178112B015009';
    const key2B = computeNirKey(bodyCorsica2B);
    expect(nirValid(`1 78 11 2B 015 009 ${key2B}`)).toBe(true);

    expect(nirValid('1 85 13 75 116 042 60')).toBe(false); // invalid month 13

    expect(frTaxIdShape('01 23 456 789 012')).toBe(true);
    expect(frTaxIdShape('81 23 456 789 012')).toBe(false);

    expect(sirenValid('732 829 320')).toBe(true);
    expect(sirenValid('732 829 321')).toBe(false);

    expect(siretValid('732 829 320 00074')).toBe(true);
    expect(siretValid('732 829 320 00075')).toBe(false);
    // La Poste special rule (356000000 + 5 digits whose total 14-digit sum % 5 === 0)
    expect(siretValid('35600000000047')).toBe(true); // 3+5+6+4+7 = 25 % 5 == 0

    // FR VAT for SIREN 732829320 -> key = (12 + 3*(732829320 % 97)) % 97 = 44
    expect(frVatValid('FR 44 732 829 320')).toBe(true);
    expect(frVatValid('FR 45 732 829 320')).toBe(false);
  });
});

describe('M2 — US & FR Tax Document Detection Ensemble, Context, Amounts, and Propagation', () => {
  it('detects US W-2 / 1040 PII (incl. OCR noise & masked SSN) while keeping amounts and tax years untouched', () => {
    const w2Text = [
      'Form W-2 Wage and Tax Statement — Tax Year 2025',
      "Employee's name: Evelyn Salt   Employee SSN: 123-4S-678O",
      'Spouse ITIN: 911-53-8877   Masked SSN: XXX-XX-6780',
      "Employer's name: Cyberdyne Systems Corp   Employer EIN: 12-3456789",
      '742 Evergreen Terrace, Apt 2B, Cambridge, MA 02138',
      'Date of birth: 04/15/1980   Phone: (617) 555-0199   Email: evelyn.salt@example.com',
      'Routing number: 021000021   Account number: 0088776655',
      'Preparer PTIN: P01234567   IRS Notice CP2000',
      'Box 1 Wages, tips, other compensation: $142,850.75',
      'Box 2 Federal income tax withheld: $28,410.00',
    ].join('\n');

    const unit = buildUnitFromString('u_us', 'doc_us', w2Text, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);
    const byType = (t: string) => dets.filter((d) => d.type === t).map((d) => d.text);

    expect(byType('PERSON')).toContain('Evelyn Salt');
    expect(byType('SSN')).toEqual(expect.arrayContaining(['123-4S-678O', 'XXX-XX-6780']));
    expect(byType('ITIN')).toContain('911-53-8877');
    expect(byType('ORG')).toContain('Cyberdyne Systems Corp');
    expect(byType('EIN')).toContain('12-3456789');
    expect(byType('ADDRESS').some((a) => a.includes('742 Evergreen Terrace'))).toBe(true);
    expect(byType('DOB')).toContain('04/15/1980');
    expect(byType('PHONE')).toContain('(617) 555-0199');
    expect(byType('EMAIL')).toContain('evelyn.salt@example.com');
    expect(byType('ROUTING')).toContain('021000021');
    expect(byType('BANK_ACCOUNT')).toContain('0088776655');
    expect(byType('PTIN')).toContain('P01234567');
    expect(byType('DOC_REF')).toContain('CP2000');

    // Amounts and tax year MUST remain visible (not flagged)
    const allFlaggedText = dets.map((d) => d.text).join(' | ');
    expect(allFlaggedText).not.toContain('142,850.75');
    expect(allFlaggedText).not.toContain('28,410.00');
    expect(dets.some((d) => d.text === '2025')).toBe(false);
  });

  it('detects French Avis d’imposition & Bulletin de paie PII (window address, SPI, NIR, SIRET, IBAN) while keeping € amounts', () => {
    const nirKey = computeNirKey('1820375114028');
    const frText = [
      'DIRECTION GÉNÉRALE DES FINANCES PUBLIQUES — Avis 2025 sur les revenus de 2024',
      'Claire Moreau',
      '12 bis rue de Rivoli',
      '75001 PARIS',
      `Numéro fiscal : 01 23 456 789 012   Référence de l'avis : 25 75 A012345 67`,
      `NIR : 1 82 03 75 114 028 ${nirKey}   Né le 14 mars 1982`,
      'Employeur : Société Lumière SAS   SIRET : 732 829 320 00074   TVA : FR 44 732 829 320',
      'IBAN : FR76 3000 6000 0112 3456 7890 189   BIC : BNPAFRPPXXX   Banque Nationale',
      "Numéro d'accès en ligne : 9988776",
      '1AJ Salaires, traitements : 48 600,00 €',
      'Revenu fiscal de référence : 43 740 €',
    ].join('\n');

    const unit = buildUnitFromString('u_fr', 'doc_fr', frText, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);
    const byType = (t: string) => dets.filter((d) => d.type === t).map((d) => d.text);

    // Letter window heuristic catches "Claire Moreau" above "12 bis rue de Rivoli" even without a "Nom:" label!
    expect(byType('PERSON')).toContain('Claire Moreau');
    expect(byType('ADDRESS').some((a) => a.includes('12 bis rue de Rivoli'))).toBe(true);
    expect(byType('ADDRESS').some((a) => a.includes('75001 PARIS'))).toBe(true);
    expect(byType('FR_TAX_ID')).toContain('01 23 456 789 012');
    expect(byType('FR_AVIS_REF')).toContain('25 75 A012345 67');
    expect(byType('NIR')).toContain(`1 82 03 75 114 028 ${nirKey}`);
    expect(byType('DOB')).toContain('14 mars 1982');
    expect(byType('ORG')).toContain('Société Lumière SAS');
    expect(byType('SIRET')).toContain('732 829 320 00074');
    expect(byType('VAT')).toContain('FR 44 732 829 320');
    // IBAN must stop at exact 27 chars ("189") and not swallow "BIC"
    expect(byType('IBAN')).toContain('FR76 3000 6000 0112 3456 7890 189');
    expect(byType('BIC')).toContain('BNPAFRPPXXX');
    expect(byType('DOC_REF')).toContain('9988776');

    const allFlagged = dets.map((d) => d.text).join(' | ');
    expect(allFlagged).not.toContain('48 600,00');
    expect(allFlagged).not.toContain('43 740');
  });

  it('propagates names, reversed names, compact/masked IDs, and fuzzy OCR tokens across documents', () => {
    const doc1 = buildUnitFromString(
      'u1',
      'w2',
      "Employee's name: Jean-Luc Picard   Employee SSN: 987-65-4320",
      { kind: 'page', page: 0 },
    );
    const doc2 = buildUnitFromString(
      'u2',
      'note',
      'Supplemental schedule for PICARD, JEAN-LUC (ref 987654320, card mask XXX-XX-4320). Signed by Picard and OCR scan Picarb.',
      { kind: 'page', page: 0 },
      'ocr',
    );

    const dets = runDetectionEnsemble([doc1, doc2]);
    const doc2Texts = dets.filter((d) => d.unitId === 'u2').map((d) => d.text);

    expect(doc2Texts).toContain('PICARD, JEAN-LUC');
    expect(doc2Texts).toContain('987654320');
    expect(doc2Texts).toContain('XXX-XX-4320');
    expect(doc2Texts).toContain('Picard');
    // 6-char "Picarb" vs 6-char "Picard" — let's check >=7 char OCR token too
    const doc3 = buildUnitFromString(
      'u3',
      'scan',
      'Taxpayer Zygmuntowicz vs OCR typo Zygmuntowics on page 2',
      { kind: 'page', page: 1 },
      'ocr',
    );
    const doc3Seed = buildUnitFromString('u0', 'form', 'Xochitl Zygmuntowicz', {
      kind: 'form',
      context: 'f1_01_taxpayer_name',
    });
    const detsFuzzy = runDetectionEnsemble([doc3Seed, doc3]);
    const doc3Texts = detsFuzzy.filter((d) => d.unitId === 'u3').map((d) => d.text);
    expect(doc3Texts).toEqual(expect.arrayContaining(['Zygmuntowicz', 'Zygmuntowics']));
  });
});
