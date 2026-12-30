import type { IngestedDocument } from '../ingest/types';

export interface StructuredField {
  field: string;
  code: string;
  label: string;
  value: string;
}

export function escapeMarkdownTableCell(raw: string): string {
  return raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

export function classifyTaxDocument(ingested: IngestedDocument): string {
  if (ingested.meta.kind === 'xlsx') return 'Lead Sheet (XLSX)';
  const sample = ingested.units
    .filter((u) => u.kind === 'page')
    .slice(0, 2)
    .map((u) => u.text)
    .join('\n');

  // Check Form 1040 before Form W-2 because Form 1040 Line 1a cites "Form(s) W-2"
  if (/\bForm\s+1040\b|\bU\.?S\.?\s+Individual\s+Income\s+Tax\s+Return\b/i.test(sample)) return 'US Form 1040';
  if (/\bForm\s+W-2\b|\bWage\s+and\s+Tax\s+Statement\b/i.test(sample)) return 'US Form W-2';
  const m1099 = /\bForm\s+(1099(?:-(?:INT|DIV|NEC|MISC|B|R))?)\b/i.exec(sample);
  if (m1099) return `US Form ${m1099[1].toUpperCase()}`;
  if (/\bForm\s+1098\b|\bMortgage\s+Interest\s+Statement\b/i.test(sample)) return 'US Form 1098';
  if (/\bAvis\s+(?:\d+\s+)?sur\s+les\s+revenus\b|\bRevenu\s+fiscal\s+de\s+r[eé]f[eé]rence\b/i.test(sample)) {
    return "FR Avis d'imposition";
  }
  if (/\b2042\b|\bD[eé]claration\s+des\s+revenus\b/i.test(sample)) return 'FR Déclaration 2042';
  if (/\bBulletin\s+de\s+(?:paie|salaire)\b|\bNet\s+[àa]\s+payer\b/i.test(sample)) return 'FR Bulletin de paie';
  if (/\bPAYSLIP\b|\bPayslip\s+summary\b|\bTaxable\s+Earnings\b/i.test(sample)) return 'Payslip / Salary Statement';
  if (/\bActivity\s+Statement\b|\bMark-to-Market\s+Performance\b|\bRealized\s*&\s*Unrealized\b/i.test(sample)) {
    return 'Brokerage Activity Statement';
  }
  if (/\bRelev[eé]\s+d['’]identit[eé]\s+bancaire\b|\bRIB\b/i.test(sample)) return 'FR RIB';
  if (/\bRelev[eé]\s+(?:de\s+compte|LIVRET)\b|\bAncien\s+solde\b|\bNouveau\s+solde\b/i.test(sample)) {
    return 'Bank Statement';
  }
  return ingested.meta.kind === 'image' ? 'Scanned Tax Document' : 'Tax Document';
}

/**
 * Extract clean `{ field, code, label, value }` rows from anonymized document text
 * (combining Box/Line/Cerfa entries and key: value lines).
 */
export function extractStructuredFieldsFromAnonymizedText(anonymizedPageTexts: string[]): StructuredField[] {
  const fields: StructuredField[] = [];
  const seen = new Set<string>();

  for (const pageText of anonymizedPageTexts) {
    for (const rawLine of pageText.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;

      // Split multi-column lines separated by 3+ spaces
      const segments = line.split(/\s{3,}/);
      for (const seg of segments) {
        const kv = /^([^:\[\]]{2,70}?)\s*:\s*(.+)$/.exec(seg.trim());
        if (!kv) continue;
        const rawLabel = kv[1].trim();
        const val = kv[2].trim();
        if (!val) continue;

        // Detect US Box/Line or French Cerfa box code (1AJ, 1BJ, 2DC, etc.)
        const boxMatch = /^(?:(Box\s+[0-9a-z]+|Line\s+[0-9a-z]+|[1-8][A-Z]{2})\b\s*[-–—]?\s*)(.*)$/i.exec(rawLabel);
        const code = boxMatch ? boxMatch[1] : '—';
        const fieldCode = boxMatch
          ? boxMatch[1].toUpperCase().replace(/\s+/g, '_')
          : rawLabel
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_')
              .replace(/^_|_$/g, '');
        const cleanLabel = boxMatch && boxMatch[2] ? boxMatch[2].trim() : rawLabel;
        const dedup = `${fieldCode}:${val}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        fields.push({ field: fieldCode, code, label: cleanLabel, value: val });
      }
    }
  }

  return fields;
}

/**
 * Convert extracted page text into human-readable Markdown by turning consecutive
 * `Key: Value` blocks and aligned multi-column rows into GFM tables while preserving
 * headings and free-form prose paragraphs verbatim.
 */
export function formatPageTextAsMarkdown(pageText: string): string {
  const rawLines = pageText.split('\n');
  const outBlocks: string[] = [];

  type ParsedLine =
    | { kind: 'blank' }
    | { kind: 'kv'; pairs: Array<{ k: string; v: string }> }
    | { kind: 'cols'; cols: string[] }
    | { kind: 'prose'; text: string };

  const parsed: ParsedLine[] = rawLines.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return { kind: 'blank' };

    const segments = trimmed.split(/\s{3,}/).map((s) => s.trim()).filter(Boolean);
    const kvPairs: Array<{ k: string; v: string }> = [];
    let allKv = segments.length > 0;
    for (const seg of segments) {
      const m = /^([^:\[\]]{2,65}?)\s*:\s*(.+)$/.exec(seg);
      if (m) {
        kvPairs.push({ k: m[1].trim(), v: m[2].trim() });
      } else {
        allKv = false;
        break;
      }
    }
    if (allKv && kvPairs.length > 0) {
      return { kind: 'kv', pairs: kvPairs };
    }

    if (segments.length >= 2) {
      return { kind: 'cols', cols: segments };
    }

    return { kind: 'prose', text: trimmed };
  });

  let i = 0;
  while (i < parsed.length) {
    const cur = parsed[i];
    if (cur.kind === 'blank') {
      i++;
      continue;
    }

    // Group consecutive key-value lines into a clean 2-column | Field | Value | table
    if (cur.kind === 'kv') {
      const rows: Array<{ k: string; v: string }> = [];
      let lineCount = 0;
      while (i < parsed.length && parsed[i].kind === 'kv') {
        rows.push(...(parsed[i] as { kind: 'kv'; pairs: Array<{ k: string; v: string }> }).pairs);
        lineCount++;
        i++;
      }
      if (rows.length >= 2) {
        const tbl = [
          '| Field | Value |',
          '| --- | --- |',
          ...rows.map((r) => `| ${escapeMarkdownTableCell(r.k)} | ${escapeMarkdownTableCell(r.v)} |`),
        ];
        outBlocks.push(tbl.join('\n'));
      } else if (rows.length === 1) {
        outBlocks.push(`**${rows[0].k}:** ${rows[0].v}`);
      } else if (lineCount > 0) {
        i++;
      }
      continue;
    }

    // Group consecutive aligned multi-column lines with matching column counts into a GFM table
    if (cur.kind === 'cols') {
      const colCount = cur.cols.length;
      const group: string[][] = [];
      while (i < parsed.length) {
        const next = parsed[i];
        if (next.kind === 'cols' && next.cols.length === colCount) {
          group.push(next.cols);
          i++;
        } else {
          break;
        }
      }
      if (group.length >= 2) {
        const header = group[0].map((c) => escapeMarkdownTableCell(c));
        const sep = header.map(() => '---');
        const body = group
          .slice(1)
          .map((r) => `| ${r.map((c) => escapeMarkdownTableCell(c)).join(' | ')} |`);
        outBlocks.push([`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...body].join('\n'));
      } else {
        outBlocks.push(group[0].join(' · '));
      }
      continue;
    }

    // Group consecutive prose lines
    const proseLines: string[] = [];
    while (i < parsed.length && parsed[i].kind === 'prose') {
      proseLines.push((parsed[i] as { kind: 'prose'; text: string }).text);
      i++;
    }
    outBlocks.push(proseLines.join('\n'));
  }

  return outBlocks.join('\n\n');
}
