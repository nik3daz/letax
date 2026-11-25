import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { buildAnonymizedExport } from '../../src/anonymize/exporter';
import { buildLlmBundle } from '../../src/bundle/builder';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';
import { XlsxMacroError, anonymizeLeadSheetXlsx } from '../../src/xlsx/leadsheet';
import {
  reidentifyLeadSheetMergeMode,
  reidentifyLeadSheetPatchMode,
  upsertWorksheetCellXml,
} from '../../src/xlsx/reidentify-xlsx';

async function createRichTestLeadSheet(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Jean Preparer';
  wb.lastModifiedBy = 'Jean Preparer';
  wb.company = 'Laurent Advisory Partners';
  wb.title = 'Sophia Laurent 2025 Lead Sheet';

  const ws = wb.addWorksheet('Summary');
  ws.getCell('A1').value = 'Field';
  ws.getCell('B1').value = 'Value';
  ws.getCell('A2').value = 'Taxpayer Name';
  ws.getCell('B2').value = 'Sophia Laurent';
  ws.getCell('B2').note = {
    texts: [{ text: 'Verified SSN 987-65-4320 for Sophia Laurent' }],
  };
  ws.getCell('A3').value = 'Taxpayer SSN';
  ws.getCell('B3').value = '987-65-4320';
  ws.getCell('A4').value = 'Mailing ZIP';
  ws.getCell('B4').value = '02138';
  ws.getCell('B4').numFmt = '@';

  ws.getCell('A6').value = 'W-2 Box 1 Wages';
  ws.getCell('A7').value = '1040 Line 2b Interest';
  ws.getCell('A8').value = 'Total US Income';
  ws.getCell('B8').value = { formula: 'SUM(B6:B7)', result: 0 };

  const buf = await wb.xlsx.writeBuffer();
  // Inject risky externalLink, customXml, and phonetic <rPh> into the archive to test full sanitization
  const zip = await JSZip.loadAsync(buf);
  zip.file(
    'xl/externalLinks/externalLink1.xml',
    '<externalLink><externalBook r:id="rId1"/></externalLink>',
  );
  zip.file('customXml/item1.xml', '<secretClientPath>C:\\Users\\jpreparer\\Sophia Laurent\\tax.xlsx</secretClientPath>');

  const ssXml = await zip.file('xl/sharedStrings.xml')?.async('string');
  if (ssXml) {
    // Add phonetic <rPh> leak onto Sophia Laurent entry
    const withPhonetic = ssXml.replace(
      '<t>Sophia Laurent</t>',
      '<r><t>Sophia </t></r><r><t>Laurent</t></r><rPh sb="0" eb="6"><t>SOFIA LAURENT</t></rPh>',
    );
    zip.file('xl/sharedStrings.xml', withPhonetic);
  }

  return zip.generateAsync({ type: 'uint8array' });
}

describe('M5b — XLSX Lead Sheet Sanitizer, XML Patcher, Verification Gate, Bundle, and Re-identification', () => {
  it('sanitizes docProps, comments, phonetic runs, and externalLinks with 0 leaks while keeping Excel formulas intact', async () => {
    const rawXlsx = await createRichTestLeadSheet();
    const anon = await anonymizeLeadSheetXlsx(rawXlsx, { taxYear: 2025 });

    expect(anon.verification.passed).toBe(true);
    expect(anon.verification.leakedParts).toEqual([]);
    expect(anon.verification.structuralErrors).toEqual([]);
    expect(anon.strippedParts).toEqual(
      expect.arrayContaining(['xl/externalLinks/externalLink1.xml', 'customXml/item1.xml']),
    );

    // Load leadsheet_anon.xlsx with ExcelJS to confirm 100% valid OOXML structure and intact formula
    const checkWb = new ExcelJS.Workbook();
    await checkWb.xlsx.load(anon.anonXlsxBytes.buffer as ArrayBuffer);
    expect(checkWb.creator || '').toBe('');
    expect(checkWb.company || '').toBe('');

    const ws = checkWb.getWorksheet('Summary')!;
    expect(String(ws.getCell('B2').value)).toBe('[[TAXPAYER]]');
    expect(String(ws.getCell('B3').value)).toBe('[[SSN_TAXPAYER]]');
    expect(String(ws.getCell('B4').value)).toContain('[[ZIP');
    const b8Val = ws.getCell('B8').value as { formula?: string };
    expect(b8Val.formula).toBe('SUM(B6:B7)');
  });

  it('rejects VBA macro workbooks (.xlsm) by default and strips vbaProject.bin when explicitly allowed', async () => {
    const rawXlsx = await createRichTestLeadSheet();
    const zip = await JSZip.loadAsync(rawXlsx);
    zip.file('xl/vbaProject.bin', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]));
    const xlsmBytes = await zip.generateAsync({ type: 'uint8array' });

    await expect(anonymizeLeadSheetXlsx(xlsmBytes)).rejects.toBeInstanceOf(XlsxMacroError);

    const stripped = await anonymizeLeadSheetXlsx(xlsmBytes, { allowStripMacros: true });
    expect(stripped.verification.passed).toBe(true);
    expect(stripped.strippedParts).toContain('xl/vbaProject.bin');
  });

  it('round-trips LLM-filled lead sheets in Patch Mode (split rich-text runs, leading zeros preserved, unknown tags flagged)', async () => {
    const origXlsx = await createRichTestLeadSheet();
    const anon = await anonymizeLeadSheetXlsx(origXlsx, { taxYear: 2025 });

    // Simulate LLM filling B6=128400, B7=1350, mutating [[TAXPAYER]] across split <r> runs as [Taxpayer], and adding [[DEPENDENT_SSN_9]]
    const simZip = await JSZip.loadAsync(anon.anonXlsxBytes);
    let sheetXml = await simZip.file('xl/worksheets/sheet1.xml')!.async('string');
    sheetXml = upsertWorksheetCellXml(sheetXml, 'B6', '128400');
    sheetXml = upsertWorksheetCellXml(sheetXml, 'B7', '1350');
    sheetXml = upsertWorksheetCellXml(sheetXml, 'B9', '[[DEPENDENT_SSN_9]]', true);
    simZip.file('xl/worksheets/sheet1.xml', sheetXml);

    let ssXml = await simZip.file('xl/sharedStrings.xml')!.async('string');
    ssXml = ssXml.replace(
      '<t>[[TAXPAYER]]</t>',
      '<r><t>[Tax</t></r><r><t>payer]</t></r>',
    );
    simZip.file('xl/sharedStrings.xml', ssXml);

    const llmFilledBytes = await simZip.generateAsync({ type: 'uint8array' });

    const patched = await reidentifyLeadSheetPatchMode(llmFilledBytes, anon.tagMap, origXlsx);
    expect(patched.diff.unknownTags).toEqual(['[[DEPENDENT_SSN_9]]']);
    expect(patched.diff.filledCells.map((c) => `${c.cellRef}=${c.after}`)).toEqual(
      expect.arrayContaining(['B6=128400', 'B7=1350']),
    );

    // Verify with ExcelJS that Sophia Laurent, SSN, leading-zero ZIP "02138", filled numbers, and SUM formula all survived!
    const finalWb = new ExcelJS.Workbook();
    await finalWb.xlsx.load(patched.outputXlsxBytes.buffer as ArrayBuffer);
    const ws = finalWb.getWorksheet('Summary')!;
    expect(ws.getCell('B2').value).toBe('Sophia Laurent');
    expect(ws.getCell('B3').value).toBe('987-65-4320');
    expect(ws.getCell('B4').value).toBe('02138'); // string with leading zero preserved!
    expect(typeof ws.getCell('B4').value).toBe('string');
    expect(ws.getCell('B6').value).toBe(128400);
    expect(ws.getCell('B7').value).toBe(1350);
    expect((ws.getCell('B8').value as { formula?: string }).formula).toBe('SUM(B6:B7)');
  });

  it('protects original formulas in Merge-into-Original Mode (from Markdown table / CSV) and builds ZIP + bundle.md', async () => {
    const origXlsx = await createRichTestLeadSheet();
    const anon = await anonymizeLeadSheetXlsx(origXlsx, { taxYear: 2025 });

    // Also build full LLM bundle with PDF packet + lead sheet
    const packet = await generateSyntheticDemoPacket();
    const w2 = await ingestPdfBytes(packet[0].bytes, { fileName: packet[0].fileName, runOcr: false });
    const dets = runDetectionEnsemble(w2.units);
    const ents = buildEntitiesFromDetections(dets, w2.units);
    const docExport = buildAnonymizedExport([w2], dets, ents, { taxYear: 2025, hasLeadSheet: true });

    const bundle = await buildLlmBundle({ docExport, leadSheet: anon });
    expect(bundle.bundleMd).toContain('[[TAXPAYER]]');
    expect(bundle.bundleMd).not.toContain('Sophia Laurent');
    const bundleZip = await JSZip.loadAsync(bundle.zipBytes);
    expect(Object.keys(bundleZip.files)).toEqual(
      expect.arrayContaining(['PROMPT.md', 'documents.md', 'leadsheet_anon.xlsx', 'bundle.md']),
    );

    // Simulate Gemini returning a Markdown table where row 8 tries to overwrite B8's SUM(B6:B7) formula with hardcoded 129750
    const mdTable = [
      '| Field | Value |',
      '| --- | --- |',
      '| Taxpayer Name | [[TAXPAYER]] |',
      '| Taxpayer SSN | [[SSN_TAXPAYER]] |',
      '| Mailing ZIP | 02138 |',
      '| | |',
      '| W-2 Box 1 Wages | 128400 |',
      '| 1040 Line 2b Interest | 1350 |',
      '| Total US Income | 129750 |',
    ].join('\n');

    const merged = await reidentifyLeadSheetMergeMode(
      { kind: 'markdown', text: mdTable, targetSheet: 'Summary' },
      anon.tagMap,
      origXlsx,
    );

    // Formula overwrite on B8 must be blocked and reported!
    expect(merged.diff.formulaOverwrites).toHaveLength(1);
    expect(merged.diff.formulaOverwrites[0].cellRef).toBe('B8');

    const finalWb = new ExcelJS.Workbook();
    await finalWb.xlsx.load(merged.outputXlsxBytes.buffer as ArrayBuffer);
    const ws = finalWb.getWorksheet('Summary')!;
    expect(ws.getCell('B2').text).toBe('Sophia Laurent');
    expect(ws.getCell('B6').value).toBe(128400);
    expect(ws.getCell('B7').value).toBe(1350);
    expect((ws.getCell('B8').value as { formula?: string }).formula).toBe('SUM(B6:B7)');
  });
});
