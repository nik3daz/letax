import JSZip from 'jszip';
import Papa from 'papaparse';
import { reidentifyText } from '../anonymize/reidentify';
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
}

export interface LeadSheetDiffReport {
  filledCells: CellDiffEntry[];
  modifiedCells: CellDiffEntry[];
  formulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }>;
  addedSheets: string[];
  restoredCount: number;
  unknownTags: string[];
  unresolvedTags: string[];
}

export interface ReidentifyLeadSheetResult {
  outputXlsxBytes: Uint8Array;
  fileName: 'leadsheet_final.xlsx';
  diff: LeadSheetDiffReport;
}

function isStrictPlainNumber(s: string): boolean {
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s.trim());
}

/**
 * Insert or update a single cell `<c r="...">` inside a worksheet XML string,
 * preserving any existing `s="..."` style index and enforcing `t="inlineStr"` for text & leading-zero IDs.
 */
export function upsertWorksheetCellXml(
  sheetXml: string,
  cellRef: string,
  newValue: string,
  forceText = false,
): string {
  const ref = cellRef.toUpperCase();
  const { col, row } = splitCellRef(ref);
  const storeAsNumber = !forceText && isStrictPlainNumber(newValue);

  const buildCellTag = (existingAttrs: string): string => {
    const styleAttr = /\bs=["']([^"']+)["']/.exec(existingAttrs);
    const sPart = styleAttr ? ` s="${styleAttr[1]}"` : '';
    if (storeAsNumber) {
      return `<c r="${ref}"${sPart}><v>${newValue.trim()}</v></c>`;
    }
    return `<c r="${ref}"${sPart} t="inlineStr"><is>${buildXmlTElement(newValue)}</is></c>`;
  };

  // Case 1: <c r="REF" .../> or <c r="REF" ...>...</c> already exists
  const existingCellRe = new RegExp(`<c\\b([^>]*\\br=["']${ref}["'][^>]*)(?:\\/>|>([\\s\\S]*?)<\\/c>)`);
  if (existingCellRe.test(sheetXml)) {
    return sheetXml.replace(existingCellRe, (_, attrs: string) => buildCellTag(attrs));
  }

  // Case 2: <row r="ROW" ...>...</row> exists — insert cell in column order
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

  // Case 3: <row r="ROW"> does not exist — append before </sheetData>
  if (/<sheetData\s*\/>/.test(sheetXml)) {
    return sheetXml.replace(/<sheetData\s*\/>/, `<sheetData><row r="${row}">${newCellXml}</row></sheetData>`);
  }
  return sheetXml.replace(/<\/sheetData>/, `<row r="${row}">${newCellXml}</row></sheetData>`);
}

async function computeWorkbookDiff(
  originalBytes: Uint8Array | undefined,
  finalBytes: Uint8Array,
  restoredCount: number,
  unknownTags: string[],
  preDetectedFormulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }> = [],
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
      addedSheets: [],
      restoredCount,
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
      const after = fc?.value ?? '';

      if (oc?.hasFormula && (!fc || !fc.hasFormula)) {
        const alreadyLogged = formulaOverwrites.some((f) => f.sheet === fs.name && f.cellRef === ref);
        if (!alreadyLogged) {
          formulaOverwrites.push({
            sheet: fs.name,
            cellRef: ref,
            formula: oc.formula ?? '',
            attemptedValue: after,
          });
        }
      }

      if (before === after) continue;
      if (!before && after) {
        filledCells.push({ sheet: fs.name, cellRef: ref, before: '', after });
      } else {
        modifiedCells.push({ sheet: fs.name, cellRef: ref, before, after });
      }
    }
  }

  return {
    filledCells,
    modifiedCells,
    formulaOverwrites,
    addedSheets,
    restoredCount,
    unknownTags,
    unresolvedTags: [...unresolvedSet],
  };
}

/**
 * Mode 1: Surgical Patch Mode (DESIGN.md §6B.3)
 * Unzips LLM-returned `.xlsx`, normalizes rich-text runs, restores all `[[TAGS]]` (including fuzzy mutations),
 * enforces text cell types for restored IDs/leading zeros, and computes a cell-level diff vs `originalXlsxBytes`.
 */
export async function reidentifyLeadSheetPatchMode(
  filledXlsxBytes: Uint8Array,
  tagMap: ReadonlyMap<string, string> | Record<string, string>,
  originalXlsxBytes?: Uint8Array,
): Promise<ReidentifyLeadSheetResult> {
  const zip = await JSZip.loadAsync(filledXlsxBytes);
  let totalRestored = 0;
  const unknownSet = new Set<string>();

  const applyRestore = (txt: string): { text: string; changed: boolean } => {
    if (!txt) return { text: txt, changed: false };
    const r = reidentifyText(txt, tagMap);
    totalRestored += r.restoredCount;
    for (const u of r.unknownTags) unknownSet.add(u);
    return { text: r.restoredText, changed: r.restoredCount > 0 };
  };

  // 1. Patch xl/sharedStrings.xml (shared strings stay t="s" text cells automatically, preserving leading zeros!)
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    zip.file('xl/sharedStrings.xml', patchSharedStringsXml(ssXml, (txt) => applyRestore(txt).text));
  }

  // 2. Patch worksheets (inline <is>, t="str" / untyped <v> with tags -> enforce t="inlineStr" for leading zeros/IDs!)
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

    // Cells with <v> containing tags (without <f>) -> convert to inlineStr so leading zeros survive
    sXml = sXml.replace(/<c\b([^>]*)>([\s\S]*?)<\/c>/g, (full, attrs: string, inner: string) => {
      const t = /\bt=["']([^"']+)["']/.exec(attrs)?.[1];
      if (t === 's' || t === 'inlineStr') return full;
      if (/<f[\s>]/.test(inner)) {
        // Formula cell: only restore cached <v> string if t="str"
        if (t === 'str') {
          return full.replace(/<v>([\s\S]*?)<\/v>/, (vFull, vBody: string) => {
            const res = applyRestore(decodeXmlEntities(vBody));
            return res.changed ? `<v>${encodeXmlText(res.text)}</v>` : vFull;
          });
        }
        return full;
      }
      const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (!vMatch) return full;
      const decoded = decodeXmlEntities(vMatch[1]);
      const res = applyRestore(decoded);
      if (!res.changed) return full;
      const cleanedAttrs = attrs.replace(/\s*\bt=["'][^"']*["']/, '');
      return `<c${cleanedAttrs} t="inlineStr"><is>${buildXmlTElement(res.text)}</is></c>`;
    });

    // Headers and footers
    sXml = sXml.replace(
      /<(oddHeader|oddFooter|evenHeader|evenFooter|firstHeader|firstFooter)>([\s\S]*?)<\/\1>/g,
      (full, tag: string, body: string) => {
        const res = applyRestore(decodeXmlEntities(body));
        return res.changed ? `<${tag}>${encodeXmlText(res.text)}</${tag}>` : full;
      },
    );

    zip.file(sheet.path, sXml);
  }

  // 3. Patch comments and definedNames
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
    const nextWb = wbXml.replace(
      /(<definedName\b[^>]*>)([\s\S]*?)(<\/definedName>)/g,
      (full, open: string, body: string, close: string) => {
        const res = applyRestore(decodeXmlEntities(body));
        return res.changed ? `${open}${encodeXmlText(res.text)}${close}` : full;
      },
    );
    zip.file('xl/workbook.xml', nextWb);
  }

  const outputXlsxBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const diff = await computeWorkbookDiff(originalXlsxBytes, outputXlsxBytes, totalRestored, [...unknownSet]);

  return {
    outputXlsxBytes,
    fileName: 'leadsheet_final.xlsx',
    diff,
  };
}

function parseMarkdownTableToGrid(md: string): string[][] {
  const lines = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && l.endsWith('|'));
  const rows: string[][] = [];
  for (const line of lines) {
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());
    // Skip Markdown separator row | --- | --- |
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    rows.push(cells);
  }
  return rows;
}

/**
 * Mode 2: Merge-into-Original Mode (DESIGN.md §6B.3)
 * Reads filled values from an LLM-returned `.xlsx`, `.csv`, or Markdown table, restores all `[[TAGS]]`,
 * and injects ONLY non-formula values into a copy of `originalXlsxBytes` so 100% of original formulas & styles survive.
 */
export async function reidentifyLeadSheetMergeMode(
  returnedSource: { kind: 'xlsx'; bytes: Uint8Array } | { kind: 'csv' | 'markdown'; text: string; targetSheet?: string },
  tagMap: ReadonlyMap<string, string> | Record<string, string>,
  originalXlsxBytes: Uint8Array,
): Promise<ReidentifyLeadSheetResult> {
  const origZip = await JSZip.loadAsync(originalXlsxBytes);
  const origSsXml = (await origZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const origSs = origSsXml ? parseSharedStringsXml(origSsXml) : [];
  const origSheets = await discoverWorkbookSheets(origZip);
  const origSheetByName = new Map(origSheets.map((s) => [s.name, s]));

  // Collect incoming cell updates: Map<sheetName, Map<cellRef, string>>
  const incomingBySheet = new Map<string, Map<string, string>>();

  if (returnedSource.kind === 'xlsx') {
    const retZip = await JSZip.loadAsync(returnedSource.bytes);
    const retSsXml = (await retZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const retSs = retSsXml ? parseSharedStringsXml(retSsXml) : [];
    const retSheets = await discoverWorkbookSheets(retZip);
    for (const rs of retSheets) {
      const xml = (await retZip.file(rs.path)?.async('string')) ?? '';
      const cells = parseWorksheetCells(xml, retSs);
      const cellMap = new Map<string, string>();
      for (const [ref, c] of cells.entries()) {
        cellMap.set(ref, c.value);
      }
      incomingBySheet.set(rs.name, cellMap);
    }
  } else {
    const grid =
      returnedSource.kind === 'markdown'
        ? parseMarkdownTableToGrid(returnedSource.text)
        : (Papa.parse<string[]>(returnedSource.text.trim(), { skipEmptyLines: true }).data ?? []);
    const targetSheet = returnedSource.targetSheet ?? origSheets[0]?.name ?? 'Sheet1';
    const cellMap = new Map<string, string>();
    grid.forEach((row, rIdx) => {
      row.forEach((val, cIdx) => {
        if (val !== undefined && val !== '') {
          const ref = `${colIndexToLetters(cIdx)}${rIdx + 1}`;
          cellMap.set(ref, String(val));
        }
      });
    });
    incomingBySheet.set(targetSheet, cellMap);
  }

  let totalRestored = 0;
  const unknownSet = new Set<string>();
  const formulaOverwrites: Array<{ sheet: string; cellRef: string; formula: string; attemptedValue: string }> = [];

  for (const [sheetName, incomingCells] of incomingBySheet.entries()) {
    const os = origSheetByName.get(sheetName);
    if (!os) continue;
    let sheetXml = (await origZip.file(os.path)?.async('string')) ?? '';
    const origCells = parseWorksheetCells(sheetXml, origSs);

    for (const [ref, rawVal] of incomingCells.entries()) {
      const reid = reidentifyText(rawVal, tagMap);
      totalRestored += reid.restoredCount;
      for (const u of reid.unknownTags) unknownSet.add(u);
      const finalVal = reid.restoredText;

      const origCell = origCells.get(ref);
      const origVal = origCell?.value ?? '';
      if (finalVal === origVal) continue;

      // Protect original formula cells from being overwritten in Merge Mode!
      if (origCell?.hasFormula) {
        if (finalVal !== '' && finalVal !== origVal) {
          formulaOverwrites.push({
            sheet: sheetName,
            cellRef: ref,
            formula: origCell.formula ?? '',
            attemptedValue: finalVal,
          });
        }
        continue;
      }

      const forceText = reid.restoredCount > 0 || /^0\d+$/.test(finalVal.trim());
      sheetXml = upsertWorksheetCellXml(sheetXml, ref, finalVal, forceText);
    }

    origZip.file(os.path, sheetXml);
  }

  const outputXlsxBytes = await origZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const diff = await computeWorkbookDiff(
    originalXlsxBytes,
    outputXlsxBytes,
    totalRestored,
    [...unknownSet],
    formulaOverwrites,
  );

  return {
    outputXlsxBytes,
    fileName: 'leadsheet_final.xlsx',
    diff,
  };
}
