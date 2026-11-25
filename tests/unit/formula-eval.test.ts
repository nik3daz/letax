import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  areCellExpressionsEquivalent,
  dateToExcelSerial,
  excelSerialToYmd,
  inspectFormula,
  WorkbookFormulaEvaluator,
} from '../../src/xlsx/formula-eval';
import { type CellSnapshot, parseWorksheetCells, shiftFormulaReferences } from '../../src/xlsx/xml-utils';

function makeCell(
  ref: string,
  opts: { value?: string; formula?: string; cellType?: string } = {},
): CellSnapshot {
  return {
    ref,
    value: opts.value ?? '',
    hasFormula: Boolean(opts.formula),
    formula: opts.formula,
    cellType: opts.cellType ?? 'n',
  };
}

describe('Lightweight MIT Excel Formula Evaluator', () => {
  it('evaluates arithmetic precedence, unary +/-, percent, power, and string concatenation', () => {
    const ev = new WorkbookFormulaEvaluator(new Map());

    expect(ev.evaluateFormula('=+100 + 50 * 2 - 10^2').value).toEqual({ kind: 'number', value: 100 });
    expect(ev.evaluateFormula('=200 * 15%').value).toEqual({ kind: 'number', value: 30 });
    expect(ev.evaluateFormula('=10 / 0').value).toEqual({ kind: 'error', code: '#DIV/0!' });
    expect(ev.evaluateFormula('="Declarant " & 1').value).toEqual({
      kind: 'string',
      value: 'Declarant 1',
    });
    expect(ev.evaluateFormula('="tax" = "TAX"').value).toEqual({ kind: 'boolean', value: true });
    expect(ev.evaluateFormula('="a" <> "b"').value).toEqual({ kind: 'boolean', value: true });
  });

  it('evaluates SUM, ROUND, ROUNDUP, ROUNDDOWN, INT, ABS, MIN, MAX, AVERAGE, COUNT, COUNTA', () => {
    const sheet = new Map<string, CellSnapshot>([
      ['A1', makeCell('A1', { value: '85000' })],
      ['A2', makeCell('A2', { value: '43400.555' })],
      ['A3', makeCell('A3', { value: 'Header', cellType: 's' })],
      ['A4', makeCell('A4', { value: '-120.4' })],
    ]);
    const ev = new WorkbookFormulaEvaluator(new Map([['Income', sheet]]));

    expect(ev.evaluateFormula('=SUM(A1:A4)', 'Income').value).toEqual({
      kind: 'number',
      value: 128280.155,
    });
    expect(ev.evaluateFormula('=ROUND(A2, 2)', 'Income').value).toEqual({
      kind: 'number',
      value: 43400.56,
    });
    expect(ev.evaluateFormula('=ROUNDUP(12.31, 1)', 'Income').value).toEqual({
      kind: 'number',
      value: 12.4,
    });
    expect(ev.evaluateFormula('=ROUNDDOWN(-12.39, 1)', 'Income').value).toEqual({
      kind: 'number',
      value: -12.3,
    });
    expect(ev.evaluateFormula('=INT(A4)', 'Income').value).toEqual({ kind: 'number', value: -121 });
    expect(ev.evaluateFormula('=ABS(A4)', 'Income').value).toEqual({ kind: 'number', value: 120.4 });
    expect(ev.evaluateFormula('=MIN(A1:A4)', 'Income').value).toEqual({
      kind: 'number',
      value: -120.4,
    });
    expect(ev.evaluateFormula('=MAX(A1:A4)', 'Income').value).toEqual({
      kind: 'number',
      value: 85000,
    });
    expect(ev.evaluateFormula('=COUNT(A1:A4)', 'Income').value).toEqual({ kind: 'number', value: 3 });
    expect(ev.evaluateFormula('=COUNTA(A1:A5)', 'Income').value).toEqual({
      kind: 'number',
      value: 4,
    });
  });

  it('short-circuits IF / IFERROR and evaluates SUMIF / COUNTIF across Taxpayer and Spouse rows', () => {
    const sheet = new Map<string, CellSnapshot>([
      ['C33', makeCell('C33', { value: 'T', cellType: 's' })],
      ['C34', makeCell('C34', { value: 'S', cellType: 's' })],
      ['C35', makeCell('C35', { value: 't', cellType: 's' })],
      ['H33', makeCell('H33', { value: '50000' })],
      ['H34', makeCell('H34', { value: '32000' })],
      ['H35', makeCell('H35', { value: '15000' })],
      ['D10', makeCell('D10', { value: '0' })],
    ]);
    const ev = new WorkbookFormulaEvaluator(new Map([['FR Leadsheet', sheet]]));

    // Untaken division-by-zero branch in IF must not trigger #DIV/0!
    expect(ev.evaluateFormula('=IF(D10<>0, 100/D10, 42)', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 42,
    });
    expect(ev.evaluateFormula('=IFERROR(100/D10, 0)', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 0,
    });

    // Real pattern from HadTax workbook: SUMIF(C33:C35,"T",H33:H35)
    expect(ev.evaluateFormula('=SUMIF(C33:C35,"T",H33:H35)', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 65000,
    });
    expect(ev.evaluateFormula('=SUMIF(C33:C35,"S",H33:H35)', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 32000,
    });
    expect(ev.evaluateFormula('=SUMIF(H33:H35,">20000")', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 82000,
    });
    expect(ev.evaluateFormula('=COUNTIF(H33:H35,">=32000")', 'FR Leadsheet').value).toEqual({
      kind: 'number',
      value: 2,
    });
  });

  it('supports cross-sheet quoted refs, Excel 1900 serial DATE/YEAR/MONTH/DAY, and proration day-count idioms', () => {
    const moveSerial = dateToExcelSerial(2025, 7, 1); // July 1, 2025 -> day 182 of 2025
    expect(excelSerialToYmd(moveSerial)).toEqual({ year: 2025, month: 7, day: 1 });

    const inputSheet = new Map<string, CellSnapshot>([
      ['A29', makeCell('A29', { value: 'Departed', cellType: 's' })],
      ['D5', makeCell('D5', { value: '1.085' })],
    ]);
    const mainSheet = new Map<string, CellSnapshot>([
      ['H10', makeCell('H10', { value: 'Departed', cellType: 's' })],
      ['H11', makeCell('H11', { value: String(moveSerial) })],
      ['B12', makeCell('B12', { value: '10000' })],
      [
        'C12',
        makeCell('C12', {
          formula: "B12*'Input Sheet'!$D$5",
        }),
      ],
    ]);

    const ev = new WorkbookFormulaEvaluator(
      new Map([
        ['Input Sheet', inputSheet],
        ['US Leadsheet', mainSheet],
      ]),
    );

    expect(ev.evaluateCell('US Leadsheet', 'C12').value).toEqual({
      kind: 'number',
      value: 10850,
    });

    // DATE(YEAR(H11),1,0) is Dec 31, 2024 in Excel serial arithmetic -> July 1 minus Dec 31 = 182 days
    const days = ev.evaluateFormula(
      "=IF(H10='Input Sheet'!A29,(H11-DATE(YEAR(H11),1,0)),365)",
      'US Leadsheet',
    );
    expect(days.value).toEqual({ kind: 'number', value: 182 });
  });

  it('expands OOXML <f t="shared"> follower cells and shifts relative references accurately', () => {
    expect(
      shiftFormulaReferences("A10+$B$1+'Input Sheet'!D10+\"A10\"", 1, 2),
    ).toBe("B12+$B$1+'Input Sheet'!E12+\"A10\"");

    const xml = `<worksheet>
      <sheetData>
        <row r="1"><c r="A1"><v>100</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>200</v></c></row>
        <row r="2"><c r="A2"><v>250</v></c><c r="B2"><f t="shared" si="0"/><v>500</v></c></row>
      </sheetData>
    </worksheet>`;
    const cells = parseWorksheetCells(xml, []);
    expect(cells.get('B2')?.formula).toBe('A2*2');

    const ev = new WorkbookFormulaEvaluator(new Map([['Sheet1', cells]]));
    expect(ev.evaluateCell('Sheet1', 'B2').value).toEqual({ kind: 'number', value: 500 });
  });

  it('detects circular references (#CYCLE!), falls back to cached <v> on unsupported functions, and reconciles expressions', () => {
    const sheet = new Map<string, CellSnapshot>([
      ['A1', makeCell('A1', { formula: 'B1+1' })],
      ['B1', makeCell('B1', { formula: 'A1+1' })],
      ['C1', makeCell('C1', { formula: 'XLOOKUP("key", D1:D5, E1:E5)', value: '999' })],
    ]);
    const ev = new WorkbookFormulaEvaluator(new Map([['Sheet1', sheet]]));

    expect(ev.evaluateCell('Sheet1', 'A1').value.kind).toBe('error');
    if (ev.evaluateCell('Sheet1', 'A1').value.kind === 'error') {
      expect((ev.evaluateCell('Sheet1', 'A1').value as { code: string }).code).toBe('#CYCLE!');
    }

    const fallbackRes = ev.evaluateCell('Sheet1', 'C1');
    expect(fallbackRes.usedCachedFallback).toBe(true);
    expect(fallbackRes.unsupportedFunctions).toEqual(['XLOOKUP']);
    expect(fallbackRes.value).toEqual({ kind: 'number', value: 999 });

    const eq = areCellExpressionsEquivalent('=85000+43400', '$128,400.00');
    expect(eq.equivalent).toBe(true);

    const inspected = inspectFormula("=ROUND((85000+43400)*'2025 Cheatsheet'!$D$5, 2)");
    expect(inspected.numericLiterals).toEqual([85000, 43400, 2]);
    expect(inspected.references).toEqual([
      { sheet: '2025 Cheatsheet', startRef: 'D5', raw: "'2025 Cheatsheet'!$D$5" },
    ]);
    expect(inspected.functions).toEqual(['ROUND']);
    expect(inspected.unsupportedFunctions).toEqual([]);
  });

  it('covers 100% of formulas in local examples/2025/leadsheet_empty.xlsx when present', async () => {
    const samplePath = path.resolve(process.cwd(), 'examples/2025/leadsheet_empty.xlsx');
    if (!fs.existsSync(samplePath)) return;

    const bytes = new Uint8Array(fs.readFileSync(samplePath));
    const zip = await JSZip.loadAsync(bytes);
    const ev = await WorkbookFormulaEvaluator.fromXlsxBytes(bytes);
    expect(ev.getSheetNames().length).toBeGreaterThanOrEqual(18);

    // Inspect every formula across all sheets to verify zero unsupported functions
    const unsupported = new Set<string>();
    for (const part of Object.keys(zip.files)) {
      if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(part)) continue;
      const xml = await zip.file(part)!.async('string');
      const cells = parseWorksheetCells(xml, []);
      for (const cell of cells.values()) {
        if (cell.formula) {
          for (const u of inspectFormula(cell.formula).unsupportedFunctions) {
            unsupported.add(u);
          }
        }
      }
    }
    expect([...unsupported]).toEqual([]);
  });
});
