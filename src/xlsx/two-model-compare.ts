import type { AnonymizedExportBundle } from '../anonymize/exporter';
import { reidentifyText } from '../anonymize/reidentify';
import { areCellExpressionsEquivalent, WorkbookFormulaEvaluator } from './formula-eval';
import {
  extractReturnedCellsBySheet,
  reidentifyLeadSheetMergeMode,
  type ReidentifyLeadSheetResult,
  restoreDocCitations,
  type ReturnedSheetSource,
} from './reidentify-xlsx';
import {
  type Step4AuditAlert,
  type Step4VerificationReport,
  verifyReturnedLeadSheet,
} from './step4-verify';
import {
  type CellSnapshot,
  colLettersToIndex,
  loadWorkbookSnapshot,
  splitCellRef,
} from './xml-utils';

export type CompareBucket = 'agreed' | 'conflict' | 'one_sided';
export type ResolutionChoice = 'A' | 'B' | 'custom';

export interface ModelCellSide {
  present: boolean;
  displayExpr: string;
  rawValue: string;
  formula?: string;
  evaluatedDisplay: string;
  citedFiles: string[];
  grounding?: string;
  alerts: Step4AuditAlert[];
}

export interface TwoModelCompareItem {
  key: string; // `Sheet!CellRef`
  sheet: string;
  cellRef: string;
  rowLabel: string;
  colLabel: string;
  bucket: CompareBucket;
  modelA: ModelCellSide;
  modelB: ModelCellSide;
  /** Default choice: `'A'` when agreed (preferring whichever side wrote an Excel formula!), `'A'` or `'B'` on one_sided, `null` on unresolved conflict. */
  defaultChoice: ResolutionChoice | null;
}

export interface TwoModelCompareReport {
  modelALabel: string;
  modelBLabel: string;
  items: TwoModelCompareItem[];
  agreedCount: number;
  conflictCount: number;
  oneSidedCount: number;
  auditA: Step4VerificationReport;
  auditB: Step4VerificationReport;
}

function buildEvaluatorWithIncoming(
  origCellsBySheet: Map<string, Map<string, CellSnapshot>>,
  incomingBySheet: Map<string, Map<string, { value: string; formula?: string }>>,
): WorkbookFormulaEvaluator {
  const merged = new Map<string, Map<string, CellSnapshot>>();
  for (const [sName, base] of origCellsBySheet.entries()) {
    const map = new Map<string, CellSnapshot>();
    for (const [r, c] of base.entries()) map.set(r, { ...c });
    const inc = incomingBySheet.get(sName);
    if (inc) {
      for (const [r, p] of inc.entries()) {
        if (map.get(r)?.hasFormula) continue;
        map.set(r, {
          ref: r,
          value: p.value,
          hasFormula: Boolean(p.formula),
          formula: p.formula,
          cellType: p.value && Number.isNaN(Number(p.value)) ? 's' : 'n',
        });
      }
    }
    merged.set(sName, map);
  }
  return new WorkbookFormulaEvaluator(merged);
}

/**
 * Normalize and compare two LLM-filled lead sheets (e.g. ChatGPT vs. Gemini) against `originalXlsxBytes`
 * (`DESIGN.md` §6B.7).
 */
export async function compareTwoModelOutputs(params: {
  originalXlsxBytes: Uint8Array;
  modelA: { label?: string; source: ReturnedSheetSource };
  modelB: { label?: string; source: ReturnedSheetSource };
  exportBundle: AnonymizedExportBundle;
  expectedTaxYear: number;
  extraTagMap?: ReadonlyMap<string, string>;
}): Promise<TwoModelCompareReport> {
  const { originalXlsxBytes, modelA, modelB, exportBundle, expectedTaxYear, extraTagMap } = params;
  const modelALabel = modelA.label ?? 'Model A (ChatGPT)';
  const modelBLabel = modelB.label ?? 'Model B (Gemini)';

  const combinedTags = new Map<string, string>(exportBundle.tagMap);
  if (extraTagMap) {
    for (const [k, v] of extraTagMap.entries()) combinedTags.set(k, v);
  }

  const [auditA, auditB] = await Promise.all([
    verifyReturnedLeadSheet({
      originalXlsxBytes,
      returnedSource: modelA.source,
      exportBundle,
      expectedTaxYear,
      extraTagMap,
    }),
    verifyReturnedLeadSheet({
      originalXlsxBytes,
      returnedSource: modelB.source,
      exportBundle,
      expectedTaxYear,
      extraTagMap,
    }),
  ]);

  const auditMapA = new Map(auditA.cellsAudited.map((c) => [`${c.sheet}!${c.cellRef}`, c]));
  const auditMapB = new Map(auditB.cellsAudited.map((c) => [`${c.sheet}!${c.cellRef}`, c]));

  const { sheets: origSheets, cellsBySheet: origCellsBySheet } =
    await loadWorkbookSnapshot(originalXlsxBytes);

  const defaultSheet = origSheets[0]?.name ?? 'Sheet1';
  const [incA, incB] = await Promise.all([
    extractReturnedCellsBySheet(modelA.source, defaultSheet),
    extractReturnedCellsBySheet(modelB.source, defaultSheet),
  ]);

  const evA = buildEvaluatorWithIncoming(origCellsBySheet, incA);
  const evB = buildEvaluatorWithIncoming(origCellsBySheet, incB);

  const normalizeText = (raw: string): string =>
    restoreDocCitations(reidentifyText(raw, combinedTags).restoredText, exportBundle.docCitationMap)
      .text;

  const items: TwoModelCompareItem[] = [];

  for (const sheet of origSheets) {
    const sName = sheet.name;
    const origCells = origCellsBySheet.get(sName)!;
    const mapA = incA.get(sName) ?? new Map();
    const mapB = incB.get(sName) ?? new Map();

    const candidateRefs = new Set<string>([...mapA.keys(), ...mapB.keys()]);
    const sortedRefs = [...candidateRefs].sort((ra, rb) => {
      const pa = splitCellRef(ra);
      const pb = splitCellRef(rb);
      return pa.row - pb.row || colLettersToIndex(pa.col) - colLettersToIndex(pb.col);
    });

    for (const ref of sortedRefs) {
      const origCell = origCells.get(ref);
      if (origCell?.hasFormula) continue; // Locked template formulas are never overwritten
      const origVal = origCell?.value ?? '';

      const cellA = mapA.get(ref);
      const cellB = mapB.get(ref);

      const hasChangeA = Boolean(
        cellA && (cellA.formula || (cellA.value.trim() !== '' && cellA.value !== origVal)),
      );
      const hasChangeB = Boolean(
        cellB && (cellB.formula || (cellB.value.trim() !== '' && cellB.value !== origVal)),
      );
      if (!hasChangeA && !hasChangeB) continue;

      const { col, row } = splitCellRef(ref);
      const rowLabel =
        origCells.get(`A${row}`)?.value.trim() || origCells.get(`B${row}`)?.value.trim() || '';
      const colLabel =
        origCells.get(`${col}1`)?.value.trim() || origCells.get(`${col}2`)?.value.trim() || '';
      const key = `${sName}!${ref}`;

      const buildSide = (
        present: boolean,
        payload: { value: string; formula?: string } | undefined,
        ev: WorkbookFormulaEvaluator,
        auditMap: Map<string, (typeof auditA.cellsAudited)[number]>,
      ): ModelCellSide => {
        if (!present || !payload) {
          return {
            present: false,
            displayExpr: '',
            rawValue: '',
            evaluatedDisplay: '—',
            citedFiles: [],
            alerts: [],
          };
        }
        const normVal = normalizeText(payload.value);
        const normFormula = payload.formula ? normalizeText(payload.formula) : undefined;
        const displayExpr = normFormula ? `=${normFormula}` : normVal;
        const audited = auditMap.get(key);

        let evaluatedDisplay = normVal;
        if (normFormula) {
          const evRes = ev.evaluateCell(sName, ref);
          if (evRes.value.kind === 'number') {
            evaluatedDisplay = String(Math.round(evRes.value.value * 100) / 100);
          } else if (evRes.value.kind === 'string') {
            evaluatedDisplay = evRes.value.value;
          } else if (evRes.value.kind === 'error') {
            evaluatedDisplay = evRes.value.code;
          }
        }

        return {
          present: true,
          displayExpr,
          rawValue: normVal,
          formula: normFormula,
          evaluatedDisplay,
          citedFiles: audited?.resolvedFilenames ?? [],
          grounding: audited?.grounding,
          alerts: audited?.alerts ?? [],
        };
      };

      const sideA = buildSide(hasChangeA, cellA, evA, auditMapA);
      const sideB = buildSide(hasChangeB, cellB, evB, auditMapB);

      let bucket: CompareBucket;
      let defaultChoice: ResolutionChoice | null;

      if (sideA.present && sideB.present) {
        const cmp = areCellExpressionsEquivalent(
          sideA.displayExpr,
          sideB.displayExpr,
          evA,
          evB,
          sName,
        );
        if (cmp.equivalent) {
          bucket = 'agreed';
          // Prefer whichever model provided an explicit auditable Excel formula!
          defaultChoice = sideB.formula && !sideA.formula ? 'B' : 'A';
        } else {
          bucket = 'conflict';
          defaultChoice = null;
        }
      } else {
        bucket = 'one_sided';
        defaultChoice = sideA.present ? 'A' : 'B';
      }

      items.push({
        key,
        sheet: sName,
        cellRef: ref,
        rowLabel,
        colLabel,
        bucket,
        modelA: sideA,
        modelB: sideB,
        defaultChoice,
      });
    }
  }

  // Sort Exceptions First: conflicts -> one_sided -> agreed
  const rank: Record<CompareBucket, number> = { conflict: 0, one_sided: 1, agreed: 2 };
  items.sort((a, b) => rank[a.bucket] - rank[b.bucket]);

  return {
    modelALabel,
    modelBLabel,
    items,
    agreedCount: items.filter((i) => i.bucket === 'agreed').length,
    conflictCount: items.filter((i) => i.bucket === 'conflict').length,
    oneSidedCount: items.filter((i) => i.bucket === 'one_sided').length,
    auditA,
    auditB,
  };
}

/**
 * Produce the single merged `leadsheet_final.xlsx` from user resolution decisions across Model A & Model B.
 */
export async function buildMergedFinalWorkbook(params: {
  originalXlsxBytes: Uint8Array;
  baseSource: ReturnedSheetSource;
  compareReport: TwoModelCompareReport;
  decisions: ReadonlyMap<string, { choice: ResolutionChoice; customText?: string }>;
  tagMap: ReadonlyMap<string, string>;
  docCitationMap?: ReadonlyMap<string, string>;
}): Promise<ReidentifyLeadSheetResult> {
  const overrides = new Map<string, { value?: string; formula?: string }>();

  for (const item of params.compareReport.items) {
    const dec = params.decisions.get(item.key) ?? (item.defaultChoice ? { choice: item.defaultChoice } : null);
    if (!dec) continue;

    if (dec.choice === 'custom') {
      const custom = (dec.customText ?? '').trim();
      if (custom.startsWith('=') && custom.length > 1) {
        overrides.set(item.key, { formula: custom.slice(1) });
      } else {
        overrides.set(item.key, { value: custom });
      }
    } else {
      const chosen = dec.choice === 'A' ? item.modelA : item.modelB;
      if (chosen.present) {
        overrides.set(item.key, {
          value: chosen.rawValue,
          formula: chosen.formula,
        });
      } else {
        overrides.set(item.key, { value: '' });
      }
    }
  }

  return reidentifyLeadSheetMergeMode(
    params.baseSource,
    params.tagMap,
    params.originalXlsxBytes,
    {
      docCitationMap: params.docCitationMap,
      cellOverrides: overrides,
    },
  );
}
