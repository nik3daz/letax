import type { IngestedDocument } from '../ingest/types';

export interface StructuredField {
  field: string;
  label: string;
  value: string;
}

export function classifyTaxDocument(ingested: IngestedDocument): string {
  if (ingested.meta.kind === 'xlsx') return 'Lead Sheet (XLSX)';
  const sample = ingested.units
    .filter((u) => u.kind === 'page')
    .slice(0, 2)
    .map((u) => u.text)
    .join('\n');

  if (/\bForm\s+W-2\b|\bWage\s+and\s+Tax\s+Statement\b/i.test(sample)) return 'US Form W-2';
  if (/\bForm\s+1040\b|\bU\.?S\.?\s+Individual\s+Income\s+Tax\s+Return\b/i.test(sample)) return 'US Form 1040';
  const m1099 = /\bForm\s+(1099(?:-(?:INT|DIV|NEC|MISC|B|R))?)\b/i.exec(sample);
  if (m1099) return `US Form ${m1099[1].toUpperCase()}`;
  if (/\bForm\s+1098\b|\bMortgage\s+Interest\s+Statement\b/i.test(sample)) return 'US Form 1098';
  if (/\bAvis\s+(?:\d+\s+)?sur\s+les\s+revenus\b|\bRevenu\s+fiscal\s+de\s+r[eé]f[eé]rence\b/i.test(sample)) {
    return "FR Avis d'imposition";
  }
  if (/\b2042\b|\bD[eé]claration\s+des\s+revenus\b/i.test(sample)) return 'FR Déclaration 2042';
  if (/\bBulletin\s+de\s+(?:paie|salaire)\b|\bNet\s+[àa]\s+payer\b/i.test(sample)) return 'FR Bulletin de paie';
  if (/\bRelev[eé]\s+d['’]identit[eé]\s+bancaire\b|\bRIB\b/i.test(sample)) return 'FR RIB';
  return ingested.meta.kind === 'image' ? 'Scanned Tax Document' : 'Tax Document';
}

/**
 * Extract clean `{ field, label, value }` rows from anonymized document text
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
        const kv = /^([^:]{2,70}?)\s*:\s*(.+)$/.exec(seg.trim());
        if (!kv) continue;
        const rawLabel = kv[1].trim();
        const val = kv[2].trim();
        if (!val) continue;

        // Detect US Box/Line or French Cerfa box code (1AJ, 1BJ, 2DC, etc.)
        const boxMatch = /^(?:(Box\s+[0-9a-z]+|Line\s+[0-9a-z]+|[1-8][A-Z]{2})\b\s*[-–—]?\s*)(.*)$/i.exec(rawLabel);
        const fieldCode = boxMatch ? boxMatch[1].toUpperCase().replace(/\s+/g, '_') : rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        const label = boxMatch && boxMatch[2] ? `${boxMatch[1]} — ${boxMatch[2]}` : rawLabel;
        const dedup = `${fieldCode}:${val}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        fields.push({ field: fieldCode, label, value: val });
      }
    }
  }

  return fields;
}
