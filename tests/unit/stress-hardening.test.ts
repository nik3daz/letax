import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildUnitFromString } from '../../src/core/units';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import {
  isLikelyBoilerplateInstructionPage,
  mapOnnxTokenPredictionsToMatches,
  splitTextIntoOnnxWindows,
} from '../../src/detect/onnx-ner';
import { frRibValid } from '../../src/detect/rules/checksums';
import { ingestPdfBytes } from '../../src/ingest/pdf';

describe('Stress-test hardening: ONNX sanity guards & boilerplate skipping', () => {
  it('filters invalid ONNX emissions while keeping valid cross-border PII', () => {
    const text =
      'Enclosed Swift Central Essoc Edward Jones transferred www edwardjones MS OF OPR PKWY NE DEC 2026 © 2025 EDWARD D Keogh 0 811 368 368 | info@example.ch | 8808 Pfäffikon | Essex | Ted Taxpayer';

    const matches = mapOnnxTokenPredictionsToMatches(text, [
      { entity: 'B-CITY', score: 0.87, word: '▁Enclosed' },
      { entity: 'B-CITY', score: 0.87, word: '▁Swift' },
      { entity: 'B-CITY', score: 0.87, word: '▁Central' },
      { entity: 'B-CITY', score: 0.86, word: '▁Essoc' },
      { entity: 'B-CITY', score: 0.87, word: '▁Edward' },
      { entity: 'B-EMAIL', score: 0.87, word: '▁transferred' },
      { entity: 'B-EMAIL', score: 0.87, word: '▁www' },
      { entity: 'B-EMAIL', score: 0.87, word: '▁edwardjones' },
      { entity: 'B-SOCIALNUM', score: 0.80, word: '▁MS' },
      { entity: 'B-IDCARDNUM', score: 0.87, word: '▁OF' },
      { entity: 'B-IDCARDNUM', score: 0.83, word: '▁OPR' },
      { entity: 'B-IDCARDNUM', score: 0.75, word: '▁PKWY' },
      { entity: 'I-IDCARDNUM', score: 0.75, word: '▁NE' },
      { entity: 'B-IDCARDNUM', score: 0.87, word: '▁DEC' },
      { entity: 'I-IDCARDNUM', score: 0.87, word: '▁2026' },
      { entity: 'B-IDCARDNUM', score: 0.87, word: '▁©' },
      { entity: 'I-IDCARDNUM', score: 0.87, word: '▁2025' },
      { entity: 'I-IDCARDNUM', score: 0.87, word: '▁EDWARD' },
      { entity: 'I-IDCARDNUM', score: 0.87, word: '▁D' },
      { entity: 'B-SURNAME', score: 0.75, word: '▁Keogh' },
      { entity: 'B-TELEPHONENUM', score: 0.90, word: '▁0' },
      { entity: 'I-TELEPHONENUM', score: 0.90, word: '▁811' },
      { entity: 'I-TELEPHONENUM', score: 0.90, word: '▁368' },
      { entity: 'I-TELEPHONENUM', score: 0.90, word: '▁368' },
      // Real PII that MUST survive
      { entity: 'B-EMAIL', score: 0.95, word: '▁info@example.ch' },
      { entity: 'B-ZIPCODE', score: 0.91, word: '▁8808' },
      { entity: 'B-CITY', score: 0.91, word: '▁Pfäffikon' },
      { entity: 'B-CITY', score: 0.88, word: '▁Essex' },
      { entity: 'B-GIVENNAME', score: 0.89, word: '▁Ted' },
      { entity: 'B-SURNAME', score: 0.91, word: '▁Taxpayer' },
    ]);

    const got = matches.map((m) => `${m.type}:${text.slice(m.start, m.end)}`);
    expect(got).toContain('EMAIL:info@example.ch');
    expect(got).toContain('ADDRESS:8808 Pfäffikon');
    expect(got).toContain('ADDRESS:Essex');
    expect(got).toContain('PERSON:Ted Taxpayer');

    for (const bad of ['Enclosed', 'Swift', 'Central', 'Essoc', 'Edward', 'transferred', 'www', 'edwardjones', 'MS', 'OF', 'OPR', 'PKWY NE', 'DEC 2026', '© 2025 EDWARD D', 'Keogh', '0 811 368 368']) {
      expect(matches.some((m) => text.slice(m.start, m.end) === bad)).toBe(false);
    }
  });

  it('skips dense legal/instruction pages on page 2+ but never skips page 1', () => {
    const k1Guide = `Partner's Instructions for Schedule K-1 (Form 1065)\n${'These instructions explain box codes and partnership allocations. '.repeat(25)}`;
    expect(isLikelyBoilerplateInstructionPage(k1Guide, 0)).toBe(false);
    expect(isLikelyBoilerplateInstructionPage(k1Guide, 2)).toBe(true);

    const frFootnotes =
      `${Array.from({ length: 7 }, (_, i) => `(${i + 10}) Cotisation minimum CFE et valeur locative cadastrale des locaux professionnels en France. `).join('\n')}${'Explications fiscales complémentaires. '.repeat(40)}`;
    expect(isLikelyBoilerplateInstructionPage(frFootnotes, 0)).toBe(false);
    expect(isLikelyBoilerplateInstructionPage(frFootnotes, 4)).toBe(true);

    const kerningGuide = `S a l a r y  s t a t e m e n t  g u i d e  ${'a b c d e f g h i j k l m n o p '.repeat(40)}`;
    expect(isLikelyBoilerplateInstructionPage(kerningGuide, 0)).toBe(false);
    expect(isLikelyBoilerplateInstructionPage(kerningGuide, 1)).toBe(true);
  });

  it('bounds ONNX windows by both word count and max window ceiling', () => {
    const spaced = 'a b c d e '.repeat(600);
    const wins = splitTextIntoOnnxWindows(spaced, 1200, 120, 100, 4);
    expect(wins.length).toBeLessThanOrEqual(4);
    for (const w of wins) {
      expect(w.text.trim().split(/\s+/).length).toBeLessThanOrEqual(125);
    }
  });
});

describe('Stress-test hardening: US forms, FR RIB, helplines & AcroForm Off', () => {
  it('handles US W-2 transcript & K-1 gaps without ZIP+4 phone or 10000 UNITS postal collisions', () => {
    const text = [
      'Tracking Number   100015364659',
      'Employer Identification Number (EIN): 130000000',
      'UNITED PARCEL SERVICE INC',
      '55 GLENLAKE PKWY NE',
      'ATLANTA, GA 30328 - 0000',
      '7200 WISCONSIN AVENUE',
      'Dallas, TX 75379-9060',
      'ZIP code: 10000 UNITS',
      'Enviva Partners, LP',
      'Statutory Employee: Not Statutory Employee',
      'Employee Name   Payroll Relationship Number',
      'Bank Name   Branch Name',
      'Account Name   Account Number',
      'Home address   and',
      'You were born before January 2, 1953',
      'Account questions: 800-282-0829',
    ].join('\n');

    const unit = buildUnitFromString('u_us', 'd_us', text, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);

    const byText = (s: string) => dets.find((d) => d.text === s);
    expect(byText('100015364659')?.type).toBe('DOC_REF');
    expect(byText('130000000')?.type).toBe('EIN');
    expect(byText('UNITED PARCEL SERVICE INC')?.type).toBe('ORG');
    expect(byText('55 GLENLAKE PKWY NE')?.type).toBe('ADDRESS');
    expect(byText('7200 WISCONSIN AVENUE')?.type).toBe('ADDRESS');
    expect(byText('ATLANTA, GA 30328 - 0000')?.type).toBe('ADDRESS');
    expect(byText('Dallas, TX 75379-9060')?.type).toBe('ADDRESS');
    expect(byText('Enviva Partners, LP')?.type).toBe('ORG');

    // Zero false positives on ZIP+4 as PHONE, 10000 UNITS, template headers, or IRS age-65 cutoff date!
    expect(dets.some((d) => d.type === 'PHONE' && (d.text.includes('30328') || d.text.includes('75379')))).toBe(false);
    expect(dets.some((d) => d.text.includes('10000'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Statutory'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Payroll Relationship'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Branch Name'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Account Number'))).toBe(false);
    expect(dets.some((d) => d.text === 'and')).toBe(false);
    expect(dets.some((d) => d.text === 'January 2, 1953')).toBe(false);
    expect(dets.some((d) => d.type === 'BANK_ACCOUNT' && d.text === '800-282-0829')).toBe(false);
  });

  it('handles French RIB checksum table, multi-line Titulaire, BIC stopword, spaced helplines & Swiss salutation', () => {
    expect(frRibValid('30003', '01098', '00050794983', '80')).toBe(true);
    expect(frRibValid('30003', '01098', '00050794983', '81')).toBe(false);

    const text = [
      'RELEVÉ D’IDENTITÉ BANCAIRE',
      'IBAN',
      'Titulaire du compte',
      'INSTITUT ECONOMIE SCIENTIFIQUE GESTION',
      'banque   guichet   numéro de compte   clé',
      '30003   01098   00050794983   80',
      'Adresse Swift (code BIC) : SOGEFRPP',
      'Pour tout renseignement : 0 809 401 401 ou 0 811 368 368',
      'Mr.',
      'Sample Sample',
      'Samplestreet 1',
    ].join('\n');

    const unit = buildUnitFromString('u_fr', 'd_fr', text, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);

    expect(dets.some((d) => d.type === 'BIC' && d.text === 'INSTITUT')).toBe(false);
    expect(dets.some((d) => d.type === 'BIC' && d.text === 'SOGEFRPP')).toBe(true);
    expect(dets.some((d) => d.type === 'ORG' && d.text === 'INSTITUT ECONOMIE SCIENTIFIQUE GESTION')).toBe(true);
    expect(dets.some((d) => d.type === 'BANK_ACCOUNT' && d.text === '30003   01098   00050794983   80')).toBe(true);
    expect(dets.some((d) => d.type === 'PERSON' && d.text === 'Sample Sample')).toBe(true);
    expect(dets.some((d) => d.type === 'ADDRESS' && d.text === 'Samplestreet 1')).toBe(true);
    expect(dets.some((d) => d.text.includes('809 401 401') || d.text.includes('811 368 368'))).toBe(false);
  });

  it('drops unchecked AcroForm "Off" checkbox/button widgets during PDF ingestion', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const form = pdf.getForm();
    const cb = form.createCheckBox('Employee Name');
    cb.addToPage(page, { x: 50, y: 700, width: 20, height: 20 });
    // Leave unchecked -> PDF appearance state is "Off"
    const bytes = await pdf.save();

    const ingested = await ingestPdfBytes(bytes, { fileName: 'blank-w2.pdf', runOcr: false });
    const dets = runDetectionEnsemble(ingested.units);
    expect(ingested.formFields.some((f) => f.value === 'Off')).toBe(false);
    expect(dets.some((d) => d.text === 'Off')).toBe(false);
  });

  it('redacts IRS Form 1040 cryptic AcroForm & flattened firstname/lastname, apt, city, comb SSN/routing/account/PIN while preserving amounts', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    // Printed Form 1040 header labels directly above cryptic XFA-style AcroForm boxes (empty tooltips)
    page.drawText('Your first name and middle initial', { x: 36, y: 702, size: 7 });
    page.drawText('Last name', { x: 256, y: 702, size: 7 });
    page.drawText('Your social security number', { x: 472, y: 702, size: 7 });
    page.drawText('Home address (number and street)', { x: 36, y: 656, size: 7 });
    page.drawText('Apt. no.', { x: 422, y: 656, size: 7 });
    page.drawText('City, town, or post office', { x: 36, y: 632, size: 7 });
    page.drawText('State', { x: 335, y: 632, size: 7 });
    page.drawText('ZIP code', { x: 400, y: 632, size: 7 });
    page.drawText("Preparer's name", { x: 92, y: 200, size: 7 });
    page.drawText("Preparer's signature", { x: 227, y: 200, size: 7 });
    page.drawText('1a Wages, salaries, tips: 148,500', { x: 36, y: 400, size: 9 });

    const form = pdf.getForm();
    const addField = (name: string, val: string, x: number, y: number, width: number) => {
      const tf = form.createTextField(name);
      tf.setText(val);
      tf.addToPage(page, { x, y, width, height: 14 });
    };
    addField('topmostSubform[0].Page1[0].f1_14[0]', 'Nikhil S', 36, 684, 215);
    addField('topmostSubform[0].Page1[0].f1_15[0]', 'Kowalski', 253, 684, 214);
    addField('topmostSubform[0].Page1[0].f1_16[0]', '123456789', 469, 684, 107);
    addField('topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_20[0]', '420 Beacon St', 36, 638, 381);
    addField('topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_21[0]', '4B', 419, 638, 48);
    addField('topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_22[0]', 'Cambridge', 36, 614, 294);
    addField('topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_23[0]', 'MA', 332, 614, 63);
    addField('topmostSubform[0].Page1[0].Address_ReadOrder[0].f1_24[0]', '02138', 397, 614, 70);
    addField('topmostSubform[0].Page1[0].f2_46[0]', 'Claudine Moreau', 92, 182, 131);

    // 1. Test interactive AcroForm mode
    const acroBytes = await pdf.save();
    const acroDoc = await ingestPdfBytes(acroBytes, { fileName: 'synth-1040-acro.pdf', runOcr: false });
    const acroDets = runDetectionEnsemble(acroDoc.units);
    for (const expected of ['Nikhil S', 'Kowalski', '123456789', '420 Beacon St', '4B', 'Cambridge', '02138', 'Claudine Moreau']) {
      expect(acroDets.some((d) => d.text === expected)).toBe(true);
    }
    expect(acroDets.some((d) => d.text.includes('148,500'))).toBe(false);
    expect(acroDets.some((d) => d.text === 'MA')).toBe(false);
    expect(acroDets.some((d) => d.text.includes('signature'))).toBe(false);

    // 2. Test flattened Print-to-PDF mode (zero AcroForm widgets, pure native text!)
    const flatPdf = await PDFDocument.load(acroBytes);
    flatPdf.getForm().flatten();
    const flatBytes = await flatPdf.save();
    const flatDoc = await ingestPdfBytes(flatBytes, { fileName: 'synth-1040-flat.pdf', runOcr: false });
    expect(flatDoc.formFields.length).toBe(0);
    const flatDets = runDetectionEnsemble(flatDoc.units);
    const flatTexts = flatDets.map((d) => d.text);
    for (const expected of ['Nikhil S', 'Kowalski', '123456789', '420 Beacon St', '4B', 'Cambridge', '02138', 'Claudine Moreau']) {
      expect(flatTexts).toContain(expected);
    }
    expect(flatDets.some((d) => d.text.includes('148,500'))).toBe(false);
    expect(flatDets.some((d) => d.text === 'MA')).toBe(false);
  });

  it('detects flattened IRS comb-field SSN, routing, account, and 5-6 digit PINs without hijacking as PHONE', () => {
    const text = [
      'Your social security number   1 2 3 4 5 6 7 8 9',
      'b Routing number   0 2 1 0 0 0 0 2 1',
      '8 8 4 7 2 9 1 0 3 4',
      'd Account number',
      'Personal identification number (PIN)   4 9 2 8 1',
      'Identity Protection PIN, enter it here (see inst.)   6 5 4 3 2 1',
    ].join('\n');

    const unit = buildUnitFromString('u_comb', 'd_comb', text, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);
    expect(dets.find((d) => d.text === '1 2 3 4 5 6 7 8 9')?.type).toBe('SSN');
    expect(dets.find((d) => d.text === '0 2 1 0 0 0 0 2 1')?.type).toBe('ROUTING');
    expect(dets.find((d) => d.text === '8 8 4 7 2 9 1 0 3 4')?.type).toBe('BANK_ACCOUNT');
    expect(dets.find((d) => d.text === '4 9 2 8 1')?.type).toBe('ID_OTHER');
    expect(dets.find((d) => d.text === '6 5 4 3 2 1')?.type).toBe('ID_OTHER');
    expect(dets.some((d) => d.type === 'PHONE')).toBe(false);
  });

  it('protects 1099-B CUSIPs and traded security rows while catching brokerage recipient PII, advisors, PO Boxes & Control#', () => {
    const text = [
      'RECIPIENT INFORMATION',
      'Soren Lindqvist',
      'Bahnhofstrasse 42',
      '8001 Zurich',
      'PO Box 505005',
      'Louisville, KY 40233-500 5',
      'Control#: 1234 5678 9012',
      "Recipient's TIN: XXX-XX-6789",
      'Account Number: 4821-9034',
      'Schwab Financial Consultant: Marcus Holloway | Tel: 617-555-0192',
      '1a Description   CUSIP   1b Acquired 1c Disposed 1d Proceeds   1e Cost Basis',
      '150.0000 AAPL APPLE INC   037833100   02/14/2025 08/20/2025 $33,450.00   $29,120.50',
      '40.0000 NVDA NVIDIA CORP  67066G104   03/05/2025 06/18/2025 $5,420.80    $5,890.00',
    ].join('\n');

    const unit = buildUnitFromString('u_1099b', 'd_1099b', text, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);
    expect(dets.some((d) => d.type === 'PERSON' && d.text === 'Soren Lindqvist')).toBe(true);
    expect(dets.some((d) => d.type === 'PERSON' && d.text === 'Marcus Holloway')).toBe(true);
    expect(dets.some((d) => d.type === 'ADDRESS' && d.text === 'PO Box 505005')).toBe(true);
    expect(dets.some((d) => d.type === 'ADDRESS' && d.text === 'Louisville, KY 40233-500 5')).toBe(true);
    expect(dets.some((d) => d.type === 'DOC_REF' && d.text === '1234 5678 9012')).toBe(true);
    expect(dets.some((d) => d.type === 'BANK_ACCOUNT' && d.text === '4821-9034')).toBe(true);

    // Zero false positives on 9-digit CUSIPs, traded tickers, dollar proceeds, or ZIP+4 as PHONE!
    expect(dets.some((d) => d.text === '037833100')).toBe(false);
    expect(dets.some((d) => d.text.includes('NVIDIA') || d.text.includes('APPLE'))).toBe(false);
    expect(dets.some((d) => d.type === 'PHONE' && d.text.includes('40233'))).toBe(false);
    expect(dets.some((d) => d.text.includes('33,450') || d.text.includes('29,120'))).toBe(false);
  });
});
