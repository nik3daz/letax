import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';
import { analyzeSalyRollover } from '../../src/xlsx/saly';
import {
  deriveTemplateFromBlankAndFilled,
  rebindTemplateToWorkbook,
} from '../../src/xlsx/template-derive';

describe('M5e & §6B.4 — Prior-Year SALY Missing-Doc Radar and Label-Anchored Templates', () => {
  it('flags missing recurring prior-year employers, foreign banks, rental schedules, and unanswered SALY prompts', async () => {
    // Prior year workbook had Employer "Cyberdyne Systems Corp" + Rental income on "US Rental to 2044"
    const priorWb = new ExcelJS.Workbook();
    const s1 = priorWb.addWorksheet('US Leadsheet');
    s1.getCell('A1').value = 'Employer Name';
    s1.getCell('B1').value = 'Wages';
    s1.getCell('A2').value = 'Northstar Robotics Inc';
    s1.getCell('B2').value = 120000;

    const rental = priorWb.addWorksheet('US Rental to 2044');
    rental.getCell('A1').value = 'Gross Rent';
    rental.getCell('B1').value = 24000;
    const priorBytes = new Uint8Array((await priorWb.xlsx.writeBuffer()) as ArrayBuffer);

    // Current blank lead sheet has an unanswered "Confirmed with Client SALY?" prompt
    const currWb = new ExcelJS.Workbook();
    const cs = currWb.addWorksheet('Input Sheet');
    cs.getCell('A5').value = 'Confirmed with Client SALY?';
    const currBlankBytes = new Uint8Array((await currWb.xlsx.writeBuffer()) as ArrayBuffer);

    // Current year packet has Northstar Robotics Inc W-2, but NO document for Vault's [[EMPLOYER_2]] ("Acorn Bio Labs") and NO Rental 2044!
    const packet = await generateSyntheticDemoPacket();
    const w2 = await ingestPdfBytes(packet[0].bytes, { fileName: packet[0].fileName, runOcr: false });
    const dets = runDetectionEnsemble(w2.units);
    const ents = buildEntitiesFromDetections(dets, w2.units);

    const saly = await analyzeSalyRollover({
      priorYearXlsxBytes: priorBytes,
      currentLeadSheetBytes: currBlankBytes,
      vaultEntities: [
        { tag: '[[EMPLOYER_1]]', role: 'EMPLOYER', displayName: 'Northstar Robotics Inc' },
        { tag: '[[EMPLOYER_2]]', role: 'EMPLOYER', displayName: 'Acorn Bio Labs' },
      ],
      currentDocs: [w2],
      currentEntities: ents,
    });

    expect(saly.matchedEntities.map((e) => e.tag)).toContain('[[EMPLOYER_1]]');
    expect(saly.missingEntities.map((e) => e.tag)).toContain('[[EMPLOYER_2]]');
    expect(saly.missingCategories.some((c) => c.category.includes('Rental'))).toBe(true);
    expect(saly.unconfirmedSalyQuestions).toHaveLength(1);
    expect(saly.promptCarryoverMarkdown).toContain('[[EMPLOYER_2]]');
    expect(saly.promptCarryoverMarkdown).not.toContain('Acorn Bio Labs'); // Zero real PII in promptCarryoverMarkdown!
  });

  it('derives input/pii/formula roles from blank vs. filled workbooks and re-binds when rows shift next year', async () => {
    const blank24 = new ExcelJS.Workbook();
    const bws = blank24.addWorksheet('Summary');
    bws.getCell('A1').value = 'Item';
    bws.getCell('B1').value = 'Amount';
    bws.getCell('A2').value = 'Taxpayer SSN';
    bws.getCell('A3').value = 'W-2 Wages';
    bws.getCell('A4').value = 'Total';
    bws.getCell('B4').value = { formula: 'SUM(B3:B3)', result: 0 };
    const blank24Bytes = new Uint8Array((await blank24.xlsx.writeBuffer()) as ArrayBuffer);

    const filled24 = new ExcelJS.Workbook();
    await filled24.xlsx.load(blank24Bytes.buffer as ArrayBuffer);
    const fws = filled24.getWorksheet('Summary')!;
    fws.getCell('B2').value = '987-65-4320';
    fws.getCell('B3').value = 128400;
    const filled24Bytes = new Uint8Array((await filled24.xlsx.writeBuffer()) as ArrayBuffer);

    const tmpl24 = await deriveTemplateFromBlankAndFilled(blank24Bytes, filled24Bytes, 2024);
    expect(tmpl24.cells.find((c) => c.cellRef === 'B2')?.role).toBe('pii');
    expect(tmpl24.cells.find((c) => c.cellRef === 'B3')?.role).toBe('input');
    expect(tmpl24.cells.find((c) => c.cellRef === 'B4')?.role).toBe('formula');

    // In 2025, an extra row is inserted at row 3, shifting "W-2 Wages" from row 3 -> row 4!
    const blank25 = new ExcelJS.Workbook();
    const nws = blank25.addWorksheet('Summary');
    nws.getCell('A1').value = 'Item';
    nws.getCell('B1').value = 'Amount';
    nws.getCell('A2').value = 'Taxpayer SSN';
    nws.getCell('A3').value = 'New 2025 Header Note';
    nws.getCell('A4').value = 'W-2 Wages';
    nws.getCell('A5').value = 'Total';
    nws.getCell('B5').value = { formula: 'SUM(B4:B4)', result: 0 };
    const blank25Bytes = new Uint8Array((await blank25.xlsx.writeBuffer()) as ArrayBuffer);

    const rebound = await rebindTemplateToWorkbook(tmpl24, blank25Bytes, 2025);
    expect(rebound.unmatchedRules).toEqual([]);
    expect(rebound.template.cells.find((c) => c.rowLabel === 'W-2 Wages')?.cellRef).toBe('B4');
  });
});
