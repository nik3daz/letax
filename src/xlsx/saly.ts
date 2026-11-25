import JSZip from 'jszip';
import type { SessionEntity } from '../anonymize/entities';
import { escapeMarkdownTableCell } from '../structure/builder';
import type { Role } from '../core/types';
import { runDetectionEnsemble } from '../detect/ensemble';
import type { SeedPiiEntry } from '../detect/propagate';
import type { IngestedDocument } from '../ingest/types';
import { ingestLeadSheetXlsx } from './leadsheet';
import {
  discoverWorkbookSheets,
  parseSharedStringsXml,
  parseWorksheetCells,
  splitCellRef,
} from './xml-utils';

export interface SalyEntityCheck {
  tag: string;
  role: Role;
  displayName: string;
  source: 'prior_xlsx' | 'vault';
  presentInCurrentPacket: boolean;
}

export interface SalyCategoryCheck {
  category: string;
  priorSheet: string;
  priorNonZeroCount: number;
  presentInCurrentPacket: boolean;
  note: string;
}

export interface SalyComparisonReport {
  missingEntities: SalyEntityCheck[];
  matchedEntities: SalyEntityCheck[];
  missingCategories: SalyCategoryCheck[];
  unconfirmedSalyQuestions: Array<{ sheet: string; cellRef: string; question: string }>;
  /** Zero-PII Markdown summary safe to include in PROMPT.md when enabled. */
  promptCarryoverMarkdown: string;
}

function normalizeNameKey(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const RECURRING_ROLES = new Set<Role>(['EMPLOYER', 'BANK', 'PAYER']);

const TAX_CATEGORIES: Array<{
  name: string;
  sheetPattern: RegExp;
  docPattern: RegExp;
}> = [
  {
    name: 'Rental Real Estate (US Sch E / FR 2044)',
    sheetPattern: /rental|2044|sch\s*e/i,
    docPattern: /\b(?:2044|schedule\s+e|loyer|foncier|rental|1098)\b/i,
  },
  {
    name: 'PFIC / Foreign Mutual Funds (Form 8621)',
    sheetPattern: /\bpfic\b/i,
    docPattern: /\b(?:pfic|8621|assurance[- ]vie|opcvm|sicav)\b/i,
  },
  {
    name: 'Foreign Gifts / Trusts (Form 3520 / 709)',
    sheetPattern: /\b(?:709|3520|gift)\b/i,
    docPattern: /\b(?:3520|709|donation|notaire|succession|gift)\b/i,
  },
];

/**
 * Compare prior-year filled lead sheet and/or Vault recurring entities against the current year's
 * document packet to flag missing recurring W-2/1099/bank/rental sources ("SALY" radar).
 */
export async function analyzeSalyRollover(params: {
  priorYearXlsxBytes?: Uint8Array;
  currentLeadSheetBytes?: Uint8Array;
  vaultEntities?: Array<{ tag: string; role: Role; displayName: string }>;
  vaultSeeds?: SeedPiiEntry[];
  vaultTagMap?: Map<string, { role: Role; tag: string; displayName: string }>;
  currentDocs: IngestedDocument[];
  currentEntities: SessionEntity[];
}): Promise<SalyComparisonReport> {
  const {
    priorYearXlsxBytes,
    currentLeadSheetBytes,
    vaultEntities = [],
    vaultSeeds = [],
    currentDocs,
    currentEntities,
  } = params;

  const currentDocText = currentDocs
    .filter((d) => d.meta.kind !== 'xlsx')
    .flatMap((d) => d.units.map((u) => u.text))
    .join('\n');
  const normCurrentText = normalizeNameKey(currentDocText);
  const currentEntityKeys = new Set(
    currentEntities.map((e) => normalizeNameKey(e.displayName)).filter(Boolean),
  );
  const currentTags = new Set(currentEntities.map((e) => e.tag));

  const seenPriorKeys = new Set<string>();
  const entityChecks: SalyEntityCheck[] = [];

  const checkPresence = (displayName: string, tag: string): boolean => {
    const key = normalizeNameKey(displayName);
    if (!key || key.length < 3) return false;
    if (currentTags.has(tag) || currentEntityKeys.has(key)) return true;
    return normCurrentText.includes(key);
  };

  // 1. Check recurring entities stored in the Client Vault (Employers, Banks, Payers)
  for (const ve of vaultEntities) {
    if (!RECURRING_ROLES.has(ve.role)) continue;
    const key = normalizeNameKey(ve.displayName);
    if (!key || seenPriorKeys.has(key)) continue;
    seenPriorKeys.add(key);
    entityChecks.push({
      tag: ve.tag,
      role: ve.role,
      displayName: ve.displayName,
      source: 'vault',
      presentInCurrentPacket: checkPresence(ve.displayName, ve.tag),
    });
  }

  // 2. Inspect prior-year filled XLSX if provided
  const missingCategories: SalyCategoryCheck[] = [];
  if (priorYearXlsxBytes) {
    const priorIngested = await ingestLeadSheetXlsx(priorYearXlsxBytes, {
      fileName: 'prior_leadsheet.xlsx',
      allowStripMacros: true,
    });
    const priorDets = runDetectionEnsemble(priorIngested.units, {
      enablePropagation: true,
      seeds: vaultSeeds,
    });

    let orgCounter = entityChecks.length + 1;
    for (const det of priorDets) {
      if (det.type !== 'ORG' && det.type !== 'IBAN') continue;
      const key = normalizeNameKey(det.text);
      if (!key || key.length < 3 || seenPriorKeys.has(key)) continue;
      seenPriorKeys.add(key);

      const matchedCurr = currentEntities.find((e) => normalizeNameKey(e.displayName) === key);
      const role: Role = det.type === 'IBAN' ? 'BANK' : (matchedCurr?.role ?? 'EMPLOYER');
      const tag =
        matchedCurr?.tag ??
        (det.type === 'IBAN' ? `[[IBAN_BANK_${orgCounter++}]]` : `[[EMPLOYER_${orgCounter++}]]`);

      entityChecks.push({
        tag,
        role,
        displayName: det.text.trim(),
        source: 'prior_xlsx',
        presentInCurrentPacket: Boolean(matchedCurr) || checkPresence(det.text, tag),
      });
    }

    // Check specialized schedules (Rental, PFIC, Gift) that had non-zero inputs in prior year
    const pZip = await JSZip.loadAsync(priorYearXlsxBytes);
    const pSsXml = (await pZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const pSs = pSsXml ? parseSharedStringsXml(pSsXml) : [];
    const pSheets = await discoverWorkbookSheets(pZip);

    for (const cat of TAX_CATEGORIES) {
      const matchingSheets = pSheets.filter((s) => cat.sheetPattern.test(s.name));
      let nonZeroInputs = 0;
      let matchedSheetName = '';

      for (const s of matchingSheets) {
        const xml = (await pZip.file(s.path)?.async('string')) ?? '';
        const cells = parseWorksheetCells(xml, pSs);
        for (const c of cells.values()) {
          if (c.hasFormula) continue;
          const num = Number(c.value);
          if (c.value.trim() !== '' && !Number.isNaN(num) && Math.abs(num) > 0 && (num < 2015 || num > 2035)) {
            nonZeroInputs++;
            if (!matchedSheetName) matchedSheetName = s.name;
          }
        }
      }

      if (nonZeroInputs > 0) {
        const present = cat.docPattern.test(currentDocText);
        if (!present) {
          missingCategories.push({
            category: cat.name,
            priorSheet: matchedSheetName,
            priorNonZeroCount: nonZeroInputs,
            presentInCurrentPacket: false,
            note: `${matchedSheetName} had ${nonZeroInputs} non-zero entry(ies) last year, but no matching source document was detected in this packet.`,
          });
        }
      }
    }
  }

  // 3. Scan current lead sheet for unanswered "Confirmed with Client SALY?" prompts
  const unconfirmedSalyQuestions: Array<{ sheet: string; cellRef: string; question: string }> = [];
  if (currentLeadSheetBytes) {
    const cZip = await JSZip.loadAsync(currentLeadSheetBytes);
    const cSsXml = (await cZip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const cSs = cSsXml ? parseSharedStringsXml(cSsXml) : [];
    const cSheets = await discoverWorkbookSheets(cZip);

    for (const s of cSheets) {
      const xml = (await cZip.file(s.path)?.async('string')) ?? '';
      const cells = parseWorksheetCells(xml, cSs);
      for (const [ref, cell] of cells.entries()) {
        if (/\bsaly\b/i.test(cell.value)) {
          const { row } = splitCellRef(ref);
          const ansB = cells.get(`B${row}`)?.value.trim() ?? '';
          const ansC = cells.get(`C${row}`)?.value.trim() ?? '';
          const hasAnswer = /^(?:yes|no|oui|non|y|n|ok|confirmed|n\/a)/i.test(ansB || ansC);
          if (!hasAnswer) {
            unconfirmedSalyQuestions.push({
              sheet: s.name,
              cellRef: ref,
              question: cell.value.trim(),
            });
          }
        }
      }
    }
  }

  const missingEntities = entityChecks.filter((e) => !e.presentInCurrentPacket);
  const matchedEntities = entityChecks.filter((e) => e.presentInCurrentPacket);

  // Build zero-PII anonymized Markdown carryover block for PROMPT.md
  const mdLines: string[] = [];
  if (missingEntities.length > 0 || matchedEntities.length > 0 || missingCategories.length > 0) {
    mdLines.push('## Prior-Year (SALY) Rollover Context', '');
    if (entityChecks.length > 0) {
      mdLines.push(
        '| Prior-Year Tag | Role | Status in Current Packet |',
        '| --- | --- | --- |',
        ...entityChecks.map(
          (e) =>
            `| ${escapeMarkdownTableCell(e.tag)} | ${e.role} | ${
              e.presentInCurrentPacket
                ? 'Present in current docs'
                : 'MISSING in current docs — flag in Notes for client follow-up'
            } |`,
        ),
        '',
      );
    }
    if (missingCategories.length > 0) {
      mdLines.push(
        '### Missing Prior-Year Schedules to Flag in `Notes`',
        ...missingCategories.map((c) => `- **${c.category}** (${c.note})`),
      );
    }
  }

  return {
    missingEntities,
    matchedEntities,
    missingCategories,
    unconfirmedSalyQuestions,
    promptCarryoverMarkdown: mdLines.join('\n').trim(),
  };
}
