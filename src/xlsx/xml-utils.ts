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

export function parseWorksheetCells(sheetXml: string, sharedStrings: string[]): Map<string, CellSnapshot> {
  const map = new Map<string, CellSnapshot>();
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m: RegExpExecArray | null;
  while ((m = cellRe.exec(sheetXml)) !== null) {
    const attrs = m[1];
    const inner = m[2] ?? '';
    const ref = /\br=["']([A-Z]+\d+)["']/i.exec(attrs)?.[1]?.toUpperCase();
    if (!ref) continue;
    const t = /\bt=["']([^"']+)["']/.exec(attrs)?.[1] ?? 'n';
    const fMatch = /<f(?:\s+[^>]*)?>([\s\S]*?)<\/f>/.exec(inner);
    const hasFormula = Boolean(fMatch) || /<f\b[^>]*\/>/.test(inner);
    const formula = fMatch ? decodeXmlEntities(fMatch[1]) : undefined;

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
  return map;
}
