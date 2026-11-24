import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { computeNirKey } from '../detect/rules/checksums';

export interface DemoFile {
  fileName: string;
  bytes: Uint8Array;
}

/**
 * Generates an in-memory synthetic tax packet (US W-2, US Form 1040 fillable,
 * and French Avis d'imposition) using exclusively reserved fictitious identifiers.
 */
export async function generateSyntheticDemoPacket(): Promise<DemoFile[]> {
  const out: DemoFile[] = [];

  // 1. Synthetic US Form W-2 (2025)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([612, 792]);

    page.drawText('Form W-2 — Wage and Tax Statement — Tax Year 2025', { x: 48, y: 740, size: 14, font: bold });
    page.drawText("b Employer identification number (EIN): 12-3456789", { x: 48, y: 706, size: 11, font });
    page.drawText("c Employer's name: Northstar Robotics Inc", { x: 48, y: 686, size: 11, font });
    page.drawText('a Employee SSN: 987-65-4320', { x: 48, y: 656, size: 11, font });
    page.drawText("e Employee's name: Sophia Laurent", { x: 48, y: 636, size: 11, font });
    page.drawText('f Address: 742 Evergreen Terrace, Cambridge, MA 02138', { x: 48, y: 616, size: 11, font });
    page.drawText('Box 1 Wages, tips, other compensation: $128,400.00', { x: 48, y: 576, size: 11, font: bold });
    page.drawText('Box 2 Federal income tax withheld: $24,180.00', { x: 48, y: 556, size: 11, font });
    page.drawText('Box 3 Social security wages: $128,400.00', { x: 48, y: 536, size: 11, font });
    page.drawText('Box 4 Social security tax withheld: $7,960.80', { x: 48, y: 516, size: 11, font });
    page.drawText('Box 15 State: MA    Box 16 State wages: $128,400.00    Box 17 State income tax: $6,420.00', {
      x: 48,
      y: 486,
      size: 10,
      font,
    });

    out.push({ fileName: 'synthetic_us_w2_2025.pdf', bytes: await doc.save() });
  }

  // 2. Synthetic US Form 1040 (fillable AcroForm + native summary)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([612, 792]);
    const form = doc.getForm();

    page.drawText('Form 1040 — U.S. Individual Income Tax Return — 2025', {
      x: 48,
      y: 742,
      size: 14,
      font: bold,
      color: rgb(0.05, 0.1, 0.2),
    });
    page.drawText('Filing Status: Married filing jointly', { x: 48, y: 714, size: 11, font });
    page.drawText('Taxpayer Date of birth: 06/18/1984   Spouse SSN: 987-65-4321', { x: 48, y: 650, size: 10, font });
    page.drawText("Spouse's name: Marc Laurent", { x: 48, y: 632, size: 10, font });
    page.drawText('Routing number: 021000021   Account number: 0099112233', { x: 48, y: 604, size: 10, font });
    page.drawText('Preparer PTIN: P01234567   Email: sophia.laurent@example.org   Phone: (617) 555-0142', {
      x: 48,
      y: 586,
      size: 10,
      font,
    });
    page.drawText('Line 1a Total amount from Form(s) W-2, box 1: $128,400.00', { x: 48, y: 546, size: 11, font });
    page.drawText('Line 2b Taxable interest: $1,350.00', { x: 48, y: 526, size: 11, font });
    page.drawText('Line 11 Adjusted gross income: $129,750.00', { x: 48, y: 506, size: 11, font: bold });
    page.drawText('Line 24 Total tax: $16,890.00', { x: 48, y: 486, size: 11, font });
    page.drawText('Line 25a Federal income tax withheld from Form(s) W-2: $24,180.00', {
      x: 48,
      y: 466,
      size: 11,
      font,
    });

    const fName = form.createTextField('f1_01_taxpayer_name');
    fName.setText('Sophia Laurent');
    fName.addToPage(page, { x: 48, y: 678, width: 220, height: 18 });

    const fSsn = form.createTextField('f1_02_taxpayer_ssn');
    fSsn.setText('987-65-4320');
    fSsn.addToPage(page, { x: 290, y: 678, width: 140, height: 18 });

    out.push({ fileName: 'synthetic_us_1040_2025.pdf', bytes: await doc.save() });
  }

  // 3. Synthetic French Avis d'Imposition (2025 sur les revenus 2024)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 842]);
    const nirKey = computeNirKey('2840675114028');

    page.drawText('DIRECTION GENERALE DES FINANCES PUBLIQUES — Avis 2025 sur les revenus de 2024', {
      x: 44,
      y: 792,
      size: 12,
      font: bold,
    });
    // Recipient letter window
    page.drawText('Sophia Laurent', { x: 320, y: 748, size: 11, font });
    page.drawText('14 rue de Rivoli', { x: 320, y: 732, size: 11, font });
    page.drawText('75004 PARIS', { x: 320, y: 716, size: 11, font });

    page.drawText("Numero fiscal : 01 23 456 789 012   Reference de l'avis : 25 75 A012345 67", {
      x: 44,
      y: 676,
      size: 10,
      font,
    });
    page.drawText(`NIR : 2 84 06 75 114 028 ${nirKey}   Nee le 18/06/1984`, { x: 44, y: 656, size: 10, font });
    page.drawText('Employeur : Atelier Lumiere SAS   SIRET : 732 829 320 00074', {
      x: 44,
      y: 636,
      size: 10,
      font,
    });
    page.drawText('IBAN : FR76 3000 6000 0112 3456 7890 189   BIC : BNPAFRPPXXX', {
      x: 44,
      y: 616,
      size: 10,
      font,
    });
    page.drawText('1AJ Salaires, traitements (Declarant 1) : 52 400,00 EUR', { x: 44, y: 572, size: 11, font });
    page.drawText('Nombre de parts : 2,00', { x: 44, y: 552, size: 11, font });
    page.drawText('Revenu fiscal de reference : 47 160 EUR', { x: 44, y: 532, size: 11, font: bold });
    page.drawText('Impot sur les revenus soumis au bareme : 3 410 EUR', { x: 44, y: 512, size: 11, font });

    out.push({ fileName: 'synthetic_fr_avis_2025.pdf', bytes: await doc.save() });
  }

  return out;
}
