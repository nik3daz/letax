import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { buildAnonymizedExport } from '../../src/anonymize/exporter';
import { reidentifyText } from '../../src/anonymize/reidentify';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { verifyAnonymizedText } from '../../src/verify/text-gate';

/**
 * Generates sanitized, purely fictitious structural replicas of four real cross-border tax forms:
 * 1. US Stock Plan Form 1099-DIV / 1099-B mailed to a French address (`PARIS 75011`, `NEW YORK NY 10004`, `State Name   State tax`)
 * 2. French Bank Statement (Livret) with dotless civility `M DUPONT NICOLAS`, `Titulaire(s) du compte :`, `Compte 19283746 50`, and RCS/ACPR legal footer
 * 3. Official French Avis d'impôt with 2D-DOC barcode font, `NA BAT NA` building line, vector-label Avis ref + FIP, spaced masked IBAN, SEPA RUM, and 5-digit BNC/RFR figures
 * 4. French Bulletin de Paie (ADP layout) with `NO DE SALARIE`, `LAST FIRST MIDDLE` + `CHEZ HOSTNAME`, multi-line wrapped IBAN, and `EMPLOYEUR   INFORMATIONS JOURNALIERES` table headers
 */
async function buildSyntheticCrossBorderPacket(): Promise<{
  ms1099Bytes: Uint8Array;
  frBankBytes: Uint8Array;
  frAvisBytes: Uint8Array;
  frPayslipBytes: Uint8Array;
}> {
  // 1. US Stock Plan Form 1099-DIV / 1099-B
  const ms = await PDFDocument.create();
  {
    const font = await ms.embedFont(StandardFonts.Helvetica);
    const bold = await ms.embedFont(StandardFonts.HelveticaBold);

    const p1 = ms.addPage([792, 612]);
    p1.drawText('STOCK PLAN ACCOUNT', { x: 320, y: 560, size: 11, font: bold });
    p1.drawText('FORM 1099 FOR 2025', { x: 320, y: 546, size: 10, font: bold });
    p1.drawText('Account Number: 1HH-XXX-XX-4821', { x: 460, y: 500, size: 9, font });
    p1.drawText('Tax ID Number: XXX-XX-4821', { x: 460, y: 486, size: 9, font });

    p1.drawText('Nicolas Dupont', { x: 180, y: 470, size: 9.5, font });
    p1.drawText('14 RUE OBERKAMPF', { x: 180, y: 456, size: 9.5, font });
    p1.drawText('Important income tax return document enclosed. For tax', { x: 460, y: 456, size: 9, font });
    p1.drawText('PARIS 75011', { x: 180, y: 442, size: 9.5, font });
    p1.drawText('advice, please consult your tax advisor.', { x: 460, y: 442, size: 9, font });
    p1.drawText('France', { x: 180, y: 428, size: 9.5, font });
    p1.drawText('Please refer to the Document Library on https://atwork.example-broker.com.', { x: 460, y: 400, size: 8.5, font });

    const p2 = ms.addPage([792, 612]);
    p2.drawText('STOCK PLAN ACCOUNT — FORM 1099-B FOR 2025', { x: 300, y: 560, size: 10, font: bold });
    p2.drawText('Account number: 1HH-XXX-XX-4821', { x: 360, y: 536, size: 9, font });
    p2.drawText('SS # XXX-XX-4821', { x: 560, y: 536, size: 9, font });
    p2.drawText('Nicolas Dupont', { x: 42, y: 510, size: 9.5, font });
    p2.drawText('Payer', { x: 470, y: 510, size: 9, font });
    p2.drawText('14 rue oberkampf', { x: 42, y: 496, size: 9.5, font });
    p2.drawText('Apex Capital Management, LLC.', { x: 470, y: 496, size: 9, font });
    p2.drawText('Paris 75011', { x: 42, y: 482, size: 9.5, font });
    p2.drawText('APEX BROKERAGE PARTNERS, LLC', { x: 470, y: 482, size: 9, font });
    p2.drawText('France', { x: 42, y: 468, size: 9.5, font });
    p2.drawText('NEW YORK NY 10004', { x: 470, y: 468, size: 9, font });
    p2.drawText('TAX ID NUMBER: 12-3456789', { x: 470, y: 452, size: 9, font });
    p2.drawText('QUESTIONS CALL:1-877-555-1099', { x: 470, y: 438, size: 9, font });

    p2.drawText('Description of property (Box 1a)/ CUSIP Number', { x: 42, y: 380, size: 8.5, font: bold });
    p2.drawText('Proceeds', { x: 360, y: 380, size: 8.5, font: bold });
    p2.drawText('State Name', { x: 520, y: 380, size: 8.5, font: bold });
    p2.drawText('State tax', { x: 640, y: 380, size: 8.5, font: bold });
    p2.drawText('AMAZON COM INC', { x: 42, y: 360, size: 9, font });
    p2.drawText('40.000000 11/15/17 02/24/25', { x: 200, y: 360, size: 9, font });
    p2.drawText('$8,698.37', { x: 360, y: 360, size: 9, font });
    p2.drawText('$2,250.80', { x: 440, y: 360, size: 9, font });
    p2.drawText('023135106', { x: 42, y: 348, size: 9, font });
    p2.drawText('Total Long Term - Noncovered Securities', { x: 42, y: 326, size: 9, font: bold });
    p2.drawText('$43,491.84', { x: 360, y: 326, size: 9, font: bold });
  }

  // 2. French Bank Statement (Livret) for the SAME taxpayer ("M DUPONT NICOLAS")
  const bank = await PDFDocument.create();
  {
    const font = await bank.embedFont(StandardFonts.Helvetica);
    const bold = await bank.embedFont(StandardFonts.HelveticaBold);
    const p1 = bank.addPage([595, 842]);

    p1.drawText('Relevé LIVRET DEV. DURABLE ET SOLID', { x: 250, y: 790, size: 11, font: bold });
    p1.drawText('Compte 19283746 50', { x: 250, y: 774, size: 9.5, font });
    p1.drawText('Arrêté au 31 décembre 2025', { x: 250, y: 754, size: 10, font });
    p1.drawText('8 RUE DU LOUVRE', { x: 42, y: 706, size: 9, font });
    p1.drawText('75009 PARIS', { x: 42, y: 692, size: 9, font });
    p1.drawText('M DUPONT NICOLAS', { x: 320, y: 682, size: 10, font });
    p1.drawText('Téléphone : 01 40 00 00 01', { x: 42, y: 668, size: 9, font });
    p1.drawText('44 BOULEVARD VOLTAIRE', { x: 320, y: 656, size: 9.5, font });
    p1.drawText('92110 CLICHY', { x: 320, y: 642, size: 9.5, font });
    p1.drawText('Titulaire(s) du compte : M DUPONT NICOLAS', { x: 48, y: 580, size: 9.5, font });

    p1.drawText('ANCIEN SOLDE AU 31 DÉCEMBRE 2024', { x: 48, y: 500, size: 9.5, font });
    p1.drawText('10,15 €', { x: 500, y: 500, size: 9.5, font });
    p1.drawText('NOUVEAU SOLDE AU 31 DÉCEMBRE 2025', { x: 48, y: 472, size: 9.5, font });
    p1.drawText('10,37 €', { x: 500, y: 472, size: 9.5, font });

    // Regulatory bank legal footer (should NOT produce false SIREN/PHONE/ADDRESS detections)
    p1.drawText(
      'Banque Exemple, société anonyme au capital de 147 000 001 €, immatriculée au RCS de Paris sous le numéro 552 032 534. Siège social : 103, rue de Grenelle, Paris 75007. ORIAS 07 030 182. ACPR située 4 Place de Budapest - CS 92459 - 75436 Paris Cedex 09.',
      { x: 42, y: 60, size: 7, font },
    );
  }

  // 3. Official French Avis d'impôt with 2D-DOC barcode font, NA BAT NA, spaced masked IBAN, and 5-digit BNC/RFR amounts
  const avis = await PDFDocument.create();
  {
    const font = await avis.embedFont(StandardFonts.Helvetica);
    const bold = await avis.embedFont(StandardFonts.HelveticaBold);
    const p1 = avis.addPage([595, 842]);

    p1.drawText('Impôt sur les revenus de 2023', { x: 120, y: 800, size: 12, font: bold });
    p1.drawText('AVIS_IR_RG', { x: 500, y: 800, size: 8, font });
    // Simulated 2D-DOC barcode font rows next to SIP address block
    p1.drawText('AABBCCDDEEFFGGHHIIJJKKLLMM NNOOPPAABBCCDDEEFFGGHHIIJJ', { x: 120, y: 760, size: 5.5, font });
    p1.drawText('CENTRE DES FINANCES PUBLIQUES', { x: 310, y: 760, size: 8.5, font });
    p1.drawText('CCDDFFEEGGHHIIJJKKLLMMNNOO PPAABBCCDDEEFFGGHHIIJJKKLL', { x: 120, y: 748, size: 5.5, font });
    p1.drawText('SIP PARIS 17E', { x: 310, y: 748, size: 8.5, font });
    p1.drawText('EEFFGGHHIIJJKKLLMMNNOOPPAA BBCCDDEEFFGGHHIIJJKKLLMMNN', { x: 120, y: 736, size: 5.5, font });
    p1.drawText('6A BD DE REIMS', { x: 310, y: 736, size: 8.5, font });
    p1.drawText('GGHHIIJJKKLLMMNNOOPPAABBCC DDEEFFGGHHIIJJKKLLMMNNOOPP', { x: 120, y: 724, size: 5.5, font });
    p1.drawText('75844 PARIS CEDEX 17', { x: 310, y: 724, size: 8.5, font });
    p1.drawText('2D-DOC', { x: 155, y: 710, size: 8, font });

    // Taxpayer references (labels drawn as vector curves in real DGFiP PDFs)
    p1.drawText('(C) :   30 24 912 045 811', { x: 42, y: 670, size: 9, font });
    p1.drawText('MOREL CLAIRE', { x: 310, y: 670, size: 9.5, font });
    p1.drawText('NA BAT NA', { x: 310, y: 656, size: 9.5, font });
    p1.drawText('24 75 0918273 45', { x: 120, y: 642, size: 9, font });
    p1.drawText('19 RUE LEGENDRE', { x: 310, y: 642, size: 9.5, font });
    p1.drawText('75017 PARIS', { x: 310, y: 628, size: 9.5, font });
    p1.drawText('751 12 34 9876543210 9 B', { x: 96, y: 590, size: 9, font });

    p1.drawText('Compte qui sera débité : FR76 1009 6000 500X XXXX XXX4 321', { x: 230, y: 460, size: 9, font });
    p1.drawText('Identifiant de la banque : BOUSFRPP', { x: 230, y: 446, size: 9, font });
    p1.drawText('Référence Unique Mandat : FR99ZZZ0012345X25A1B234567PAS1C99', { x: 230, y: 432, size: 9, font });

    const p2 = avis.addPage([595, 842]);
    p2.drawText('Avis d’impôt établi en 2024', { x: 42, y: 800, size: 11, font: bold });
    p2.drawText('Déclarant 1 - Nom de naissance : MOREL', { x: 120, y: 774, size: 9, font });
    p2.drawText('Abattement', { x: 42, y: 660, size: 9, font });
    p2.drawText('- 15420', { x: 280, y: 660, size: 9, font });
    p2.drawText('BNC pro., régime spécial, nets', { x: 42, y: 644, size: 9, font });
    p2.drawText('29610', { x: 280, y: 644, size: 9, font });
    p2.drawText('Revenu fiscal de référence', { x: 42, y: 612, size: 9, font: bold });
    p2.drawText('41280', { x: 500, y: 612, size: 9, font: bold });
    p2.drawText('PLAFOND EPARGNE RETRAITE', { x: 42, y: 596, size: 9, font: bold });
    p2.drawText('appelez le 0809 401 401', { x: 42, y: 520, size: 9, font });
  }

  // 4. French Bulletin de Paie (ADP multi-column layout)
  const payslip = await PDFDocument.create();
  {
    const font = await payslip.embedFont(StandardFonts.Helvetica);
    const bold = await payslip.embedFont(StandardFonts.HelveticaBold);
    const p1 = payslip.addPage([595, 842]);

    p1.drawText('BULLETIN DE PAIE', { x: 310, y: 804, size: 13, font: bold });
    p1.drawText('ACME FRANCE', { x: 64, y: 774, size: 9.5, font });
    p1.drawText('NO DE SALARIE : 00084219 EK00091234', { x: 310, y: 774, size: 9, font });
    p1.drawText("PERIODE D'EMPLOI DU : 01 SEPTEMBRE 2025", { x: 310, y: 760, size: 9, font });
    p1.drawText('0018 RUE DE LA PAIX', { x: 64, y: 746, size: 9.5, font });
    p1.drawText('AU : 30 SEPTEMBRE 2025', { x: 310, y: 746, size: 9, font });
    p1.drawText('75009 PARIS', { x: 64, y: 732, size: 9.5, font });
    p1.drawText('DATE DE PAIEMENT : 30 SEPTEMBRE 2025', { x: 310, y: 732, size: 9, font });
    p1.drawText('NO DE SECURITE SOCIALE : 285057510123432', { x: 310, y: 716, size: 9, font });
    p1.drawText('N° SIRET: 73282932000074', { x: 42, y: 690, size: 9, font });

    p1.drawText('CONVENTION COLLECTIVE: SYNTEC', { x: 42, y: 664, size: 8.5, font });
    p1.drawText('VALDEZ ELENA SOFIA', { x: 340, y: 664, size: 9.5, font: bold });
    p1.drawText('CHEZ MARTIN', { x: 340, y: 650, size: 9.5, font: bold });
    p1.drawText('22 RUE DES MARTYRS 2EME ETAGE', { x: 340, y: 636, size: 9.5, font: bold });
    p1.drawText('75020 PARIS', { x: 340, y: 622, size: 9.5, font: bold });

    // Multi-column payroll header & row that previously triggered false ORG matches
    p1.drawText('PART EMPLOYE', { x: 310, y: 540, size: 8.5, font: bold });
    p1.drawText('EMPLOYEUR', { x: 400, y: 540, size: 8.5, font: bold });
    p1.drawText('INFORMATIONS JOURNALIERES', { x: 480, y: 540, size: 8.5, font: bold });
    p1.drawText("AUTRES CHARGES DUES PAR L'EMPLOYEUR", { x: 42, y: 518, size: 8.5, font });
    p1.drawText('23890', { x: 410, y: 518, size: 8.5, font });
    p1.drawText('V 22 JT', { x: 480, y: 518, size: 8.5, font });

    // Multi-line wrapped IBAN & inverted short name in virement box
    p1.drawText('ELENA VALDEZ', { x: 295, y: 180, size: 9, font });
    p1.drawText('BIC : BNPAFRPPXXX', { x: 280, y: 164, size: 9, font });
    p1.drawText('IBAN: FR76 3000 6000 0112', { x: 280, y: 150, size: 9, font });
    p1.drawText('3456 7890 189', { x: 300, y: 138, size: 9, font });
  }

  return {
    ms1099Bytes: await ms.save(),
    frBankBytes: await bank.save(),
    frAvisBytes: await avis.save(),
    frPayslipBytes: await payslip.save(),
  };
}

describe('Cross-Border Real Forms Regression (1099-B, FR Bank Livret, DGFiP Avis w/ 2D-DOC, ADP FR Payslip)', () => {
  it('handles US 1099-B + FR Bank Statement cross-doc unification with zero column-bridge or footer false positives', async () => {
    const { ms1099Bytes, frBankBytes } = await buildSyntheticCrossBorderPacket();
    const doc1099 = await ingestPdfBytes(ms1099Bytes, { fileName: 'ms_1099_2025.pdf', runOcr: false });
    const docBank = await ingestPdfBytes(frBankBytes, { fileName: 'fr_livret_2025.pdf', runOcr: false });

    const allUnits = [...doc1099.units, ...docBank.units];
    const dets = runDetectionEnsemble(allUnits);
    const entities = buildEntitiesFromDetections(dets, allUnits);

    // Zero false positives on table headers, toll-free lines, or bank RCS/ACPR legal footer
    expect(dets.some((d) => d.text.includes('State tax'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Payer'))).toBe(false);
    expect(dets.some((d) => d.text.includes('TAX ID NUMBER'))).toBe(false);
    expect(dets.some((d) => d.text.includes('552 032 534'))).toBe(false);
    expect(dets.some((d) => d.text.includes('103, rue de Grenelle'))).toBe(false);
    expect(dets.some((d) => d.text.includes('4 Place de Budapest'))).toBe(false);
    expect(dets.some((d) => d.text.includes('1-877-555-1099'))).toBe(false);
    expect(dets.some((d) => d.text.includes('AMAZON COM INC'))).toBe(false);

    // "Nicolas Dupont" (1099) and "M DUPONT NICOLAS" (FR Bank) unify into ONE [[TAXPAYER]]!
    expect(entities.filter((e) => e.role === 'TAXPAYER')).toHaveLength(1);

    // Compte 19283746 50 is BANK_ACCOUNT, NOT PHONE
    expect(dets.find((d) => d.text === '19283746 50')?.type).toBe('BANK_ACCOUNT');

    const texts = dets.map((d) => d.text);
    expect(texts).toEqual(
      expect.arrayContaining([
        'Nicolas Dupont',
        'M DUPONT NICOLAS',
        '1HH-XXX-XX-4821',
        'XXX-XX-4821',
        '14 RUE OBERKAMPF',
        'PARIS 75011',
        'NEW YORK NY 10004',
        '12-3456789',
        'Apex Capital Management, LLC',
        '19283746 50',
        '44 BOULEVARD VOLTAIRE',
        '92110 CLICHY',
      ]),
    );

    const bundle = buildAnonymizedExport([doc1099, docBank], dets, entities, { taxYear: 2025 });
    expect(bundle.sections[0].docType).toBe('US Form 1099');
    expect(bundle.sections[1].docType).toBe('Bank Statement');
    expect(bundle.markdown).toContain('AMAZON COM INC');
    expect(bundle.markdown).toContain('$43,491.84');
    expect(bundle.markdown).toContain('10,37 €');

    const gate = verifyAnonymizedText(bundle.markdown, dets, [
      'Nicolas Dupont',
      'DUPONT NICOLAS',
      '1HH-XXX-XX-4821',
      '19283746 50',
      '14 RUE OBERKAMPF',
    ]);
    expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });
  });

  it('handles DGFiP Avis d’impôt (2D-DOC, NA BAT NA, masked spaced IBAN, vector labels) without redacting 5-digit tax amounts', async () => {
    const { frAvisBytes } = await buildSyntheticCrossBorderPacket();
    const docAvis = await ingestPdfBytes(frAvisBytes, { fileName: 'fr_avis_2023.pdf', runOcr: false });

    const dets = runDetectionEnsemble(docAvis.units);
    const entities = buildEntitiesFromDetections(dets, docAvis.units);

    // Zero false positives on NA BAT NA, helpline 0809 401 401, or 5-digit BNC/RFR amounts!
    expect(dets.some((d) => d.text.includes('NA BAT NA'))).toBe(false);
    expect(dets.some((d) => d.type === 'PHONE')).toBe(false);
    expect(dets.some((d) => d.text.includes('15420'))).toBe(false);
    expect(dets.some((d) => d.text.includes('29610'))).toBe(false);
    expect(dets.some((d) => d.text.includes('41280'))).toBe(false);

    const texts = dets.map((d) => d.text);
    expect(texts).toEqual(
      expect.arrayContaining([
        'MOREL CLAIRE',
        '30 24 912 045 811',
        '24 75 0918273 45',
        '751 12 34 9876543210 9 B',
        '19 RUE LEGENDRE',
        '75017 PARIS',
        '75844 PARIS CEDEX 17',
        'FR76 1009 6000 500X XXXX XXX4 321',
        'BOUSFRPP',
        'FR99ZZZ0012345X25A1B234567PAS1C99',
      ]),
    );
    expect(dets.some((d) => d.type === 'DOC_REF' && d.text.includes('AABBCCDDEEFFGGHHIIJJKKLLMM'))).toBe(true);

    const bundle = buildAnonymizedExport([docAvis], dets, entities, { taxYear: 2024 });
    expect(bundle.markdown).toContain('15420');
    expect(bundle.markdown).toContain('29610');
    expect(bundle.markdown).toContain('41280');
    expect(bundle.markdown).not.toContain('MOREL');
    expect(bundle.markdown).not.toContain('CLAIRE');

    const gate = verifyAnonymizedText(bundle.markdown, dets, ['MOREL', 'CLAIRE', '24 75 0918273 45', 'BOUSFRPP']);
    expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });
  });

  it('handles ADP French Bulletin de Paie (multi-line IBAN, NO DE SALARIE, CHEZ care-of, 3-part name unification, no payroll header false ORG)', async () => {
    const { frPayslipBytes } = await buildSyntheticCrossBorderPacket();
    const docPay = await ingestPdfBytes(frPayslipBytes, { fileName: 'fr_payslip_2025.pdf', runOcr: false });

    const dets = runDetectionEnsemble(docPay.units);
    const entities = buildEntitiesFromDetections(dets, docPay.units);

    // Zero false ORG on payroll table headers or employer charges
    expect(dets.some((d) => d.text.includes('INFORMATIONS JOURNALIERES'))).toBe(false);
    expect(dets.some((d) => d.text.includes('23890'))).toBe(false);
    expect(dets.some((d) => d.text.includes('DATE DE PAIEMENT'))).toBe(false);

    // "VALDEZ ELENA SOFIA" and "ELENA VALDEZ" unify into ONE [[TAXPAYER]] entity!
    expect(entities.filter((e) => e.role === 'TAXPAYER')).toHaveLength(1);
    expect(entities.find((e) => e.displayName === 'ACME FRANCE')?.role).toBe('EMPLOYER');

    const texts = dets.map((d) => d.text);
    expect(texts).toEqual(
      expect.arrayContaining([
        'ACME FRANCE',
        '00084219 EK00091234',
        '0018 RUE DE LA PAIX',
        '75009 PARIS',
        '285057510123432',
        '73282932000074',
        'VALDEZ ELENA SOFIA',
        'CHEZ MARTIN',
        '22 RUE DES MARTYRS 2EME ETAGE',
        '75020 PARIS',
        'ELENA VALDEZ',
        'BNPAFRPPXXX',
      ]),
    );
    expect(dets.some((d) => d.type === 'IBAN' && d.text.includes('FR76 3000 6000 0112') && d.text.includes('3456 7890 189'))).toBe(true);

    const bundle = buildAnonymizedExport([docPay], dets, entities, { taxYear: 2025 });
    expect(bundle.markdown).toContain('23890');
    const gate = verifyAnonymizedText(bundle.markdown, dets, [
      'VALDEZ',
      'ELENA',
      'CHEZ MARTIN',
      '00084219 EK00091234',
      'FR76 3000 6000 0112',
    ]);
    expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });

    const roundTrip = reidentifyText(bundle.documentsOnlyMarkdown, bundle.tagMap);
    expect(roundTrip.restoredText).toContain('FR76 3000 6000 0112');
    expect(roundTrip.restoredText).toContain('00084219 EK00091234');
  });

  it('verifies clean detections and passing verification gate on local git-ignored examples/2025/real-repro-2/*.pdf when present', async () => {
    const reproDir = path.resolve(process.cwd(), 'examples/2025/real-repro-2');
    if (!fs.existsSync(reproDir)) return;
    const pdfFiles = fs
      .readdirSync(reproDir)
      .filter((f) => f.toLowerCase().endsWith('.pdf'))
      .sort();
    if (pdfFiles.length < 5) return;

    const docs = await Promise.all(
      pdfFiles.map((fileName) =>
        ingestPdfBytes(new Uint8Array(fs.readFileSync(path.join(reproDir, fileName))), {
          fileName,
          runOcr: false,
        }),
      ),
    );

    // Verify each individual document passes the verification gate cleanly with zero known false-positive patterns
    for (const doc of docs) {
      const dets = runDetectionEnsemble(doc.units);
      const entities = buildEntitiesFromDetections(dets, doc.units);
      const bundle = buildAnonymizedExport([doc], dets, entities, { taxYear: 2025 });
      const gate = verifyAnonymizedText(bundle.markdown, dets);
      expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });

      expect(dets.some((d) => d.text.includes('State tax'))).toBe(false);
      expect(dets.some((d) => d.text.includes('INFORMATIONS JOURNALIERES'))).toBe(false);
      expect(dets.some((d) => d.text.includes('NA BAT NA'))).toBe(false);
      expect(dets.some((d) => d.text.includes('DATE DE PAIEMENT'))).toBe(false);
      expect(dets.some((d) => d.text.includes('TAX ID NUMBER'))).toBe(false);
      expect(dets.some((d) => d.text.includes('PLAFOND EPARGNE'))).toBe(false);
      expect(dets.some((d) => d.text.includes('0809 401 401'))).toBe(false);
    }

    // Cross-document unification checks: (01 + 02) share one [[TAXPAYER]], and (04 + 05) share one [[TAXPAYER]]
    const pair1Units = [...docs[0].units, ...docs[1].units];
    const pair1Ents = buildEntitiesFromDetections(runDetectionEnsemble(pair1Units), pair1Units);
    expect(pair1Ents.filter((e) => e.role === 'TAXPAYER')).toHaveLength(1);

    const pair2Units = [...docs[3].units, ...docs[4].units];
    const pair2Dets = runDetectionEnsemble(pair2Units);
    const pair2Ents = buildEntitiesFromDetections(pair2Dets, pair2Units);
    expect(pair2Ents.filter((e) => e.role === 'TAXPAYER')).toHaveLength(1);
    expect(pair2Ents.filter((e) => e.role === 'EMPLOYER' && e.primaryType === 'ORG')).toHaveLength(1);
    // Distinct office SIRETs across the two payslips both round-trip 1-to-1 without tag collision
    const pair2Bundle = buildAnonymizedExport([docs[3], docs[4]], pair2Dets, pair2Ents, { taxYear: 2025 });
    const pair2Restored = reidentifyText(pair2Bundle.documentsOnlyMarkdown, pair2Bundle.tagMap);
    for (const siret of new Set(pair2Dets.filter((d) => d.type === 'SIRET').map((d) => d.text))) {
      expect(pair2Restored.restoredText).toContain(siret);
    }
  });
});
