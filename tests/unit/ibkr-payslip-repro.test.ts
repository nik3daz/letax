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
 * Generates sanitized, fictitious structural replicas of:
 * 1. Multi-page Brokerage Activity Statement (IBKR layout: Account Information table without colons,
 *    dense multi-column MTM/Realized/Forex/Dividend numeric grids, 9-digit security Conids, 12-char ISINs,
 *    Transfers `Xfer Account`, and `Notes/Legal Notes` sub-custodians + helpdesk URL/phone).
 * 2. Two-column International / Swiss Payslip (`Employee Name: Last First   Employer GmbH`,
 *    Germanic street-first addresses `Bahnhofstrasse 25` & `Europa-Platz 1`, 4-digit Swiss postal codes,
 *    `Employee ID`, multi-column social-security decimals, and `Bank name   UBS Switzerland AG   XXXXXXXX9K7P`).
 */
async function buildSyntheticBrokerageAndSwissPayslipPdfs(): Promise<{
  ibkrBytes: Uint8Array;
  payslipBytes: Uint8Array;
}> {
  // 1. Synthetic Brokerage Activity Statement
  const ibkr = await PDFDocument.create();
  {
    const font = await ibkr.embedFont(StandardFonts.Helvetica);
    const bold = await ibkr.embedFont(StandardFonts.HelveticaBold);

    const p1 = ibkr.addPage([792, 612]);
    p1.drawText('Activity Statement — January 1, 2025 - December 31, 2025', { x: 40, y: 575, size: 13, font: bold });
    p1.drawText(
      'Interactive Brokers (U.K.) Limited, 20 Fenchurch Street, Floor 12, London EC3M 3BY, UK. Authorised and regulated by the Financial Conduct Authority',
      { x: 40, y: 552, size: 8.5, font },
    );
    p1.drawText('Account Information', { x: 40, y: 528, size: 11, font: bold });
    p1.drawText('Name', { x: 40, y: 510, size: 9.5, font });
    p1.drawText('Daniel Mercer', { x: 185, y: 510, size: 9.5, font });
    p1.drawText('Account', { x: 40, y: 494, size: 9.5, font });
    p1.drawText('U98765432', { x: 185, y: 494, size: 9.5, font });
    p1.drawText('Account Type', { x: 40, y: 478, size: 9.5, font });
    p1.drawText('Individual', { x: 185, y: 478, size: 9.5, font });
    p1.drawText('Base Currency', { x: 40, y: 462, size: 9.5, font });
    p1.drawText('CHF', { x: 185, y: 462, size: 9.5, font });

    // Dense multi-column financial rows that previously triggered libphonenumber-js false positives
    p1.drawText('Mark-to-Market Performance Summary', { x: 40, y: 430, size: 11, font: bold });
    p1.drawText('ESGD     0     400     --     95.0900     1,593.63     16.08     -1.62     485.31     2,093.41', {
      x: 40,
      y: 410,
      size: 9,
      font,
    });
    p1.drawText('GOOG     800     500     190.4400     313.8000     62,375.77     -3,063.17     -5.41     378.03     59,685.22', {
      x: 40,
      y: 394,
      size: 9,
      font,
    });
    p1.drawText('VOO     1,009     1,009     457.838466667     627.1300     70,812.56     0.00     0.00     4,946.84     75,759.40', {
      x: 40,
      y: 378,
      size: 9,
      font,
    });
    p1.drawText('USD     8,771.89     0.790832662     -6,937.10     0.79268     6,953.30     16.20', {
      x: 40,
      y: 362,
      size: 9,
      font,
    });
    p1.drawText('Transfers', { x: 40, y: 334, size: 11, font: bold });
    p1.drawText('Symbol     Date     Type     Direction     Xfer Company     Xfer Account     Quantity     Market Value', {
      x: 40,
      y: 318,
      size: 9,
      font,
    });
    p1.drawText('GOOG     2025-09-03     FOP     In     --     MS87654321     1,000     211,990.00', {
      x: 40,
      y: 302,
      size: 9,
      font,
    });
    p1.drawText('Financial Instrument Information', { x: 40, y: 274, size: 11, font: bold });
    p1.drawText('ESGD     ISHARES TRUST ISHARES ESG AW     238760476     US46435G5163     ESGD     NASDAQ     1     ETF', {
      x: 40,
      y: 258,
      size: 9,
      font,
    });
    p1.drawText('GOOG     ALPHABET INC-CL C     208813720     US02079K1079     GOOG     NASDAQ     1     COMMON', {
      x: 40,
      y: 242,
      size: 9,
      font,
    });

    const p2 = ibkr.addPage([792, 612]);
    p2.drawText('Notes/Legal Notes', { x: 40, y: 575, size: 12, font: bold });
    p2.drawText(
      '7. Further description of our services is available on our website: https://gdcdyn.interactivebrokers.com/Universal/servlet/Registration_v2.formSampleView?formdb=4378',
      { x: 40, y: 548, size: 8.5, font },
    );
    p2.drawText(
      '1. You can contact the IBUK Customer Service team on +44 207-710-5695 or www.ibkr.co.uk/support.',
      { x: 40, y: 528, size: 8.5, font },
    );
    p2.drawText(
      '2. For exchanges where IBUK is not a direct clearing member, IBUK may use clearing agents or sub-custodians: Interactive Brokers Canada Inc.; IBKR Financial Services AG; Interactive Brokers LLC, member of SIPC.',
      { x: 40, y: 508, size: 8.5, font },
    );
  }

  // 2. Synthetic Two-Column Swiss Payslip
  const payslip = await PDFDocument.create();
  {
    const font = await payslip.embedFont(StandardFonts.Helvetica);
    const bold = await payslip.embedFont(StandardFonts.HelveticaBold);
    const p1 = payslip.addPage([595, 842]);

    p1.drawText('PAYSLIP / CONFIDENTIAL', { x: 210, y: 796, size: 13, font: bold });
    // Left column (Employee) & Right column (Employer) on the exact same Y coordinates!
    p1.drawText('Employee Name: Mercer Daniel', { x: 42, y: 756, size: 10, font });
    p1.drawText('Acme Switzerland GmbH', { x: 310, y: 756, size: 10, font: bold });

    p1.drawText('Bahnhofstrasse 25', { x: 42, y: 740, size: 10, font });
    p1.drawText('Europa-Platz 1', { x: 310, y: 740, size: 10, font });

    p1.drawText('8004 Zürich', { x: 42, y: 724, size: 10, font });
    p1.drawText('8004 Zurich', { x: 310, y: 724, size: 10, font });

    p1.drawText('Employee ID:     847466', { x: 42, y: 706, size: 10, font });
    p1.drawText('Pay Period     December 2025', { x: 310, y: 706, size: 10, font });

    p1.drawText('Tax Canton:     ZH261', { x: 42, y: 690, size: 10, font });
    p1.drawText('Date of payment: 21 December 2025', { x: 310, y: 690, size: 10, font });

    p1.drawText('Taxable Earnings     Monthly Salary     Cash     0.00     13,846.15', { x: 42, y: 650, size: 9.5, font });
    p1.drawText('Swiss Social Security     430.30     5.30     1,469.70', { x: 42, y: 630, size: 9.5, font });
    p1.drawText('Net Pay     18,437.65 CHF', { x: 42, y: 610, size: 10, font: bold });

    p1.drawText('Payment Details', { x: 42, y: 580, size: 10.5, font: bold });
    p1.drawText('Payment Method', { x: 42, y: 564, size: 9.5, font: bold });
    p1.drawText('Bank name', { x: 165, y: 564, size: 9.5, font: bold });
    p1.drawText('IBAN', { x: 330, y: 564, size: 9.5, font: bold });
    p1.drawText('Amount', { x: 470, y: 564, size: 9.5, font: bold });

    p1.drawText('Payroll ACH', { x: 42, y: 548, size: 9.5, font });
    p1.drawText('UBS Switzerland AG', { x: 165, y: 548, size: 9.5, font });
    p1.drawText('XXXXXXXX9K7P', { x: 330, y: 548, size: 9.5, font });
    p1.drawText('18,437.65', { x: 470, y: 548, size: 9.5, font });
  }

  return {
    ibkrBytes: await ibkr.save(),
    payslipBytes: await payslip.save(),
  };
}

describe('Brokerage Activity Statement (IBKR) & Two-Column Swiss Payslip Redaction Regression', () => {
  it('eliminates multi-column phone/ORG false positives, preserves ISINs/Conids/amounts, and catches brokerage accounts, masked IBANs, employee IDs, and Swiss addresses', async () => {
    const { ibkrBytes, payslipBytes } = await buildSyntheticBrokerageAndSwissPayslipPdfs();
    const docIbkr = await ingestPdfBytes(ibkrBytes, { fileName: 'ibkr_2025.pdf', runOcr: false });
    const docPay = await ingestPdfBytes(payslipBytes, { fileName: 'swiss_payslip_2025.pdf', runOcr: false });

    const allUnits = [...docIbkr.units, ...docPay.units];
    const dets = runDetectionEnsemble(allUnits);
    const entities = buildEntitiesFromDetections(dets, allUnits);

    // 1. ZERO false-positive PHONE matches on table numbers, Conids (238760476), FX rates, or Legal Notes helpdesk!
    expect(dets.filter((d) => d.type === 'PHONE')).toEqual([]);

    // 2. Employee Name ("Mercer Daniel") and Employer ("Acme Switzerland GmbH") on the same line MUST NOT merge!
    expect(dets.some((d) => d.text.includes('Mercer Daniel') && d.text.includes('Acme'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Payroll ACH'))).toBe(false);

    // 3. "Daniel Mercer" (IBKR) and "Mercer Daniel" (Swiss Payslip) unify into ONE [[TAXPAYER]] entity!
    const taxpayerEnts = entities.filter((e) => e.role === 'TAXPAYER');
    expect(taxpayerEnts).toHaveLength(1);
    expect(taxpayerEnts[0].tag).toBe('[[TAXPAYER]]');

    // 4. Employer vs Bank roles are inferred accurately, and Legal Notes sub-custodians are ignored
    expect(entities.find((e) => e.displayName === 'Acme Switzerland GmbH')?.role).toBe('EMPLOYER');
    expect(entities.find((e) => e.displayName === 'UBS Switzerland AG')?.role).toBe('BANK');
    expect(dets.some((d) => d.text.includes('Interactive Brokers Canada'))).toBe(false);

    // 5. Both distinct brokerage accounts (U98765432 & MS87654321), masked IBAN (XXXXXXXX9K7P), Employee ID (847466), and all Swiss addresses are caught
    const detectedTexts = dets.map((d) => d.text);
    expect(detectedTexts).toEqual(
      expect.arrayContaining([
        'Daniel Mercer',
        'Mercer Daniel',
        'U98765432',
        'MS87654321',
        'Acme Switzerland GmbH',
        'UBS Switzerland AG',
        'XXXXXXXX9K7P',
        '847466',
        'Bahnhofstrasse 25',
        'Europa-Platz 1',
        '8004 Zürich',
      ]),
    );

    // 6. Export bundle preserves 100% of ISINs, Conids, tickers, and financial amounts, passes verification gate,
    //    and restores distinct brokerage account numbers 1-to-1 without tag collision!
    const bundle = buildAnonymizedExport([docIbkr, docPay], dets, entities, { taxYear: 2025 });
    expect(bundle.sections[0].docType).toBe('Brokerage Activity Statement');
    expect(bundle.sections[1].docType).toBe('Payslip / Salary Statement');

    expect(bundle.markdown).toContain('US02079K1079');
    expect(bundle.markdown).toContain('US46435G5163');
    expect(bundle.markdown).toContain('238760476');
    expect(bundle.markdown).toContain('ALPHABET INC-CL C');
    expect(bundle.markdown).toContain('62,375.77');
    expect(bundle.markdown).toContain('18,437.65 CHF');

    const gate = verifyAnonymizedText(bundle.markdown, dets, [
      'Daniel Mercer',
      'Mercer Daniel',
      'U98765432',
      'MS87654321',
      'XXXXXXXX9K7P',
      '847466',
      'Bahnhofstrasse 25',
      'Europa-Platz 1',
    ]);
    expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });

    // Verify 1-to-1 round-trip re-identification of BOTH brokerage accounts!
    const roundTrip = reidentifyText(bundle.documentsOnlyMarkdown, bundle.tagMap);
    expect(roundTrip.restoredText).toContain('U98765432');
    expect(roundTrip.restoredText).toContain('MS87654321');
    expect(roundTrip.restoredText).toContain('XXXXXXXX9K7P');
    expect(roundTrip.restoredText).toContain('847466');
  });

  it('verifies clean detections on local git-ignored examples/2025/real-repro/*.pdf when present', async () => {
    const reproDir = path.resolve(process.cwd(), 'examples/2025/real-repro');
    if (!fs.existsSync(reproDir)) return;
    const pdfFiles = fs
      .readdirSync(reproDir)
      .filter((f) => f.toLowerCase().endsWith('.pdf'))
      .sort();
    if (pdfFiles.length < 2) return;

    const docs = await Promise.all(
      pdfFiles.map((fileName) =>
        ingestPdfBytes(new Uint8Array(fs.readFileSync(path.join(reproDir, fileName))), {
          fileName,
          runOcr: false,
        }),
      ),
    );

    const allUnits = docs.flatMap((d) => d.units);
    const dets = runDetectionEnsemble(allUnits);
    const entities = buildEntitiesFromDetections(dets, allUnits);

    // Zero false-positive PHONE hits on dense financial tables or Legal Notes
    expect(dets.filter((d) => d.type === 'PHONE')).toEqual([]);
    // Zero column-merged false ORG spans
    expect(dets.some((d) => d.text.includes('Payroll ACH'))).toBe(false);
    expect(dets.some((d) => d.text.includes('Interactive Brokers Canada'))).toBe(false);

    // Cross-document person unification into single [[TAXPAYER]]
    expect(entities.filter((e) => e.role === 'TAXPAYER')).toHaveLength(1);

    // Expected PII category coverage across brokerage statement + Swiss payslip
    const distinctBankAccounts = new Set(dets.filter((d) => d.type === 'BANK_ACCOUNT').map((d) => d.text));
    expect(distinctBankAccounts.size).toBeGreaterThanOrEqual(2);
    expect(dets.filter((d) => d.type === 'IBAN').length).toBeGreaterThanOrEqual(1);
    expect(dets.filter((d) => d.type === 'ID_OTHER').length).toBeGreaterThanOrEqual(1);
    expect(dets.filter((d) => d.type === 'ADDRESS').length).toBeGreaterThanOrEqual(3);

    const bundle = buildAnonymizedExport(docs, dets, entities, { taxYear: 2025 });
    const gate = verifyAnonymizedText(bundle.markdown, dets);
    expect(gate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });

    // Every distinct detected BANK_ACCOUNT must survive 1-to-1 round-trip restoration
    const restored = reidentifyText(bundle.documentsOnlyMarkdown, bundle.tagMap);
    for (const acct of distinctBankAccounts) {
      expect(restored.restoredText).toContain(acct);
    }
  });
});
