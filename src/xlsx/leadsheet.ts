import JSZip from 'jszip';
import {
  buildDetectionToEntityMap,
  buildEntitiesFromDetections,
  type SessionEntity,
} from '../anonymize/entities';
import { anonymizeUnitText } from '../anonymize/exporter';
import type { Detection, PiiType, Role, TextUnit } from '../core/types';
import { buildUnitFromString } from '../core/units';
import { escapeRegExp, sha256Hex, uid } from '../core/util';
import { runDetectionEnsemble } from '../detect/ensemble';
import { generateVariants, type SeedPiiEntry } from '../detect/propagate';
import type { IngestedDocument } from '../ingest/types';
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

export class XlsxMacroError extends Error {
  constructor(message = 'Workbook contains VBA macros (xl/vbaProject.bin). Strip macros or save as .xlsx.') {
    super(message);
    this.name = 'XlsxMacroError';
  }
}

export interface IngestXlsxOptions {
  docId?: string;
  fileName?: string;
  allowStripMacros?: boolean;
}

export interface XlsxVerificationReport {
  passed: boolean;
  leakedParts: Array<{ part: string; match: string }>;
  structuralErrors: string[];
}

export interface AnonymizedLeadSheetResult {
  anonXlsxBytes: Uint8Array;
  fileName: 'leadsheet_anon.xlsx';
  ingested: IngestedDocument;
  detections: Detection[];
  entities: SessionEntity[];
  tagMap: Map<string, string>;
  strippedParts: string[];
  warnings: string[];
  verification: XlsxVerificationReport;
  /** Markdown rendering of anonymized sheets for single-file bundle.md fallback. */
  markdownTables: string;
}

export async function ingestLeadSheetXlsx(
  xlsxBytes: Uint8Array,
  options: IngestXlsxOptions = {},
): Promise<IngestedDocument> {
  const zip = await JSZip.loadAsync(xlsxBytes);
  if (zip.file('xl/vbaProject.bin') && !options.allowStripMacros) {
    throw new XlsxMacroError();
  }

  const docId = options.docId ?? uid('xlsx_');
  const fileName = options.fileName ?? 'leadsheet.xlsx';
  const sha256 = await sha256Hex(xlsxBytes);

  const ssXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const sharedStrings = ssXml ? parseSharedStringsXml(ssXml) : [];
  const sheets = await discoverWorkbookSheets(zip);

  const units: TextUnit[] = [];

  for (let si = 0; si < sheets.length; si++) {
    const sheet = sheets[si];
    const sheetXml = await zip.file(sheet.path)?.async('string');
    if (!sheetXml) continue;

    const cells = parseWorksheetCells(sheetXml, sharedStrings);
    for (const [ref, cell] of cells.entries()) {
      const val = cell.value.trim();
      if (!val) continue;
      // Skip pure numeric non-string cells unless they are in a row/col with an ID header
      const { col, row } = splitCellRef(ref);
      const rowLabel = col !== 'A' ? (cells.get(`A${row}`)?.value.trim() ?? '') : '';
      const colLabel = row > 1 ? (cells.get(`${col}1`)?.value.trim() ?? '') : '';
      const context = [rowLabel, colLabel].filter(Boolean).join(' | ');

      if (cell.hasFormula && cell.cellType === 'n') {
        continue;
      }
      if (cell.cellType === 'n' && !/\b(?:ssn|itin|ein|nir|fiscal|spi|siret|siren|zip|postal|phone|routing|account)\b/i.test(context)) {
        continue;
      }

      units.push(
        buildUnitFromString(`${docId}_${sheet.name}_${ref}`, docId, cell.value, {
          kind: 'cell',
          page: si,
          cellRef: `${sheet.name}!${ref}`,
          context: context || sheet.name,
        }),
      );
    }

    // Extract header/footer strings if present
    const hfMatch = /<headerFooter\b[^>]*>([\s\S]*?)<\/headerFooter>/.exec(sheetXml);
    if (hfMatch) {
      const hfText = decodeXmlEntities(hfMatch[1].replace(/<[^>]+>/g, ' ')).trim();
      if (hfText) {
        units.push(
          buildUnitFromString(`${docId}_${sheet.name}_hf`, docId, hfText, {
            kind: 'cell',
            page: si,
            cellRef: `${sheet.name}!HeaderFooter`,
            context: 'HeaderFooter',
          }),
        );
      }
    }
  }

  // Extract comment text units
  for (const partName of Object.keys(zip.files)) {
    if (/^xl\/(?:comments\d*|threadedComments\/threadedComment\d*)\.xml$/i.test(partName)) {
      const cXml = await zip.file(partName)!.async('string');
      const textMatches = cXml.match(/<t(?:\s+[^>]*)?>[\s\S]*?<\/t>/g) ?? [];
      const joined = textMatches.map((t) => extractRichTextPlain(t)).join('\n').trim();
      if (joined) {
        units.push(
          buildUnitFromString(`${docId}_${partName}`, docId, joined, {
            kind: 'cell',
            cellRef: partName,
            context: 'Comment',
          }),
        );
      }
    }
  }

  return {
    meta: {
      id: docId,
      fileName,
      label: 'Lead Sheet (XLSX)',
      docType: 'Lead Sheet (XLSX)',
      kind: 'xlsx',
      pageCount: Math.max(1, sheets.length),
      sha256,
    },
    pageSizes: sheets.map(() => ({ width: 792, height: 612 })),
    units,
    formFields: [],
    droppedHiddenCount: 0,
    ocrWarnings: [],
  };
}

function blankDocPropsCore(xml: string): string {
  return xml
    .replace(/<(dc:creator|cp:lastModifiedBy|dc:title|dc:subject|dc:description|cp:keywords)\b[^>]*>[\s\S]*?<\/\1>/gi, '<$1/>')
    .replace(/<(dc:creator|cp:lastModifiedBy|dc:title|dc:subject|dc:description|cp:keywords)\b[^>]*\/>/gi, '<$1/>');
}

function blankDocPropsApp(xml: string): string {
  return xml.replace(/<(Company|Manager|HyperlinkBase)\b[^>]*>[\s\S]*?<\/\1>/gi, '<$1/>');
}

export interface AnonymizeLeadSheetOptions {
  taxYear?: number;
  allowStripMacros?: boolean;
  dropHiddenSheets?: boolean;
  seeds?: SeedPiiEntry[];
  vaultTagMap?: Map<string, { role: Role; tag: string; displayName: string }>;
  existingEntities?: SessionEntity[];
  existingTagMap?: Map<string, string>;
  /** Optional pre-ingested XLSX document & user-reviewed detections from the unified session graph (M5d). */
  preIngested?: IngestedDocument;
  overrideDetections?: Detection[];
}

export async function anonymizeLeadSheetXlsx(
  xlsxBytes: Uint8Array,
  options: AnonymizeLeadSheetOptions = {},
): Promise<AnonymizedLeadSheetResult> {
  const taxYear = options.taxYear ?? 2025;
  const ingested =
    options.preIngested ??
    (await ingestLeadSheetXlsx(xlsxBytes, { allowStripMacros: options.allowStripMacros }));

  const zip = await JSZip.loadAsync(xlsxBytes);
  const warnings: string[] = [];
  const strippedParts: string[] = [];

  if (zip.file('xl/vbaProject.bin')) {
    if (!options.allowStripMacros) throw new XlsxMacroError();
    zip.remove('xl/vbaProject.bin');
    strippedParts.push('xl/vbaProject.bin');
    warnings.push('Stripped VBA macro binary (xl/vbaProject.bin) from workbook.');
  }

  // Merge existing document-packet entities/tags into seeds so lead sheet uses identical [[TAGS]]
  const extraSeeds: SeedPiiEntry[] = [...(options.seeds ?? [])];
  if (options.existingTagMap) {
    for (const [tag, realVal] of options.existingTagMap.entries()) {
      if (realVal && realVal.length >= 3) {
        const inferredType: PiiType = tag.includes('SSN')
          ? 'SSN'
          : tag.includes('EIN')
            ? 'EIN'
            : tag.includes('NIR')
              ? 'NIR'
              : tag.includes('IBAN')
                ? 'IBAN'
                : tag.includes('EMPLOYER') || tag.includes('ORG')
                  ? 'ORG'
                  : 'PERSON';
        extraSeeds.push({ value: realVal, type: inferredType, detector: 'session:seed' });
      }
    }
  }

  const detections =
    options.overrideDetections ??
    runDetectionEnsemble(ingested.units, {
      enablePropagation: true,
      seeds: extraSeeds,
    });

  // Preserve locked tags from existing session entities when matching canonical values
  const combinedVaultMap = new Map(options.vaultTagMap ?? []);
  if (options.existingEntities) {
    for (const ent of options.existingEntities) {
      combinedVaultMap.set(`${ent.primaryType}:${ent.displayName.toLowerCase()}`, {
        role: ent.role,
        tag: ent.tag,
        displayName: ent.displayName,
      });
    }
  }

  const entities = buildEntitiesFromDetections(detections, ingested.units, combinedVaultMap);
  const detToEntity = buildDetectionToEntityMap(entities);

  const tagMap = new Map<string, string>(options.existingTagMap ?? []);
  for (const e of entities) {
    if (e.displayName && e.displayName !== 'Bank Account') {
      tagMap.set(e.tag, e.displayName);
    }
  }

  const counts: Partial<Record<PiiType, number>> = {};
  const unlinked = new Map<PiiType, number>();

  // Build exact value -> replacement map across all detected spans + known tagMap entries
  const directReplacePairs: Array<{ needle: string; replacement: string }> = [];
  const detsByUnit = new Map<string, Detection[]>();
  for (const d of detections) {
    const list = detsByUnit.get(d.unitId) ?? [];
    list.push(d);
    detsByUnit.set(d.unitId, list);
  }

  for (const u of ingested.units) {
    const uDets = detsByUnit.get(u.id) ?? [];
    if (uDets.length === 0) continue;
    const anon = anonymizeUnitText(
      u,
      uDets,
      detToEntity,
      { taxYear, generalizeDobs: false, generalizeAddresses: false, roundAmounts: false, preserveZipTag: true },
      tagMap,
      counts,
      unlinked,
    );
    if (anon !== u.text) {
      directReplacePairs.push({ needle: u.text, replacement: anon });
    }
  }

  // Also add individual PII value -> tag pairs so substrings inside sharedStrings, comments, headers, definedNames get replaced
  for (const [tag, realVal] of tagMap.entries()) {
    if (realVal && realVal.trim().length >= 3) {
      directReplacePairs.push({ needle: realVal.trim(), replacement: tag });
      for (const v of generateVariants(realVal.trim(), tag.includes('SSN') ? 'SSN' : 'PERSON')) {
        if (v.length >= 4 && !/^[X*•]/.test(v)) {
          directReplacePairs.push({ needle: v, replacement: tag });
        }
      }
    }
  }
  directReplacePairs.sort((a, b) => b.needle.length - a.needle.length);

  const scrubText = (input: string): string => {
    if (!input.trim()) return input;
    const exact = directReplacePairs.find((p) => p.needle === input);
    if (exact) return exact.replacement;
    let cur = input;
    for (const pair of directReplacePairs) {
      if (pair.needle.length < 3) continue;
      const re = new RegExp(escapeRegExp(pair.needle), 'gi');
      cur = cur.replace(re, pair.replacement);
    }
    return cur;
  };

  // 1. Blank docProps/core.xml and docProps/app.xml
  const coreXml = await zip.file('docProps/core.xml')?.async('string');
  if (coreXml) zip.file('docProps/core.xml', blankDocPropsCore(coreXml));

  const appXml = await zip.file('docProps/app.xml')?.async('string');
  if (appXml) zip.file('docProps/app.xml', blankDocPropsApp(appXml));

  // 2. Remove risky leak parts: externalLinks, customXml, pivotCache, embeddings, thumbnails
  const riskyPartRe =
    /^(?:xl\/externalLinks\/|customXml\/|xl\/pivotCache\/|xl\/ pivotTables\/|xl\/embeddings\/|xl\/queryTables\/|docProps\/thumbnail\.)/i;
  for (const partName of Object.keys(zip.files)) {
    if (riskyPartRe.test(partName)) {
      zip.remove(partName);
      strippedParts.push(partName);
    }
  }

  // Clean dangling relationships to removed parts in all .rels files and [Content_Types].xml
  for (const partName of Object.keys(zip.files)) {
    if (partName.endsWith('.rels')) {
      const relXml = await zip.file(partName)!.async('string');
      const cleanedRel = relXml.replace(
        /<Relationship\b[^>]*(?:externalLink|customXml|pivotCache|vbaProject|oleObject|package|thumbnail)[^>]*\/>/gi,
        '',
      );
      if (cleanedRel !== relXml) zip.file(partName, cleanedRel);
    }
  }
  const ctXml = await zip.file('[Content_Types].xml')?.async('string');
  if (ctXml) {
    let cleanedCt = ctXml.replace(
      /<Override\b[^>]*(?:externalLink|customXml|pivotCache|vbaProject|embeddings|queryTable)[^>]*\/>/gi,
      '',
    );
    // Ensure macro-enabled workbook content-type becomes standard .xlsx content-type if macros were stripped
    cleanedCt = cleanedCt.replace(
      'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    );
    zip.file('[Content_Types].xml', cleanedCt);
  }

  // Also strip <externalReferences> in xl/workbook.xml and scrub <definedNames>
  const wbXml = await zip.file('xl/workbook.xml')?.async('string');
  if (wbXml) {
    let nextWb = wbXml.replace(/<externalReferences\b[\s\S]*?<\/externalReferences>/g, '');
    nextWb = nextWb.replace(
      /(<definedName\b[^>]*>)([\s\S]*?)(<\/definedName>)/g,
      (_, open: string, body: string, close: string) => `${open}${encodeXmlText(scrubText(decodeXmlEntities(body)))}${close}`,
    );
    zip.file('xl/workbook.xml', nextWb);
  }

  // 3. Patch xl/sharedStrings.xml
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    zip.file('xl/sharedStrings.xml', patchSharedStringsXml(ssXml, (txt) => scrubText(txt)));
  }

  // 4. Patch comments & anonymize comment authors
  for (const partName of Object.keys(zip.files)) {
    if (/^xl\/(?:comments\d*|threadedComments\/threadedComment\d*)\.xml$/i.test(partName)) {
      let cXml = await zip.file(partName)!.async('string');
      cXml = cXml.replace(/<author\b[^>]*>[\s\S]*?<\/author>/g, '<author>[[AUTHOR]]</author>');
      cXml = cXml.replace(/<text\b[^>]*>([\s\S]*?)<\/text>/g, (_, inner: string) => {
        const plain = extractRichTextPlain(inner);
        return `<text>${buildXmlTElement(scrubText(plain))}</text>`;
      });
      zip.file(partName, cXml);
    }
    if (/^xl\/persons\/person\.xml$/i.test(partName)) {
      let pXml = await zip.file(partName)!.async('string');
      pXml = pXml.replace(/\bdisplayName=["'][^"']*["']/g, 'displayName="[[AUTHOR]]"');
      zip.file(partName, pXml);
    }
  }

  // 5. Patch worksheets (inline <is> strings, t="str" cached <v>, <headerFooter>, and SSN/ID cells)
  const sheets = await discoverWorkbookSheets(zip);
  for (const sheet of sheets) {
    const sFile = zip.file(sheet.path);
    if (!sFile) continue;
    let sXml = await sFile.async('string');

    // Patch inlineStr <is>...</is>
    sXml = sXml.replace(/<is\b[^>]*>([\s\S]*?)<\/is>/g, (_, inner: string) => {
      const plain = extractRichTextPlain(inner);
      return `<is>${buildXmlTElement(scrubText(plain))}</is>`;
    });

    // Patch formula cached string <c ... t="str">...<v>...</v></c> (leaving <f>...</f> intact!)
    sXml = sXml.replace(/<c\b([^>]*\bt=["']str["'][^>]*)>([\s\S]*?)<\/c>/g, (full, attrs: string, inner: string) => {
      const nextInner = inner.replace(/<v>([\s\S]*?)<\/v>/, (_, vBody: string) => {
        const scrubbed = scrubText(decodeXmlEntities(vBody));
        return `<v>${encodeXmlText(scrubbed)}</v>`;
      });
      return `<c${attrs}>${nextInner}</c>`;
    });

    // Patch headerFooter
    sXml = sXml.replace(
      /<(oddHeader|oddFooter|evenHeader|evenFooter|firstHeader|firstFooter)>([\s\S]*?)<\/\1>/g,
      (_, tag: string, body: string) => {
        const scrubbed = scrubText(decodeXmlEntities(body)).replace(/&F/g, 'leadsheet_anon.xlsx');
        return `<${tag}>${encodeXmlText(scrubbed)}</${tag}>`;
      },
    );

    zip.file(sheet.path, sXml);
  }

  const anonXlsxBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const verification = await verifyAnonymizedXlsx(
    anonXlsxBytes,
    detections,
    [...tagMap.values()],
  );
  const markdownTables = await renderXlsxAsMarkdownTables(anonXlsxBytes);

  return {
    anonXlsxBytes,
    fileName: 'leadsheet_anon.xlsx',
    ingested,
    detections,
    entities,
    tagMap,
    strippedParts,
    warnings,
    verification,
    markdownTables,
  };
}

export async function renderXlsxAsMarkdownTables(xlsxBytes: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(xlsxBytes);
  const ssXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const sharedStrings = ssXml ? parseSharedStringsXml(ssXml) : [];
  const sheets = await discoverWorkbookSheets(zip);
  const sections: string[] = [];

  for (const sheet of sheets) {
    const sXml = await zip.file(sheet.path)?.async('string');
    if (!sXml) continue;
    const cells = parseWorksheetCells(sXml, sharedStrings);
    if (cells.size === 0) continue;

    const usedColIndices = new Set<number>();
    const rowsByNum = new Map<number, Map<number, string>>();

    for (const [ref, cell] of cells.entries()) {
      const hasDisplay = cell.value.trim() !== '' || (cell.hasFormula && Boolean(cell.formula));
      if (!hasDisplay) continue;
      const { col, row } = splitCellRef(ref);
      const colIdx = colLettersToIndex(col);
      usedColIndices.add(colIdx);

      const rowMap = rowsByNum.get(row) ?? new Map<number, string>();
      const display =
        cell.hasFormula && cell.formula
          ? cell.value !== ''
            ? `${cell.value} (=${cell.formula})`
            : `=${cell.formula}`
          : cell.value;
      rowMap.set(
        colIdx,
        display
          .replace(/\r?\n+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim(),
      );
      rowsByNum.set(row, rowMap);
    }

    if (rowsByNum.size === 0) continue;
    const sortedCols = [...usedColIndices].sort((a, b) => a - b);
    const colHeaders = sortedCols.map((idx) => colIndexToLetters(idx));
    const lines = [
      `### Sheet: ${sheet.name}`,
      '',
      `| Row | ${colHeaders.join(' | ')} |`,
      `| --- | ${colHeaders.map(() => '---').join(' | ')} |`,
    ];

    for (const rNum of [...rowsByNum.keys()].sort((a, b) => a - b)) {
      const rowMap = rowsByNum.get(rNum)!;
      const vals = sortedCols.map((cIdx) => rowMap.get(cIdx) ?? '');
      lines.push(`| ${rNum} | ${vals.join(' | ')} |`);
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

/**
 * Outbound XLSX Verification Gate (DESIGN.md §7):
 * Scans every XML/rels entry inside `leadsheet_anon.xlsx` to guarantee zero PII leaks and clean metadata.
 */
export async function verifyAnonymizedXlsx(
  anonXlsxBytes: Uint8Array,
  acceptedDetections: Detection[],
  extraForbiddenValues: string[] = [],
): Promise<XlsxVerificationReport> {
  const zip = await JSZip.loadAsync(anonXlsxBytes);
  const structuralErrors: string[] = [];
  const leakedParts: Array<{ part: string; match: string }> = [];

  for (const name of Object.keys(zip.files)) {
    if (/vbaProject\.bin|externalLinks\/|customXml\/|pivotCache\//i.test(name)) {
      structuralErrors.push(`Forbidden part still present in output archive: ${name}`);
    }
  }

  const coreXml = (await zip.file('docProps/core.xml')?.async('string')) ?? '';
  if (/<(?:dc:creator|cp:lastModifiedBy|dc:title)>[^<]+<\//i.test(coreXml)) {
    structuralErrors.push('docProps/core.xml still contains non-empty creator/lastModifiedBy/title');
  }
  const appXml = (await zip.file('docProps/app.xml')?.async('string')) ?? '';
  if (/<(?:Company|Manager)>[^<]+<\//i.test(appXml)) {
    structuralErrors.push('docProps/app.xml still contains non-empty Company/Manager');
  }

  const needles = new Set<string>();
  for (const d of acceptedDetections) {
    if (d.status === 'rejected') continue;
    const raw = d.text.trim();
    if (raw.length >= 4 && raw !== '[MANUAL_REGION]') {
      needles.add(raw);
      for (const v of generateVariants(raw, d.type)) {
        if (v.length >= 4 && !/^[X*•]/.test(v)) needles.add(v);
      }
    }
  }
  for (const ex of extraForbiddenValues) {
    if (ex && ex.trim().length >= 4) needles.add(ex.trim());
  }

  for (const [partName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (!/\.(?:xml|rels)$/i.test(partName)) continue;
    const xml = await entry.async('string');
    // Strip XML tags/attributes and <f>...</f> formula expressions so OOXML schema names
    // and cross-sheet formula references ('US Rental'!, '2044 to Sch E'!) never collide with PII checks.
    const textContent = xml
      .replace(/<f\b[^>]*>[\s\S]*?<\/f>/g, ' ')
      .replace(/<[^>]+>/g, ' ');
    const decoded = decodeXmlEntities(textContent.replace(/\[\[[^\]]+\]\]/g, '«REDACTED»'));
    for (const needle of needles) {
      const re = new RegExp(`(?<![A-Za-zÀ-ÿ0-9])${escapeRegExp(needle)}(?![A-Za-zÀ-ÿ0-9])`, 'i');
      if (re.test(decoded)) {
        leakedParts.push({ part: partName, match: needle });
      }
    }
  }

  return {
    passed: structuralErrors.length === 0 && leakedParts.length === 0,
    leakedParts,
    structuralErrors,
  };
}
