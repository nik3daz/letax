import JSZip from 'jszip';
import Papa from 'papaparse';
import { reidentifyText } from '../anonymize/reidentify';
import { escapeRegExp } from '../core/util';
import {
  buildXmlTElement,
  colIndexToLetters,
  colLettersToIndex,
  decodeXmlEntities,
  discoverWorkbookSheets,
  encodeXmlText,
  extractRichTextPlain,
  parseSharedStringsXml,
  parseWorksheetCells,
  patchSharedStringsXml,
  splitCellRef,
} from './xml-utils';

export interface CellDiffEntry {
  sheet: string;
  cellRef: string;
  before: string;
  after: string;
  formula?: string;
}

export interface BlockedFormulaEntry {
  sheet: string;
  cellRef: string;
  formula: string;
  reason: string;
}

export interface LeadSheetDiffReport {
  filledCells: CellDiffEntry[];
  modifiedCells: CellDiffEntry[];
  formulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }>;
  blockedUnsafeFormulas: BlockedFormulaEntry[];
  addedSheets: string[];
  restoredCount: number;
  restoredDocRefs: number;
  unknownTags: string[];
  unresolvedTags: string[];
}

export interface ReidentifyLeadSheetResult {
  outputXlsxBytes: Uint8Array;
  fileName: 'leadsheet_final.xlsx';
  diff: LeadSheetDiffReport;
}

export interface ReidentifyOptions {
  docCitationMap?: ReadonlyMap<string, string> | Record<string, string>;
  /** Optional explicit cell decisions (`Sheet!CellRef` -> `{ value?, formula? }`) from Two-Model Compare UI. */
  cellOverrides?: ReadonlyMap<string, { value?: string; formula?: string }>;
}

const UNSAFE_EXCEL_FUNCTIONS = new Set([
  'WEBSERVICE',
  'FILTERXML',
  'HYPERLINK',
  'RTD',
  'CALL',
  'REGISTER.ID',
  'EXEC',
  'SQL.REQUEST',
]);

/**
 * Reject external workbook references (`[Other.xlsx]`), network URLs, DDE pipes, and unsafe Excel functions.
 */
export function validateSafeExcelFormula(rawFormula: string): { safe: boolean; reason?: string } {
  const f = rawFormula.trim().replace(/^=/, '');
  if (!f) return { safe: false, reason: 'Empty formula' };

  // Strip string literals when checking structural workbook brackets [Book.xlsx]
  const withoutStrings = f.replace(/"(?:[^"]|"")*"/g, '""');
  if (/\[[^\]]+\]/.test(withoutStrings)) {
    return { safe: false, reason: 'External workbook reference ([...]) is not allowed' };
  }
  if (/^(?:CMD|MSEXCEL|POWERSHELL)\s*\|/i.test(f)) {
    return { safe: false, reason: 'DDE command pipe is not allowed' };
  }
  if (/(?:https?:\/\/|file:\/\/|ftp:\/\/|\\\\[A-Za-z0-9_.-]+\\)/i.test(f)) {
    return { safe: false, reason: 'External URL or UNC network path inside formula is not allowed' };
  }

  const fnRe = /\b([A-Z_][A-Z0-9_.]*)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(withoutStrings)) !== null) {
    const fnName = m[1].toUpperCase().replace(/^_XLFN\./, '');
    if (UNSAFE_EXCEL_FUNCTIONS.has(fnName)) {
      return { safe: false, reason: `Unsafe Excel function ${fnName}() is blocked` };
    }
  }

  return { safe: true };
}

/**
 * Restore `[DOC-1]`, `[DOC-2, p.3]`, `[Doc 1]`, or `DOC-1` citations back to original local filenames.
 */
export function restoreDocCitations(
  text: string,
  docCitationMap?: ReadonlyMap<string, string> | Record<string, string>,
): { text: string; restoredDocRefs: number } {
  if (!text || !docCitationMap) return { text, restoredDocRefs: 0 };
  const entries: Array<[string, string]> =
    docCitationMap instanceof Map ? [...docCitationMap.entries()] : Object.entries(docCitationMap);
  if (entries.length === 0) return { text, restoredDocRefs: 0 };

  const numToFile = new Map<string, string>();
  for (const [citeKey, fileName] of entries) {
    const m = /DOC-(\d+[a-z]?)/i.exec(citeKey);
    if (m && fileName) {
      numToFile.set(m[1].toLowerCase(), fileName);
    }
  }
  if (numToFile.size === 0) return { text, restoredDocRefs: 0 };

  let restoredDocRefs = 0;
  // Handle `[DOC-1, Box 1]` / `[DOC-1 p. 2]` as well as standalone `[DOC-1]` or `DOC-1`
  const out = text.replace(
    /\[?\bDOC[-\s]?(\d+[a-z]?)(?:\s*[,;:]\s*([^\]]+))?\]?/gi,
    (full, idPart: string, detailPart?: string) => {
      const fileName = numToFile.get(idPart.toLowerCase());
      if (!fileName) return full;
      restoredDocRefs++;
      return detailPart ? `${fileName} (${detailPart.trim()})` : fileName;
    },
  );

  return { text: out, restoredDocRefs };
}

/**
 * Ensure `<calcPr fullCalcOnLoad="1"/>` is present in `xl/workbook.xml` so desktop Excel
 * recalculates all newly merged LLM formulas on open.
 */
export function ensureFullCalcOnLoadXml(wbXml: string): string {
  if (/<calcPr\b[^>]*>/.test(wbXml)) {
    return wbXml.replace(/<calcPr\b([^>]*?)(\/?)>/, (_, attrs: string, selfClose: string) => {
      const cleaned = attrs.replace(/\s*\bfullCalcOnLoad=["'][^"']*["']/g, '');
      return `<calcPr${cleaned} fullCalcOnLoad="1"${selfClose}>`;
    });
  }
  if (/<\/workbook>/.test(wbXml)) {
    return wbXml.replace(/<\/workbook>/, '<calcPr fullCalcOnLoad="1"/></workbook>');
  }
  return wbXml;
}

function isStrictPlainNumber(s: string): boolean {
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s.trim());
}

function replaceOrInsertCellInWorksheetXml(
  sheetXml: string,
  cellRef: string,
  buildCellTag: (existingAttrs: string) => string,
): string {
  const ref = cellRef.toUpperCase();
  const { col, row } = splitCellRef(ref);

  const existingCellRe = new RegExp(
    `<c\\b([^>]*\\br=["']${escapeRegExp(ref)}["'][^>]*)(?:\\/>|>([\\s\\S]*?)<\\/c>)`,
  );
  if (existingCellRe.test(sheetXml)) {
    return sheetXml.replace(existingCellRe, (_, attrs: string) => buildCellTag(attrs));
  }

  const newCellXml = buildCellTag('');
  const rowRe = new RegExp(`(<row\\b[^>]*\\br=["']${row}["'][^>]*>)([\\s\\S]*?)(<\\/row>)`);
  const rowMatch = rowRe.exec(sheetXml);
  if (rowMatch) {
    const targetColIdx = colLettersToIndex(col);
    const rowInner = rowMatch[2];
    const cellFindRe = /<c\b[^>]*\br=["']([A-Z]+)\d+["'][^>]*(?:\/>|>[\s\S]*?<\/c>)/gi;
    let insertOffset = -1;
    let cm: RegExpExecArray | null;
    while ((cm = cellFindRe.exec(rowInner)) !== null) {
      if (colLettersToIndex(cm[1]) > targetColIdx) {
        insertOffset = cm.index;
        break;
      }
    }
    const updatedInner =
      insertOffset >= 0
        ? rowInner.slice(0, insertOffset) + newCellXml + rowInner.slice(insertOffset)
        : rowInner + newCellXml;
    return sheetXml.replace(rowRe, `${rowMatch[1]}${updatedInner}${rowMatch[3]}`);
  }

  if (/<sheetData\s*\/>/.test(sheetXml)) {
    return sheetXml.replace(/<sheetData\s*\/>/, `<sheetData><row r="${row}">${newCellXml}</row></sheetData>`);
  }
  return sheetXml.replace(/<\/sheetData>/, `<row r="${row}">${newCellXml}</row></sheetData>`);
}

/**
 * Insert or update a single value cell `<c r="...">` inside a worksheet XML string,
 * preserving any existing `s="..."` style index and enforcing `t="inlineStr"` for text & leading-zero IDs.
 */
export function upsertWorksheetCellXml(
  sheetXml: string,
  cellRef: string,
  newValue: string,
  forceText = false,
): string {
  const ref = cellRef.toUpperCase();
  const storeAsNumber = !forceText && isStrictPlainNumber(newValue);

  return replaceOrInsertCellInWorksheetXml(sheetXml, ref, (existingAttrs) => {
    const styleAttr = /\bs=["']([^"']+)["']/.exec(existingAttrs);
    const sPart = styleAttr ? ` s="${styleAttr[1]}"` : '';
    if (storeAsNumber) {
      return `<c r="${ref}"${sPart}><v>${newValue.trim()}</v></c>`;
    }
    return `<c r="${ref}"${sPart} t="inlineStr"><is>${buildXmlTElement(newValue)}</is></c>`;
  });
}

/**
 * Insert or update a formula cell `<c r="..."><f>...</f></c>` inside a worksheet XML string,
 * preserving existing `s="..."` styling.
 */
export function upsertWorksheetFormulaCellXml(
  sheetXml: string,
  cellRef: string,
  rawFormula: string,
  cachedValue?: string,
): string {
  const ref = cellRef.toUpperCase();
  const cleanFormula = rawFormula.trim().replace(/^=/, '');

  return replaceOrInsertCellInWorksheetXml(sheetXml, ref, (existingAttrs) => {
    const styleAttr = /\bs=["']([^"']+)["']/.exec(existingAttrs);
    const sPart = styleAttr ? ` s="${styleAttr[1]}"` : '';
    if (cachedValue !== undefined && cachedValue !== '') {
      if (isStrictPlainNumber(cachedValue)) {
        return `<c r="${ref}"${sPart}><f>${encodeXmlText(cleanFormula)}</f><v>${cachedValue.trim()}</v></c>`;
      }
      return `<c r="${ref}"${sPart} t="str"><f>${encodeXmlText(cleanFormula)}</f><v>${encodeXmlText(cachedValue)}</v></c>`;
    }
    return `<c r="${ref}"${sPart}><f>${encodeXmlText(cleanFormula)}</f></c>`;
  });
}

async function computeWorkbookDiff(
  originalBytes: Uint8Array | undefined,
  finalBytes: Uint8Array,
  restoredCount: number,
  restoredDocRefs: number,
  unknownTags: string[],
  preDetectedFormulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }> = [],
  blockedUnsafeFormulas: BlockedFormulaEntry[] = [],
): Promise<LeadSheetDiffReport> {
  const finalZip = await JSZip.loadAsync(finalBytes);
  const finalSsXml = (await finalZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const finalSs = finalSsXml ? parseSharedStringsXml(finalSsXml) : [];
  const finalSheets = await discoverWorkbookSheets(finalZip);

  const unresolvedSet = new Set<string>();
  for (const s of finalSheets) {
    const sXml = (await finalZip.file(s.path)?.async('string')) ?? '';
    for (const cell of parseWorksheetCells(sXml, finalSs).values()) {
      const m = cell.value.match(/\[\[[^\]]+\]\]/g);
      if (m) {
        for (const tag of m) {
          if (tag !== '[[AUTHOR]]' && tag !== '[[ZIP_REDACTED]]') unresolvedSet.add(tag);
        }
      }
    }
  }

  if (!originalBytes) {
    return {
      filledCells: [],
      modifiedCells: [],
      formulaOverwrites: preDetectedFormulaOverwrites,
      blockedUnsafeFormulas,
      addedSheets: [],
      restoredCount,
      restoredDocRefs,
      unknownTags,
      unresolvedTags: [...unresolvedSet],
    };
  }

  const origZip = await JSZip.loadAsync(originalBytes);
  const origSsXml = (await origZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const origSs = origSsXml ? parseSharedStringsXml(origSsXml) : [];
  const origSheets = await discoverWorkbookSheets(origZip);
  const origSheetByName = new Map(origSheets.map((s) => [s.name, s]));

  const filledCells: CellDiffEntry[] = [];
  const modifiedCells: CellDiffEntry[] = [];
  const formulaOverwrites = [...preDetectedFormulaOverwrites];
  const addedSheets: string[] = [];

  for (const fs of finalSheets) {
    const os = origSheetByName.get(fs.name);
    if (!os) {
      addedSheets.push(fs.name);
      continue;
    }
    const origXml = (await origZip.file(os.path)?.async('string')) ?? '';
    const finalXml = (await finalZip.file(fs.path)?.async('string')) ?? '';
    const origCells = parseWorksheetCells(origXml, origSs);
    const finalCells = parseWorksheetCells(finalXml, finalSs);

    const allRefs = new Set([...origCells.keys(), ...finalCells.keys()]);
    for (const ref of allRefs) {
      const oc = origCells.get(ref);
      const fc = finalCells.get(ref);
      const before = oc?.value ?? '';
      const afterDisplay =
        fc?.hasFormula && fc.formula
          ? fc.value !== ''
            ? `${fc.value} (=${fc.formula})`
            : `=${fc.formula}`
          : (fc?.value ?? '');

      if (oc?.hasFormula && (!fc || !fc.hasFormula)) {
        const alreadyLogged = formulaOverwrites.some((f) => f.sheet === fs.name && f.cellRef === ref);
        if (!alreadyLogged) {
          formulaOverwrites.push({
            sheet: fs.name,
            cellRef: ref,
            formula: oc.formula ?? '',
            attemptedValue: fc?.value ?? '',
          });
        }
      }

      const origHadFormula = Boolean(oc?.hasFormula);
      const finalHasNewFormula = !origHadFormula && Boolean(fc?.hasFormula && fc.formula);
      if (!finalHasNewFormula && before === (fc?.value ?? '')) continue;

      if (!before && !origHadFormula && afterDisplay) {
        filledCells.push({
          sheet: fs.name,
          cellRef: ref,
          before: '',
          after: afterDisplay,
          formula: fc?.formula,
        });
      } else if (before !== (fc?.value ?? '') || finalHasNewFormula) {
        modifiedCells.push({
          sheet: fs.name,
          cellRef: ref,
          before,
          after: afterDisplay,
          formula: fc?.formula,
        });
      }
    }
  }

  return {
    filledCells,
    modifiedCells,
    formulaOverwrites,
    blockedUnsafeFormulas,
    addedSheets,
    restoredCount,
    restoredDocRefs,
    unknownTags,
    unresolvedTags: [...unresolvedSet],
  };
}

/**
 * Mode 1: Surgical Patch Mode (DESIGN.md §6B.3)
 * Unzips LLM-returned `.xlsx`, normalizes rich-text runs, restores all `[[TAGS]]` and `[DOC-n]` citations,
 * validates new formulas, enforces `fullCalcOnLoad="1"`, and computes a cell-level diff vs `originalXlsxBytes`.
 */
export async function reidentifyLeadSheetPatchMode(
  filledXlsxBytes: Uint8Array,
  tagMap: ReadonlyMap<string, string> | Record<string, string>,
  originalXlsxBytes?: Uint8Array,
  options: ReidentifyOptions = {},
): Promise<ReidentifyLeadSheetResult> {
  const zip = await JSZip.loadAsync(filledXlsxBytes);
  let totalRestored = 0;
  let totalDocRefs = 0;
  const unknownSet = new Set<string>();
  const blockedUnsafeFormulas: BlockedFormulaEntry[] = [];

  const applyRestore = (txt: string): { text: string; changed: boolean } => {
    if (!txt) return { text: txt, changed: false };
    const r = reidentifyText(txt, tagMap);
    totalRestored += r.restoredCount;
    for (const u of r.unknownTags) unknownSet.add(u);
    const d = restoreDocCitations(r.restoredText, options.docCitationMap);
    totalDocRefs += d.restoredDocRefs;
    return {
      text: d.text,
      changed: r.restoredCount > 0 || d.restoredDocRefs > 0,
    };
  };

  // 1. Patch xl/sharedStrings.xml
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    zip.file('xl/sharedStrings.xml', patchSharedStringsXml(ssXml, (txt) => applyRestore(txt).text));
  }

  // 2. Patch worksheets
  const sheets = await discoverWorkbookSheets(zip);
  for (const sheet of sheets) {
    const sFile = zip.file(sheet.path);
    if (!sFile) continue;
    let sXml = await sFile.async('string');

    sXml = sXml.replace(/<is\b[^>]*>([\s\S]*?)<\/is>/g, (full, inner: string) => {
      const plain = extractRichTextPlain(inner);
      const res = applyRestore(plain);
      return res.changed ? `<is>${buildXmlTElement(res.text)}</is>` : full;
    });

    sXml = sXml.replace(/<c\b([^>]*)>([\s\S]*?)<\/c>/g, (full, attrs: string, inner: string) => {
      const ref = /\br=["']([A-Z]+\d+)["']/i.exec(attrs)?.[1]?.toUpperCase() ?? 'A1';
      const t = /\bt=["']([^"']+)["']/.exec(attrs)?.[1];
      const fMatch = /<f(?:\s+[^>]*)?>([\s\S]*?)<\/f>/.exec(inner);
      if (fMatch) {
        const fExpr = decodeXmlEntities(fMatch[1]);
        if (fExpr) {
          const check = validateSafeExcelFormula(fExpr);
          if (!check.safe) {
            blockedUnsafeFormulas.push({
              sheet: sheet.name,
              cellRef: ref,
              formula: fExpr,
              reason: check.reason ?? 'Blocked formula',
            });
            const styleAttr = /\bs=["']([^"']+)["']/.exec(attrs);
            const sPart = styleAttr ? ` s="${styleAttr[1]}"` : '';
            return `<c r="${ref}"${sPart} t="inlineStr"><is>${buildXmlTElement('[BLOCKED_FORMULA]')}</is></c>`;
          }
        }
        if (t === 'str') {
          return full.replace(/<v>([\s\S]*?)<\/v>/, (vFull, vBody: string) => {
            const res = applyRestore(decodeXmlEntities(vBody));
            return res.changed ? `<v>${encodeXmlText(res.text)}</v>` : vFull;
          });
        }
        return full;
      }

      if (t === 's' || t === 'inlineStr') return full;
      const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (!vMatch) return full;
      const decoded = decodeXmlEntities(vMatch[1]);
      const res = applyRestore(decoded);
      if (!res.changed) return full;
      const cleanedAttrs = attrs.replace(/\s*\bt=["'][^"']*["']/, '');
      return `<c${cleanedAttrs} t="inlineStr"><is>${buildXmlTElement(res.text)}</is></c>`;
    });

    sXml = sXml.replace(
      /<(oddHeader|oddFooter|evenHeader|evenFooter|firstHeader|firstFooter)>([\s\S]*?)<\/\1>/g,
      (full, tag: string, body: string) => {
        const res = applyRestore(decodeXmlEntities(body));
        return res.changed ? `<${tag}>${encodeXmlText(res.text)}</${tag}>` : full;
      },
    );

    zip.file(sheet.path, sXml);
  }

  // 3. Patch comments and definedNames + enforce fullCalcOnLoad="1"
  for (const partName of Object.keys(zip.files)) {
    if (/^xl\/(?:comments\d*|threadedComments\/threadedComment\d*)\.xml$/i.test(partName)) {
      let cXml = await zip.file(partName)!.async('string');
      cXml = cXml.replace(/<text\b[^>]*>([\s\S]*?)<\/text>/g, (full, inner: string) => {
        const res = applyRestore(extractRichTextPlain(inner));
        return res.changed ? `<text>${buildXmlTElement(res.text)}</text>` : full;
      });
      zip.file(partName, cXml);
    }
  }
  const wbXml = await zip.file('xl/workbook.xml')?.async('string');
  if (wbXml) {
    let nextWb = wbXml.replace(
      /(<definedName\b[^>]*>)([\s\S]*?)(<\/definedName>)/g,
      (full, open: string, body: string, close: string) => {
        const res = applyRestore(decodeXmlEntities(body));
        return res.changed ? `${open}${encodeXmlText(res.text)}${close}` : full;
      },
    );
    nextWb = ensureFullCalcOnLoadXml(nextWb);
    zip.file('xl/workbook.xml', nextWb);
  }

  const outputXlsxBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const diff = await computeWorkbookDiff(
    originalXlsxBytes,
    outputXlsxBytes,
    totalRestored,
    totalDocRefs,
    [...unknownSet],
    [],
    blockedUnsafeFormulas,
  );

  return {
    outputXlsxBytes,
    fileName: 'leadsheet_final.xlsx',
    diff,
  };
}

export function parseMarkdownTableToGrid(md: string): string[][] {
  const lines = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && l.endsWith('|'));
  const rows: string[][] = [];
  for (const line of lines) {
    const cells = line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((c) => c.replace(/\\\|/g, '|').trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    rows.push(cells);
  }
  return rows;
}

interface IncomingCellPayload {
  value: string;
  formula?: string;
}

export type ReturnedSheetSource =
  | { kind: 'xlsx'; bytes: Uint8Array }
  | { kind: 'csv' | 'markdown'; text: string; targetSheet?: string };

export async function extractReturnedCellsBySheet(
  returnedSource: ReturnedSheetSource,
  defaultSheetName = 'Sheet1',
): Promise<Map<string, Map<string, IncomingCellPayload>>> {
  const incomingBySheet = new Map<string, Map<string, IncomingCellPayload>>();

  if (returnedSource.kind === 'xlsx') {
    const retZip = await JSZip.loadAsync(returnedSource.bytes);
    const retSsXml = (await retZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const retSs = retSsXml ? parseSharedStringsXml(retSsXml) : [];
    const retSheets = await discoverWorkbookSheets(retZip);
    for (const rs of retSheets) {
      const xml = (await retZip.file(rs.path)?.async('string')) ?? '';
      const cells = parseWorksheetCells(xml, retSs);
      const cellMap = new Map<string, IncomingCellPayload>();
      for (const [ref, c] of cells.entries()) {
        if (c.hasFormula && c.formula) {
          cellMap.set(ref, { value: c.value, formula: c.formula });
        } else if (c.value.trim().startsWith('=') && c.value.trim().length > 1) {
          cellMap.set(ref, { value: '', formula: c.value.trim().slice(1) });
        } else {
          cellMap.set(ref, { value: c.value });
        }
      }
      incomingBySheet.set(rs.name, cellMap);
    }
  } else {
    const grid =
      returnedSource.kind === 'markdown'
        ? parseMarkdownTableToGrid(returnedSource.text)
        : (Papa.parse<string[]>(returnedSource.text.trim(), { skipEmptyLines: true }).data ?? []);
    const targetSheet = returnedSource.targetSheet ?? defaultSheetName;
    const cellMap = new Map<string, IncomingCellPayload>();
    grid.forEach((row, rIdx) => {
      row.forEach((val, cIdx) => {
        if (val !== undefined && val !== '') {
          const ref = `${colIndexToLetters(cIdx)}${rIdx + 1}`;
          const sVal = String(val).trim();
          if (sVal.startsWith('=') && sVal.length > 1) {
            cellMap.set(ref, { value: '', formula: sVal.slice(1) });
          } else {
            cellMap.set(ref, { value: String(val) });
          }
        }
      });
    });
    incomingBySheet.set(targetSheet, cellMap);
  }

  return incomingBySheet;
}

/**
 * Mode 2: Formula-Capable Merge-into-Original Mode (DESIGN.md §6B.3)
 * Reads filled values AND new safe `<f>` / `=...` formulas from an LLM-returned `.xlsx`, `.csv`, or Markdown table,
 * restores all `[[TAGS]]` and `[DOC-n]` filenames, keeps existing template formulas locked, sets `fullCalcOnLoad="1"`,
 * and writes cleanly into a copy of `originalXlsxBytes` so 100% of original formulas & styles survive.
 */
export async function reidentifyLeadSheetMergeMode(
  returnedSource: ReturnedSheetSource,
  tagMap: ReadonlyMap<string, string> | Record<string, string>,
  originalXlsxBytes: Uint8Array,
  options: ReidentifyOptions = {},
): Promise<ReidentifyLeadSheetResult> {
  const origZip = await JSZip.loadAsync(originalXlsxBytes);
  const origSsXml = (await origZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const origSs = origSsXml ? parseSharedStringsXml(origSsXml) : [];
  const origSheets = await discoverWorkbookSheets(origZip);
  const origSheetByName = new Map(origSheets.map((s) => [s.name, s]));

  const incomingBySheet = await extractReturnedCellsBySheet(
    returnedSource,
    origSheets[0]?.name ?? 'Sheet1',
  );

  // Apply explicit Two-Model Compare overrides if provided
  if (options.cellOverrides) {
    for (const [qualifiedKey, override] of options.cellOverrides.entries()) {
      const bang = qualifiedKey.lastIndexOf('!');
      if (bang <= 0) continue;
      const sheetName = qualifiedKey.slice(0, bang);
      const cellRef = qualifiedKey.slice(bang + 1).toUpperCase();
      const map = incomingBySheet.get(sheetName) ?? new Map<string, IncomingCellPayload>();
      if (override.formula) {
        map.set(cellRef, {
          value: override.value ?? '',
          formula: override.formula.replace(/^=/, ''),
        });
      } else {
        const raw = override.value ?? '';
        if (raw.trim().startsWith('=') && raw.trim().length > 1) {
          map.set(cellRef, { value: '', formula: raw.trim().slice(1) });
        } else {
          map.set(cellRef, { value: raw });
        }
      }
      incomingBySheet.set(sheetName, map);
    }
  }

  let totalRestored = 0;
  let totalDocRefs = 0;
  const unknownSet = new Set<string>();
  const formulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }> = [];
  const blockedUnsafeFormulas: BlockedFormulaEntry[] = [];

  const restoreString = (s: string): { text: string; restoredTags: number } => {
    const r = reidentifyText(s, tagMap);
    totalRestored += r.restoredCount;
    for (const u of r.unknownTags) unknownSet.add(u);
    const d = restoreDocCitations(r.restoredText, options.docCitationMap);
    totalDocRefs += d.restoredDocRefs;
    return { text: d.text, restoredTags: r.restoredCount };
  };

  for (const [sheetName, incomingCells] of incomingBySheet.entries()) {
    const os = origSheetByName.get(sheetName);
    if (!os) continue;
    let sheetXml = (await origZip.file(os.path)?.async('string')) ?? '';
    const origCells = parseWorksheetCells(sheetXml, origSs);

    for (const [ref, incoming] of incomingCells.entries()) {
      const origCell = origCells.get(ref);
      const origVal = origCell?.value ?? '';

      // Protect existing template formula cells from being overwritten in Merge Mode!
      if (origCell?.hasFormula) {
        const sameFormula =
          incoming.formula !== undefined &&
          (origCell.formula ?? '').trim().toUpperCase() === incoming.formula.trim().toUpperCase();
        if (!sameFormula && (incoming.formula || (incoming.value !== '' && incoming.value !== origVal))) {
          formulaOverwrites.push({
            sheet: sheetName,
            cellRef: ref,
            formula: origCell.formula ?? '',
            attemptedValue: incoming.formula ? `=${incoming.formula}` : incoming.value,
          });
        }
        continue;
      }

      // Case A: LLM authored a brand-new formula in an input/empty cell!
      if (incoming.formula !== undefined) {
        const restoredFormula = restoreString(incoming.formula).text;
        const safety = validateSafeExcelFormula(restoredFormula);
        if (!safety.safe) {
          blockedUnsafeFormulas.push({
            sheet: sheetName,
            cellRef: ref,
            formula: restoredFormula,
            reason: safety.reason ?? 'Blocked unsafe formula',
          });
          continue;
        }
        const restoredCached = incoming.value ? restoreString(incoming.value).text : undefined;
        sheetXml = upsertWorksheetFormulaCellXml(sheetXml, ref, restoredFormula, restoredCached);
        continue;
      }

      // Case B: Plain value / tag / [DOC-n] string
      const restored = restoreString(incoming.value);
      const finalVal = restored.text;
      if (finalVal === origVal) continue;

      const forceText = restored.restoredTags > 0 || /^0\d+$/.test(finalVal.trim());
      sheetXml = upsertWorksheetCellXml(sheetXml, ref, finalVal, forceText);
    }

    origZip.file(os.path, sheetXml);
  }

  const wbXml = await origZip.file('xl/workbook.xml')?.async('string');
  if (wbXml) {
    origZip.file('xl/workbook.xml', ensureFullCalcOnLoadXml(wbXml));
  }

  const outputXlsxBytes = await origZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const diff = await computeWorkbookDiff(
    originalXlsxBytes,
    outputXlsxBytes,
    totalRestored,
    totalDocRefs,
    [...unknownSet],
    formulaOverwrites,
    blockedUnsafeFormulas,
  );

  return {
    outputXlsxBytes,
    fileName: 'leadsheet_final.xlsx',
    diff,
  };
}
