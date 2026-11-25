import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { computeNirKey } from '../detect/rules/checksums';
import type { DemoFile } from './synthetic-demo';

export interface SyntheticFrenchCase {
  files: DemoFile[];
  groundTruthPii: string[];
  expectedVisibleAmounts: string[];
}

/**
 * Generates a 4-document French synthetic tax packet (`M10`):
 * 1. Avis d'imposition (with simulated 2D-Doc header box)
 * 2. Déclaration des revenus Cerfa 2042 (fillable AcroForm + Cerfa boxes)
 * 3. Bulletin de paie (Décembre 2025)
 * 4. Relevé d'Identité Bancaire (RIB)
 */
export async function generateSyntheticFrenchPacket(taxYear = 2025): Promise<SyntheticFrenchCase> {
  const files: DemoFile[] = [];
  const nirBody = '1820475116042';
  const nirKey = computeNirKey(nirBody);
  const formattedNir = `1 82 04 75 116 042 ${nirKey}`;

  // 1. Avis d'imposition (Avis YYYY+1 sur les revenus de YYYY)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 842]);

    page.drawText(
      `DIRECTION GENERALE DES FINANCES PUBLIQUES — Avis ${taxYear + 1} sur les revenus de ${taxYear}`,
      { x: 42, y: 796, size: 11.5, font: bold },
    );

    // Simulated visual 2D-Doc square matrix in top-left header
    page.drawRectangle({
      x: 42,
      y: 706,
      width: 68,
      height: 68,
      borderColor: rgb(0.1, 0.1, 0.1),
      borderWidth: 1.5,
    });
    page.drawText('2D-DOC', { x: 56, y: 736, size: 9, font: bold });

    // Recipient address block
    page.drawText('Julien Moreau', { x: 330, y: 752, size: 11, font });
    page.drawText('24 avenue Victor Hugo', { x: 330, y: 736, size: 11, font });
    page.drawText('69002 LYON', { x: 330, y: 720, size: 11, font });

    page.drawText("Numero fiscal : 12 34 567 890 123   Reference de l'avis : 26 69 A987654 32", {
      x: 42,
      y: 668,
      size: 10,
      font,
    });
    page.drawText(`Declarant 1 : Julien Moreau   Date de naissance : 12/04/1982`, {
      x: 42,
      y: 648,
      size: 10,
      font,
    });
    page.drawText('1AJ Salaires, traitements (Declarant 1) : 68 500,00 EUR', { x: 42, y: 604, size: 11, font });
    page.drawText('2TR Produits de placement a revenu fixe : 1 840,00 EUR', { x: 42, y: 584, size: 11, font });
    page.drawText('Revenu fiscal de reference : 63 490 EUR', { x: 42, y: 556, size: 11, font: bold });
    page.drawText('Impot sur les revenus soumis au bareme : 9 120 EUR', { x: 42, y: 536, size: 11, font });

    files.push({ fileName: `synthetic_fr_avis_${taxYear}.pdf`, bytes: await doc.save() });
  }

  // 2. Déclaration des revenus 2042 (fillable AcroForm)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 842]);
    const form = doc.getForm();

    page.drawText(`Formulaire 2042 — Declaration des revenus de ${taxYear}`, {
      x: 42,
      y: 796,
      size: 13,
      font: bold,
    });

    const fNom = form.createTextField('declarant_1_nom_prenom');
    fNom.setText('Julien Moreau');
    fNom.addToPage(page, { x: 42, y: 748, width: 220, height: 18 });

    const fSpi = form.createTextField('declarant_1_numero_fiscal');
    fSpi.setText('1234567890123');
    fSpi.addToPage(page, { x: 280, y: 748, width: 160, height: 18 });

    page.drawText('Adresse au 1er janvier : 24 avenue Victor Hugo, 69002 LYON', {
      x: 42,
      y: 716,
      size: 10,
      font,
    });
    page.drawText('1AJ Traitements et salaires Declarant 1 : 68 500,00 EUR', { x: 42, y: 676, size: 11, font });
    page.drawText('2TR Interets et autres produits de placement : 1 840,00 EUR', { x: 42, y: 656, size: 11, font });
    page.drawText('6DD Deductions diverses (PER) : 4 500,00 EUR', { x: 42, y: 636, size: 11, font });

    files.push({ fileName: `synthetic_fr_2042_${taxYear}.pdf`, bytes: await doc.save() });
  }

  // 3. Bulletin de paie (Décembre YYYY)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 842]);

    page.drawText(`BULLETIN DE PAIE — Periode : Decembre ${taxYear}`, {
      x: 42,
      y: 796,
      size: 13,
      font: bold,
    });
    page.drawText('Employeur : Lumiere Biotech SAS   SIRET : 732 829 320 00074', {
      x: 42,
      y: 760,
      size: 10,
      font,
    });
    page.drawText('Nom du salarie : Julien Moreau', { x: 42, y: 736, size: 10, font });
    page.drawText(`NIR : ${formattedNir}`, { x: 42, y: 716, size: 10, font });
    page.drawText('Cumul net imposable annuel : 68 500,00 EUR', { x: 42, y: 672, size: 11, font: bold });
    page.drawText('Net a payer avant impot sur le revenu : 4 680,40 EUR', { x: 42, y: 650, size: 11, font });
    page.drawText('Impot sur le revenu preleve a la source (PAS) : 645,00 EUR', {
      x: 42,
      y: 630,
      size: 11,
      font,
    });

    files.push({ fileName: `synthetic_fr_bulletin_paie_${taxYear}.pdf`, bytes: await doc.save() });
  }

  // 4. Relevé d'Identité Bancaire (RIB)
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 420]);

    page.drawText("RELEVE D'IDENTITE BANCAIRE (RIB)", { x: 42, y: 372, size: 13, font: bold });
    page.drawText('Titulaire du compte : Julien Moreau', { x: 42, y: 336, size: 10.5, font });
    page.drawText('Domicile : 24 avenue Victor Hugo, 69002 LYON', { x: 42, y: 316, size: 10.5, font });
    page.drawText('IBAN : FR76 3000 6000 0112 3456 7890 189   BIC : BNPAFRPPXXX', {
      x: 42,
      y: 284,
      size: 11,
      font: bold,
    });

    files.push({ fileName: `synthetic_fr_rib_${taxYear}.pdf`, bytes: await doc.save() });
  }

  return {
    files,
    groundTruthPii: [
      'Julien Moreau',
      'Moreau',
      '24 avenue Victor Hugo',
      '12 34 567 890 123',
      '1234567890123',
      '26 69 A987654 32',
      formattedNir,
      '12/04/1982',
      'Lumiere Biotech SAS',
      '732 829 320 00074',
      'FR76 3000 6000 0112 3456 7890 189',
    ],
    expectedVisibleAmounts: ['68 500,00 EUR', '1 840,00 EUR', '63 490 EUR', '4 680,40 EUR'],
  };
}
