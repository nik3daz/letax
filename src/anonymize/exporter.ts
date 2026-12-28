import type { Detection, PiiType, TextUnit } from '../core/types';
import type { IngestedDocument } from '../ingest/types';
import {
  classifyTaxDocument,
  escapeMarkdownTableCell,
  extractStructuredFieldsFromAnonymizedText,
  formatPageTextAsMarkdown,
  type StructuredField,
} from '../structure/builder';
import { buildDetectionToEntityMap, formatDetectionTag, type SessionEntity } from './entities';
import {
  generalizeAddress,
  generalizeDob,
  generalizeIban,
  roundAmountsToNearest100,
  stripAdjacentCivilities,
} from './generalizers';
import { buildDefaultPromptPreamble } from './prompt';

export interface ExportOptions {
  taxYear: number;
  includePreamble?: boolean;
  customPreamble?: string;
  generalizeDobs?: boolean;
  generalizeAddresses?: boolean;
  roundAmounts?: boolean;
  hasLeadSheet?: boolean;
  salyCarryoverMarkdown?: string;
}

export interface ExportedDocSection {
  docId: string;
  citeId: string;
  label: string;
  docType: string;
  pageCount: number;
  fields: StructuredField[];
  markdownBody: string;
}

export interface AnonymizedExportBundle {
  preamble: string;
  documentsOnlyMarkdown: string;
  markdown: string;
  json: string;
  plainText: string;
  sections: ExportedDocSection[];
  /** Map from exact `[[TAG]]` to canonical real PII string for local re-identification. */
  tagMap: Map<string, string>;
  /** Map from `[DOC-n]` citation token to original local document filename. */
  docCitationMap: Map<string, string>;
  replacementCounts: Partial<Record<PiiType, number>>;
  totalReplacements: number;
}

function isBetterCanonicalRealValue(candidate: string, existing: string | undefined): boolean {
  if (!existing) return true;
  const candMasked = /^[Xx*•]/.test(candidate.trim());
  const existMasked = /^[Xx*•]/.test(existing.trim());
  if (existMasked && !candMasked) return true;
  if (!existMasked && candMasked) return false;
  return candidate.trim().length > existing.trim().length;
}

export function anonymizeUnitText(
  unit: TextUnit,
  unitDetections: Detection[],
  detToEntity: Map<string, SessionEntity>,
  opts: Required<Pick<ExportOptions, 'taxYear' | 'generalizeDobs' | 'generalizeAddresses' | 'roundAmounts'>> & {
    preserveZipTag?: boolean;
  },
  tagMapOut: Map<string, string>,
  countsOut: Partial<Record<PiiType, number>>,
  unlinkedCounters: Map<PiiType, number>,
): string {
  const accepted = unitDetections
    .filter((d) => d.status !== 'rejected' && d.end > d.start)
    .sort((a, b) => b.start - a.start || b.end - a.end);

  let result = unit.text;
  // Guard against overlapping accepted spans (e.g. user manual box overlapping an auto detection)
  let lastReplacedStart = result.length + 1;

  for (const det of accepted) {
    if (det.end > lastReplacedStart) continue;
    const ent = detToEntity.get(det.id);
    let fallbackIdx = 1;
    if (!ent) {
      fallbackIdx = (unlinkedCounters.get(det.type) ?? 0) + 1;
      unlinkedCounters.set(det.type, fallbackIdx);
    }
    const customLabel = (det as Detection & { customLabel?: string }).customLabel?.trim();
    const tag = customLabel || formatDetectionTag(det, ent, fallbackIdx);
    const rawVal = det.text.trim();

    if ((det.type !== 'ZIP' || opts.preserveZipTag) && rawVal && rawVal !== '[MANUAL_REGION]') {
      const canonical =
        (det.type === 'PERSON' || det.type === 'ORG') && ent ? ent.displayName : rawVal;
      if (isBetterCanonicalRealValue(canonical, tagMapOut.get(tag))) {
        tagMapOut.set(tag, canonical);
      }
    }

    let replacement = tag;
    if (!customLabel) {
      if (det.type === 'DOB' && opts.generalizeDobs) {
        replacement = generalizeDob(rawVal, opts.taxYear, tag).display;
      } else if (det.type === 'ADDRESS' && opts.generalizeAddresses) {
        replacement = generalizeAddress(rawVal, tag).display;
      } else if (det.type === 'ZIP' && !opts.preserveZipTag) {
        replacement = '[[ZIP_REDACTED]]';
      } else if (det.type === 'IBAN') {
        replacement = opts.preserveZipTag ? tag : generalizeIban(rawVal, tag);
      }
    }

    result = result.slice(0, det.start) + replacement + result.slice(det.end);
    lastReplacedStart = det.start;
    countsOut[det.type] = (countsOut[det.type] ?? 0) + 1;
  }

  result = stripAdjacentCivilities(result);
  if (opts.roundAmounts) {
    result = roundAmountsToNearest100(result);
  }
  return result;
}

export function buildAnonymizedExport(
  ingestedDocs: IngestedDocument[],
  detections: Detection[],
  entities: SessionEntity[],
  options: ExportOptions,
): AnonymizedExportBundle {
  const includePreamble = options.includePreamble ?? true;
  const generalizeDobs = options.generalizeDobs ?? true;
  const generalizeAddresses = options.generalizeAddresses ?? true;
  const roundAmounts = options.roundAmounts ?? false;

  const detToEntity = buildDetectionToEntityMap(entities);
  const detsByUnit = new Map<string, Detection[]>();
  for (const d of detections) {
    const arr = detsByUnit.get(d.unitId) ?? [];
    arr.push(d);
    detsByUnit.set(d.unitId, arr);
  }

  // Seed tagMap with primary entity tags first
  const tagMap = new Map<string, string>();
  for (const ent of entities) {
    if (ent.displayName && ent.displayName !== 'Bank Account') {
      tagMap.set(ent.tag, ent.displayName);
    }
  }

  const docCitationMap = new Map<string, string>();
  const replacementCounts: Partial<Record<PiiType, number>> = {};
  const unlinkedCounters = new Map<PiiType, number>();
  const sections: ExportedDocSection[] = [];

  for (let i = 0; i < ingestedDocs.length; i++) {
    const doc = ingestedDocs[i];
    const docType = classifyTaxDocument(doc);
    const label = `Document ${i + 1}`;
    const citeId = `[DOC-${i + 1}]`;
    docCitationMap.set(citeId, doc.meta.fileName);

    const pageUnits = doc.units.filter((u) => u.kind === 'page');
    const formUnits = doc.units.filter((u) => u.kind === 'form');

    const anonPages = pageUnits.map((u) =>
      anonymizeUnitText(
        u,
        detsByUnit.get(u.id) ?? [],
        detToEntity,
        { taxYear: options.taxYear, generalizeDobs, generalizeAddresses, roundAmounts },
        tagMap,
        replacementCounts,
        unlinkedCounters,
      ),
    );

    const formFields: StructuredField[] = formUnits.map((fu) => {
      const anonVal = anonymizeUnitText(
        fu,
        detsByUnit.get(fu.id) ?? [],
        detToEntity,
        { taxYear: options.taxYear, generalizeDobs, generalizeAddresses, roundAmounts },
        tagMap,
        replacementCounts,
        unlinkedCounters,
      );
      return {
        field: fu.context ?? fu.id,
        code: 'AcroForm',
        label: fu.context ?? 'Form Field',
        value: anonVal,
      };
    });

    const extractedFields = extractStructuredFieldsFromAnonymizedText(anonPages);
    const allFields = [...formFields, ...extractedFields];
    const pageCount = Math.max(1, anonPages.length);

    const mdParts: string[] = [
      `## ${label} — ${docType}`,
      '',
      `| Citation ID | Form Type | Pages | Extracted Fields |`,
      `| --- | --- | --- | --- |`,
      `| ${citeId} | ${escapeMarkdownTableCell(docType)} | ${pageCount} | ${allFields.length} |`,
    ];

    if (allFields.length > 0) {
      mdParts.push(
        '',
        '### Structured Fields',
        '',
        '| Box / Code | Field Description | Value |',
        '| --- | --- | --- |',
        ...allFields.map(
          (f) =>
            `| ${escapeMarkdownTableCell(f.code)} | ${escapeMarkdownTableCell(f.label)} | ${escapeMarkdownTableCell(f.value)} |`,
        ),
      );
    }

    const formattedPages = anonPages.map((p, idx) => {
      const body = formatPageTextAsMarkdown(p);
      return anonPages.length > 1 ? `#### Page ${idx + 1}\n\n${body}` : body;
    });
    mdParts.push('', '### Content', '', ...formattedPages);

    sections.push({
      docId: doc.meta.id,
      citeId,
      label,
      docType,
      pageCount,
      fields: allFields,
      markdownBody: mdParts.join('\n'),
    });
  }

  const preamble =
    options.customPreamble?.trim() ||
    buildDefaultPromptPreamble({
      taxYear: options.taxYear,
      hasLeadSheet: options.hasLeadSheet,
      amountsRounded: roundAmounts,
      salyCarryoverMarkdown: options.salyCarryoverMarkdown,
    });

  const overviewBlocks: string[] = [];
  if (sections.length > 0) {
    overviewBlocks.push(
      '## Packet Index',
      '',
      '| Citation ID | Section | Detected Form Type | Pages | Structured Fields |',
      '| --- | --- | --- | --- | --- |',
      ...sections.map(
        (s) =>
          `| ${s.citeId} | ${s.label} | ${escapeMarkdownTableCell(s.docType)} | ${s.pageCount} | ${s.fields.length} |`,
      ),
    );
  }
  if (entities.length > 0) {
    overviewBlocks.push(
      '',
      '### Anonymized Entities in Packet',
      '',
      '| Placeholder Tag | Role | Category |',
      '| --- | --- | --- |',
      ...entities.map(
        (e) =>
          `| ${escapeMarkdownTableCell(e.tag)} | ${escapeMarkdownTableCell(e.role)} | ${escapeMarkdownTableCell(e.primaryType)} |`,
      ),
    );
  }

  const bodySections = sections.map((s) => s.markdownBody).join('\n\n---\n\n');
  const documentsOnlyMarkdown =
    overviewBlocks.length > 0 && bodySections
      ? `${overviewBlocks.join('\n')}\n\n---\n\n${bodySections}`
      : bodySections;

  const markdown = includePreamble ? `${preamble}\n\n---\n\n${documentsOnlyMarkdown}` : documentsOnlyMarkdown;

  const jsonPayload = {
    schemaVersion: 1,
    taxYear: options.taxYear,
    amountsRounded: roundAmounts,
    entities: entities.map((e) => ({
      tag: e.tag,
      role: e.role,
      primaryType: e.primaryType,
    })),
    documents: sections.map((s) => ({
      citeId: s.citeId,
      label: s.label,
      docType: s.docType,
      fields: s.fields,
      content: s.markdownBody,
    })),
  };
  const json = JSON.stringify(jsonPayload, null, 2);

  const plainText = markdown.replace(/^#+\s*/gm, '').replace(/\*\*/g, '');
  const totalReplacements = Object.values(replacementCounts).reduce((a, b) => a + (b ?? 0), 0);

  return {
    preamble,
    documentsOnlyMarkdown,
    markdown,
    json,
    plainText,
    sections,
    tagMap,
    docCitationMap,
    replacementCounts,
    totalReplacements,
  };
}
