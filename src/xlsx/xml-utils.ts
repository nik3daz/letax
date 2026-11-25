import JSZip from 'jszip';

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function encodeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildXmlTElement(text: string): string {
  const needsPreserve = /^\s|\s$|[\r\n\t]|\s{2,}/.test(text);
  const attr = needsPreserve ? ' xml:space="preserve"' : '';
  return `<t${attr}>${encodeXmlText(text)}</t>`;
}

/**
 * Extract plain text from a `<si>...</si>` or `<is>...</is>` inner XML fragment,
 * stripping `<rPh>...</rPh>` phonetic hints first.
 */
export function extractRichTextPlain(innerXml: string): string {
  const withoutPhonetic = innerXml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  const parts: string[] = [];
  const tRe = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g;
  let m: RegExpExecArray | null;
  while ((m = tRe.exec(withoutPhonetic)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join('');
}

export function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    strings.push(extractRichTextPlain(m[1]));
  }
  return strings;
}

/**
 * Surgically patch `<si>` entries in `xl/sharedStrings.xml`:
 * - Strips `<rPh>` phonetic leaks on every `<si>`.
 * - Leaves `<si>` elements whose text did not change untouched (preserving static rich-text `<rPr>` runs).
 * - Normalizes modified `<si>` elements into a clean single `<t>` element.
 */
export function patchSharedStringsXml(
  xml: string,
  transform: (text: string, index: number) => string,
): string {
  let idx = 0;
  return xml.replace(/<si(\b[^>]*)>([\s\S]*?)<\/si>/g, (full, attrs: string, inner: string) => {
    const currentIdx = idx++;
    const hasPhonetic = /<rPh\b/.test(inner);
    const originalText = extractRichTextPlain(inner);
    const nextText = transform(originalText, currentIdx);
    if (nextText === originalText && !hasPhonetic) {
      return full;
    }
    return `<si${attrs}>${buildXmlTElement(nextText)}</si>`;
  });
}

export function splitCellRef(cellRef: string): { col: string; row: number } {
  const m = /^([A-Z]+)(\d+)$/i.exec(cellRef.trim());
  if (!m) return { col: 'A', row: 1 };
  return { col: m[1].toUpperCase(), row: Number(m[2]) };
}

export function colLettersToIndex(col: string): number {
  let n = 0;
  for (const ch of col.toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

export function colIndexToLetters(index: number): string {
  let i = index + 1;
  let s = '';
  while (i > 0) {
    const rem = (i - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

export interface SheetEntryInfo {
  name: string;
  relId: string;
  path: string;
  hidden: boolean;
}

export async function discoverWorkbookSheets(zip: JSZip): Promise<SheetEntryInfo[]> {
  const wbXml = await zip.file('xl/workbook.xml')?.async('string');
  if (!wbXml) return [];
  const relsXml = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) ?? '';

  const relTargetById = new Map<string, string>();
  const relRe = /<Relationship\b[^>]*>/g;
  let rm: RegExpExecArray | null;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const tag = rm[0];
    const id = /\bId=["']([^"']+)["']/.exec(tag)?.[1];
    const target = /\bTarget=["']([^"']+)["']/.exec(tag)?.[1];
    if (id && target) {
      const normalized = target.startsWith('/')
        ? target.replace(/^\/+/, '')
        : target.startsWith('xl/')
          ? target
          : `xl/${target.replace(/^\.\//, '')}`;
      relTargetById.set(id, normalized);
    }
  }

  const sheets: SheetEntryInfo[] = [];
  const sheetRe = /<sheet\b[^>]*>/g;
  let sm: RegExpExecArray | null;
  let fallbackIdx = 1;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const tag = sm[0];
    const name = decodeXmlEntities(/\bname=["']([^"']+)["']/.exec(tag)?.[1] ?? `Sheet${fallbackIdx}`);
    const relId = /\br:id=["']([^"']+)["']/.exec(tag)?.[1] ?? '';
    const state = /\bstate=["']([^"']+)["']/.exec(tag)?.[1] ?? '';
    const path = relTargetById.get(relId) ?? `xl/worksheets/sheet${fallbackIdx}.xml`;
    sheets.push({
      name,
      relId,
      path,
      hidden: state === 'hidden' || state === 'veryHidden',
    });
    fallbackIdx++;
  }

  return sheets;
}

export interface CellSnapshot {
  ref: string;
  value: string;
  hasFormula: boolean;
  formula?: string;
  cellType: string;
}

/**
 * Shift relative A1 cell references in an Excel formula by `(dCol, dRow)`,
 * preserving `$` absolute anchors, string literals (`"..."`), and quoted sheet names (`'...'`).
 */
export function shiftFormulaReferences(formula: string, dCol: number, dRow: number): string {
  if (dCol === 0 && dRow === 0) return formula;
  let out = '';
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < formula.length) {
        if (formula[end] === '"') {
          if (formula[end + 1] === '"') {
            end += 2;
            continue;
          }
          end++;
          break;
        }
        end++;
      }
      out += formula.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < formula.length) {
        if (formula[end] === "'") {
          if (formula[end + 1] === "'") {
            end += 2;
            continue;
          }
          end++;
          break;
        }
        end++;
      }
      out += formula.slice(i, end);
      i = end;
      continue;
    }

    const rest = formula.slice(i);
    const refMatch = /^(\$?)([A-Z]{1,3})(\$?)(\d+)/i.exec(rest);
    if (refMatch) {
      const prev = i > 0 ? formula[i - 1] : '';
      const afterIdx = i + refMatch[0].length;
      const next = afterIdx < formula.length ? formula[afterIdx] : '';
      // Avoid matching inside identifiers or function names like LOG10(...)
      if (!/[A-Z0-9_.]/i.test(prev) && next !== '(' && !/[A-Z0-9_]/i.test(next)) {
        const [, colAbs, colStr, rowAbs, rowStr] = refMatch;
        const nextColIdx = colAbs ? colLettersToIndex(colStr) : colLettersToIndex(colStr) + dCol;
        const nextRow = rowAbs ? Number(rowStr) : Number(rowStr) + dRow;
        if (nextColIdx < 0 || nextRow < 1) {
          out += '#REF!';
        } else {
          out += `${colAbs}${colIndexToLetters(nextColIdx)}${rowAbs}${nextRow}`;
        }
        i = afterIdx;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

export function parseWorksheetCells(sheetXml: string, sharedStrings: string[]): Map<string, CellSnapshot> {
  const map = new Map<string, CellSnapshot>();
  const sharedMasters = new Map<string, { ref: string; formula: string }>();
  const pendingSharedFollowers: Array<{ ref: string; si: string }> = [];

  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m: RegExpExecArray | null;
  while ((m = cellRe.exec(sheetXml)) !== null) {
    const attrs = m[1];
    const inner = m[2] ?? '';
    const ref = /\br=["']([A-Z]+\d+)["']/i.exec(attrs)?.[1]?.toUpperCase();
    if (!ref) continue;
    const t = /\bt=["']([^"']+)["']/.exec(attrs)?.[1] ?? 'n';
    const fTagMatch = /<f(\s+[^>]*)?(?:\/>|>([\s\S]*?)<\/f>)/.exec(inner);
    const hasFormula = Boolean(fTagMatch);
    const fAttrs = fTagMatch?.[1] ?? '';
    const fBody = fTagMatch?.[2] !== undefined ? decodeXmlEntities(fTagMatch[2]) : undefined;
    const isShared = /\bt=["']shared["']/.test(fAttrs);
    const si = /\bsi=["']([^"']+)["']/.exec(fAttrs)?.[1];

    let formula = fBody && fBody.length > 0 ? fBody : undefined;
    if (isShared && si !== undefined) {
      if (formula) {
        sharedMasters.set(si, { ref, formula });
      } else {
        pendingSharedFollowers.push({ ref, si });
      }
    }

    let value = '';
    if (t === 's') {
      const vMatch = /<v>(\d+)<\/v>/.exec(inner);
      if (vMatch) {
        value = sharedStrings[Number(vMatch[1])] ?? '';
      }
    } else if (t === 'inlineStr') {
      const isMatch = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner);
      if (isMatch) value = extractRichTextPlain(isMatch[1]);
    } else {
      const vMatch = /<v(?:\s+[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
      if (vMatch) value = decodeXmlEntities(vMatch[1]);
    }

    map.set(ref, { ref, value, hasFormula, formula, cellType: t });
  }

  for (const follower of pendingSharedFollowers) {
    const master = sharedMasters.get(follower.si);
    const targetCell = map.get(follower.ref);
    if (master && targetCell && !targetCell.formula) {
      const mPos = splitCellRef(master.ref);
      const fPos = splitCellRef(follower.ref);
      const dCol = colLettersToIndex(fPos.col) - colLettersToIndex(mPos.col);
      const dRow = fPos.row - mPos.row;
      targetCell.formula = shiftFormulaReferences(master.formula, dCol, dRow);
    }
  }

  return map;
}

export interface ParsedWorkbookSnapshot {
  zip: JSZip;
  sharedStrings: string[];
  sheets: SheetEntryInfo[];
  cellsBySheet: Map<string, Map<string, CellSnapshot>>;
}

/**
 * Shared helper to unzip an `.xlsx` buffer and parse all worksheet cells (including shifted shared formulas)
 * in one pass.
 */
export async function loadWorkbookSnapshot(xlsxBytes: Uint8Array): Promise<ParsedWorkbookSnapshot> {
  const zip = await JSZip.loadAsync(xlsxBytes);
  const ssXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const sharedStrings = ssXml ? parseSharedStringsXml(ssXml) : [];
  const sheets = await discoverWorkbookSheets(zip);
  const cellsBySheet = new Map<string, Map<string, CellSnapshot>>();

  for (const s of sheets) {
    const xml = (await zip.file(s.path)?.async('string')) ?? '';
    cellsBySheet.set(s.name, parseWorksheetCells(xml, sharedStrings));
  }

  return { zip, sharedStrings, sheets, cellsBySheet };
}
