import JSZip from 'jszip';
import {
  discoverWorkbookSheets,
  parseSharedStringsXml,
  parseWorksheetCells,
  splitCellRef,
} from './xml-utils';

export type TemplateCellRole = 'input' | 'pii' | 'formula';

export interface TemplateCellRule {
  sheet: string;
  cellRef: string;
  role: TemplateCellRole;
  rowLabel: string;
  colLabel: string;
  description: string;
}

export interface LeadSheetTemplate {
  schemaVersion: 1;
  taxYear: number;
  cells: TemplateCellRule[];
}

export interface RebindTemplateResult {
  template: LeadSheetTemplate;
  reboundCount: number;
  unmatchedRules: TemplateCellRule[];
}

const PII_LABEL_RE =
  /\b(?:name|nom|pr[eé]nom|ssn|itin|ein|nir|siret|siren|spi|num[eé]ro\s+fiscal|dob|birth|naissance|address|adresse|iban|routing|account|email|phone|t[eé]l)\b/i;

/**
 * Derive a label-anchored `LeadSheetTemplate` by diffing a blank lead sheet against a filled one (`DESIGN.md` §6B.4).
 */
export async function deriveTemplateFromBlankAndFilled(
  blankXlsxBytes: Uint8Array,
  filledXlsxBytes: Uint8Array,
  taxYear = 2025,
): Promise<LeadSheetTemplate> {
  const [bZip, fZip] = await Promise.all([
    JSZip.loadAsync(blankXlsxBytes),
    JSZip.loadAsync(filledXlsxBytes),
  ]);

  const bSs = parseSharedStringsXml((await bZip.file('xl/sharedStrings.xml')?.async('string')) ?? '');
  const fSs = parseSharedStringsXml((await fZip.file('xl/sharedStrings.xml')?.async('string')) ?? '');

  const bSheets = await discoverWorkbookSheets(bZip);
  const fSheets = await discoverWorkbookSheets(fZip);
  const fByName = new Map(fSheets.map((s) => [s.name, s]));

  const rules: TemplateCellRule[] = [];

  for (const bs of bSheets) {
    const bXml = (await bZip.file(bs.path)?.async('string')) ?? '';
    const bCells = parseWorksheetCells(bXml, bSs);

    const fs = fByName.get(bs.name);
    const fXml = fs ? ((await fZip.file(fs.path)?.async('string')) ?? '') : '';
    const fCells = fXml ? parseWorksheetCells(fXml, fSs) : new Map();

    const allRefs = new Set<string>([...bCells.keys(), ...fCells.keys()]);
    for (const ref of allRefs) {
      const bc = bCells.get(ref);
      const fc = fCells.get(ref);
      const { col, row } = splitCellRef(ref);
      const rowLabel =
        bCells.get(`A${row}`)?.value.trim() || bCells.get(`B${row}`)?.value.trim() || '';
      const colLabel =
        bCells.get(`${col}1`)?.value.trim() || bCells.get(`${col}2`)?.value.trim() || '';
      const desc = [rowLabel, colLabel].filter(Boolean).join(' — ') || `${bs.name}!${ref}`;

      if (bc?.hasFormula) {
        rules.push({
          sheet: bs.name,
          cellRef: ref,
          role: 'formula',
          rowLabel,
          colLabel,
          description: desc,
        });
        continue;
      }

      const beforeVal = bc?.value.trim() ?? '';
      const afterVal = fc?.value.trim() ?? '';
      const addedFormula = !bc?.hasFormula && Boolean(fc?.hasFormula);

      if (addedFormula || (afterVal !== '' && afterVal !== beforeVal)) {
        const isPii = PII_LABEL_RE.test(desc);
        rules.push({
          sheet: bs.name,
          cellRef: ref,
          role: isPii ? 'pii' : 'input',
          rowLabel,
          colLabel,
          description: desc,
        });
      }
    }
  }

  return {
    schemaVersion: 1,
    taxYear,
    cells: rules,
  };
}

/**
 * Re-bind a prior year's `LeadSheetTemplate` onto a new year's blank workbook using `{ sheet, rowLabel, colLabel }`
 * anchors so shifted row numbers update automatically (`DESIGN.md` §6B.4).
 */
export async function rebindTemplateToWorkbook(
  priorTemplate: LeadSheetTemplate,
  newBlankXlsxBytes: Uint8Array,
  newTaxYear: number,
): Promise<RebindTemplateResult> {
  const zip = await JSZip.loadAsync(newBlankXlsxBytes);
  const ss = parseSharedStringsXml((await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '');
  const sheets = await discoverWorkbookSheets(zip);
  const cellsBySheet = new Map<string, Map<string, ReturnType<typeof parseWorksheetCells> extends Map<string, infer V> ? V : never>>();

  for (const s of sheets) {
    const xml = (await zip.file(s.path)?.async('string')) ?? '';
    cellsBySheet.set(s.name, parseWorksheetCells(xml, ss));
  }

  const nextCells: TemplateCellRule[] = [];
  const unmatchedRules: TemplateCellRule[] = [];
  let reboundCount = 0;

  for (const rule of priorTemplate.cells) {
    // Allow year-stamped sheet names like "2024 Cheatsheet" -> "2025 Cheatsheet"
    const targetSheetName = cellsBySheet.has(rule.sheet)
      ? rule.sheet
      : rule.sheet.replace(String(priorTemplate.taxYear), String(newTaxYear));
    const sheetCells = cellsBySheet.get(targetSheetName);
    if (!sheetCells) {
      unmatchedRules.push(rule);
      continue;
    }

    const origPos = splitCellRef(rule.cellRef);
    const sameRowLabel =
      sheetCells.get(`A${origPos.row}`)?.value.trim() ||
      sheetCells.get(`B${origPos.row}`)?.value.trim() ||
      '';

    if (!rule.rowLabel || sameRowLabel.toLowerCase() === rule.rowLabel.toLowerCase()) {
      nextCells.push({ ...rule, sheet: targetSheetName });
      reboundCount++;
      continue;
    }

    // Search for the shifted row matching `rule.rowLabel`
    let matchedRow: number | null = null;
    for (const [ref, c] of sheetCells.entries()) {
      const { col, row } = splitCellRef(ref);
      if ((col === 'A' || col === 'B') && c.value.trim().toLowerCase() === rule.rowLabel.toLowerCase()) {
        matchedRow = row;
        break;
      }
    }

    if (matchedRow !== null) {
      let targetCol = origPos.col;
      if (rule.colLabel) {
        for (const [ref, c] of sheetCells.entries()) {
          const { col, row } = splitCellRef(ref);
          if ((row === 1 || row === 2) && c.value.trim().toLowerCase() === rule.colLabel.toLowerCase()) {
            targetCol = col;
            break;
          }
        }
      }
      nextCells.push({
        ...rule,
        sheet: targetSheetName,
        cellRef: `${targetCol}${matchedRow}`,
      });
      reboundCount++;
    } else {
      unmatchedRules.push(rule);
    }
  }

  return {
    template: {
      schemaVersion: 1,
      taxYear: newTaxYear,
      cells: nextCells,
    },
    reboundCount,
    unmatchedRules,
  };
}
