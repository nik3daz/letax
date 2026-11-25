import type { AnonymizedExportBundle, ExportedDocSection } from '../anonymize/exporter';
import { reidentifyText } from '../anonymize/reidentify';
import { inspectFormula, WorkbookFormulaEvaluator } from './formula-eval';
import {
  extractReturnedCellsBySheet,
  restoreDocCitations,
  type ReturnedSheetSource,
} from './reidentify-xlsx';
import {
  type CellSnapshot,
  loadWorkbookSnapshot,
  splitCellRef,
} from './xml-utils';

export type GroundingStatus =
  | 'grounded_cited'
  | 'grounded_uncited'
  | 'unverified'
  | 'non_numeric';

export type Step4AlertSeverity = 'error' | 'warn';

export type Step4AlertKind =
  | 'unverified_number'
  | 'role_swap'
  | 'fx_hardcoded_rate'
  | 'fx_currency_mismatch'
  | 'wrong_year_cheatsheet'
  | 'wrong_year_document'
  | 'excel_error'
  | 'generalized_in_id_cell';

export interface Step4AuditAlert {
  kind: Step4AlertKind;
  severity: Step4AlertSeverity;
  location: string;
  message: string;
}

export interface AuditedInputCell {
  sheet: string;
  cellRef: string;
  rowLabel: string;
  colLabel: string;
  rawValue: string;
  formula?: string;
  evaluatedNumber?: number;
  citedDocs: string[];
  resolvedFilenames: string[];
  grounding: GroundingStatus;
  unmatchedLiterals: number[];
  alerts: Step4AuditAlert[];
}

export interface PacketYearWarning {
  citeId: string;
  label: string;
  docType: string;
  detectedTaxYear: number;
  expectedTaxYear: number;
  message: string;
}

export interface Step4VerificationReport {
  cellsAudited: AuditedInputCell[];
  alerts: Step4AuditAlert[];
  packetYearWarnings: PacketYearWarning[];
  llmNotes: string[];
  groundedCount: number;
  unverifiedCount: number;
  errorCount: number;
  warnCount: number;
}

const TRIVIAL_FORMULA_CONSTANTS = new Set([0, 1, 2, 12, 100, 365, 366]);

/**
 * Extract all plausible monetary/numeric figures from an anonymized document's text & fields,
 * normalizing both US (`$128,400.00`) and French (`52 400,00 EUR`) conventions.
 */
export function extractNumbersFromDocSection(section: ExportedDocSection): number[] {
  const out = new Set<number>();
  const combined = [
    section.markdownBody,
    ...section.fields.map((f) => `${f.label}: ${f.value}`),
  ].join('\n');

  // Strip [[TAGS]], [DOC-n], and [age at 31 Dec YYYY: NN] metadata so ages/doc IDs don't masquerade as amounts
  const cleaned = combined
    .replace(/\[\[[^\]]+\]\]/g, ' ')
    .replace(/\[DOC-\d+[a-z]?\]/gi, ' ')
    .replace(/\[age at 31 Dec \d{4}:\s*\d+\]/gi, ' ');

  // 1. French space-grouped numbers: 52 400,00 or 3 400
  const frRe = /\b\d{1,3}(?:[\s\u00A0\u202F]\d{3})+(?:,\d{1,4})?\b/g;
  let m: RegExpExecArray | null;
  while ((m = frRe.exec(cleaned)) !== null) {
    const norm = m[0].replace(/[\s\u00A0\u202F]/g, '').replace(',', '.');
    const n = Number(norm);
    if (Number.isFinite(n)) {
      out.add(n);
      out.add(Math.round(n));
    }
  }

  // 2. US comma-grouped or plain decimals: 128,400.00, 1350, 47200, 52,40
  const usRe = /-?\b\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?\b|-?\b\d+(?:[.,]\d{1,4})?\b/g;
  while ((m = usRe.exec(cleaned)) !== null) {
    const raw = m[0];
    // Disambiguate single comma with 2 digits after (FR decimal `52,40` vs US thousand `52,400`)
    const norm = /,\d{1,2}$/.test(raw) && !raw.includes('.')
      ? raw.replace(',', '.')
      : raw.replace(/,/g, '');
    const n = Number(norm);
    if (Number.isFinite(n)) {
      out.add(n);
      out.add(Math.round(n));
    }
  }

  return [...out];
}

function numberMatchesPool(target: number, pool: Iterable<number>): boolean {
  const absTarget = Math.abs(target);
  for (const candidate of pool) {
    const absCand = Math.abs(candidate);
    if (Math.abs(absTarget - absCand) <= 0.02) return true;
    // Also tolerate rounded-to-dollar tax return entry (e.g., 128400.42 -> 128400)
    if (absTarget >= 10 && Math.abs(Math.round(absTarget) - Math.round(absCand)) === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether any source document in `exportBundle` appears to belong to a different income tax year
 * than `expectedTaxYear` (handling the French *Avis YYYY+1 sur les revenus de YYYY* convention).
 */
export function checkPacketTaxYears(
  sections: ExportedDocSection[],
  expectedTaxYear: number,
): PacketYearWarning[] {
  const warnings: PacketYearWarning[] = [];

  for (const sec of sections) {
    const text = sec.markdownBody;
    let detectedYear: number | null = null;

    // French Avis: "Avis 2026 sur les revenus de 2025" -> income year is 2025!
    const frRevenus = /\bsur\s+les\s+revenus\s+(?:de\s+(?:l['’]ann[eé]e\s+)?)?(20\d{2})\b/i.exec(text);
    if (frRevenus) {
      detectedYear = Number(frRevenus[1]);
    } else {
      const explicitYear =
        /\b(?:Tax\s+Year|Form\s+(?:W-2|1040|1099[^\s]*|1098)\b[^\n]{0,45}?|revenus\s+de)\s*(20\d{2})\b/i.exec(
          text,
        ) ?? /\b(20[1-3]\d)\s+(?:Form\s+W-2|Wage\s+and\s+Tax)/i.exec(text);
      if (explicitYear) {
        detectedYear = Number(explicitYear[1]);
      }
    }

    if (detectedYear !== null && detectedYear !== expectedTaxYear) {
      warnings.push({
        citeId: sec.citeId,
        label: sec.label,
        docType: sec.docType,
        detectedTaxYear: detectedYear,
        expectedTaxYear,
        message: `${sec.citeId} (${sec.docType}) covers income year ${detectedYear}, while session Tax Year is ${expectedTaxYear}.`,
      });
    }
  }

  return warnings;
}

function inferDocOwnerRole(section: ExportedDocSection): 'TAXPAYER' | 'SPOUSE' | 'BOTH' {
  const body = section.markdownBody;
  // Exclude joint returns/notices that legitimately contain both Declarant 1 & 2
  if (/1040|Avis|2042/i.test(section.docType)) return 'BOTH';
  const hasTaxpayer = /\[\[(?:TAXPAYER|[A-Z_]+_TAXPAYER)\]\]/.test(body);
  const hasSpouse = /\[\[(?:SPOUSE|[A-Z_]+_SPOUSE)\]\]/.test(body);
  if (hasSpouse && !hasTaxpayer) return 'SPOUSE';
  if (hasTaxpayer && !hasSpouse) return 'TAXPAYER';
  return 'BOTH';
}

function inferDocCurrency(section: ExportedDocSection): 'USD' | 'EUR' | 'MIXED' {
  const body = section.markdownBody;
  const hasUsd = /\$|\bUSD\b/i.test(body) || /^US\s/i.test(section.docType);
  const hasEur = /€|\bEUR\b/i.test(body) || /^FR\s/i.test(section.docType);
  if (hasUsd && !hasEur) return 'USD';
  if (hasEur && !hasUsd) return 'EUR';
  return 'MIXED';
}

/**
 * Run local Step 4 post-LLM verification checks (`DESIGN.md` §6B.6) on a returned lead sheet.
 */
export async function verifyReturnedLeadSheet(params: {
  originalXlsxBytes: Uint8Array;
  returnedSource: ReturnedSheetSource;
  exportBundle: AnonymizedExportBundle;
  expectedTaxYear: number;
  extraTagMap?: ReadonlyMap<string, string>;
}): Promise<Step4VerificationReport> {
  const { originalXlsxBytes, returnedSource, exportBundle, expectedTaxYear } = params;

  const combinedTags = new Map<string, string>(exportBundle.tagMap);
  if (params.extraTagMap) {
    for (const [k, v] of params.extraTagMap.entries()) combinedTags.set(k, v);
  }

  // Build number pools per [DOC-n], per owner role, and per currency
  const docNumbers = new Map<string, number[]>();
  const docRole = new Map<string, 'TAXPAYER' | 'SPOUSE' | 'BOTH'>();
  const docCurrency = new Map<string, 'USD' | 'EUR' | 'MIXED'>();
  const allPacketNumbers = new Set<number>();
  const spouseOnlyNumbers = new Set<number>();
  const taxpayerOnlyNumbers = new Set<number>();
  const eurOnlyNumbers = new Set<number>();
  const usdOnlyNumbers = new Set<number>();

  for (const sec of exportBundle.sections) {
    const nums = extractNumbersFromDocSection(sec);
    docNumbers.set(sec.citeId.toUpperCase(), nums);
    const role = inferDocOwnerRole(sec);
    const curr = inferDocCurrency(sec);
    docRole.set(sec.citeId.toUpperCase(), role);
    docCurrency.set(sec.citeId.toUpperCase(), curr);
    for (const n of nums) {
      allPacketNumbers.add(n);
      if (role === 'SPOUSE') spouseOnlyNumbers.add(n);
      if (role === 'TAXPAYER') taxpayerOnlyNumbers.add(n);
      if (curr === 'EUR') eurOnlyNumbers.add(n);
      if (curr === 'USD') usdOnlyNumbers.add(n);
    }
  }
  // Remove numbers that happen to appear in both Taxpayer & Spouse docs so we don't false-flag coincidences
  for (const n of [...spouseOnlyNumbers]) {
    if (taxpayerOnlyNumbers.has(n)) {
      spouseOnlyNumbers.delete(n);
      taxpayerOnlyNumbers.delete(n);
    }
  }
  for (const n of [...eurOnlyNumbers]) {
    if (usdOnlyNumbers.has(n)) {
      eurOnlyNumbers.delete(n);
      usdOnlyNumbers.delete(n);
    }
  }

  const { sheets: origSheets, cellsBySheet: origCellsBySheet } =
    await loadWorkbookSnapshot(originalXlsxBytes);

  const incomingBySheet = await extractReturnedCellsBySheet(
    returnedSource,
    origSheets[0]?.name ?? 'Sheet1',
  );

  // Build merged sheet snapshot for formula evaluation
  const evalSheets = new Map<string, Map<string, CellSnapshot>>();
  for (const [sName, baseCells] of origCellsBySheet.entries()) {
    const cloned = new Map<string, CellSnapshot>();
    for (const [r, c] of baseCells.entries()) cloned.set(r, { ...c });
    const inc = incomingBySheet.get(sName);
    if (inc) {
      for (const [r, payload] of inc.entries()) {
        const origCell = cloned.get(r);
        if (origCell?.hasFormula) continue; // Keep template formulas locked
        cloned.set(r, {
          ref: r,
          value: payload.value,
          hasFormula: Boolean(payload.formula),
          formula: payload.formula,
          cellType: payload.value && Number.isNaN(Number(payload.value)) ? 's' : 'n',
        });
      }
    }
    evalSheets.set(sName, cloned);
  }
  const evaluator = new WorkbookFormulaEvaluator(evalSheets);

  const packetYearWarnings = checkPacketTaxYears(exportBundle.sections, expectedTaxYear);
  const alerts: Step4AuditAlert[] = packetYearWarnings.map((w) => ({
    kind: 'wrong_year_document',
    severity: 'warn',
    location: w.citeId,
    message: w.message,
  }));

  const cellsAudited: AuditedInputCell[] = [];
  const llmNotes: string[] = [];

  for (const [sheetName, incCells] of incomingBySheet.entries()) {
    // Extract LLM notes/assumptions from dedicated Notes/Assumptions sheets
    if (/^(?:notes|assumptions|open[_\s-]*items)$/i.test(sheetName.trim())) {
      for (const [ref, p] of incCells.entries()) {
        const txt = p.value.trim();
        if (txt && !/^(?:note|notes|item|description|assumption)s?$/i.test(txt)) {
          const restored = restoreDocCitations(
            reidentifyText(txt, combinedTags).restoredText,
            exportBundle.docCitationMap,
          ).text;
          llmNotes.push(`${sheetName}!${ref}: ${restored}`);
        }
      }
      continue;
    }

    const origCells = origCellsBySheet.get(sheetName);
    if (!origCells) continue;
    const mergedCells = evalSheets.get(sheetName)!;

    // Pre-collect `[DOC-n]` citations per row across all cells in this sheet
    const rowCitations = new Map<number, Set<string>>();
    for (const [ref, p] of incCells.entries()) {
      const { row } = splitCellRef(ref);
      const matches = (p.value || '').match(/\bDOC[-\s]?\d+[a-z]?\b/gi) ?? [];
      if (matches.length > 0) {
        const set = rowCitations.get(row) ?? new Set<string>();
        for (const m of matches) {
          const idNum = /\d+[a-z]?/i.exec(m)?.[0];
          if (idNum) set.add(`[DOC-${idNum.toUpperCase()}]`);
        }
        rowCitations.set(row, set);
      }
    }

    for (const [ref, payload] of incCells.entries()) {
      const origCell = origCells.get(ref);
      if (origCell?.hasFormula) continue;
      const origVal = origCell?.value ?? '';
      const hasNewFormula = Boolean(payload.formula);
      if (!hasNewFormula && payload.value === origVal) continue;
      if (!hasNewFormula && payload.value.trim() === '') continue;

      const { col, row } = splitCellRef(ref);
      const rowLabel =
        mergedCells.get(`A${row}`)?.value.trim() ||
        mergedCells.get(`B${row}`)?.value.trim() ||
        '';
      const colLabel =
        mergedCells.get(`${col}1`)?.value.trim() ||
        mergedCells.get(`${col}2`)?.value.trim() ||
        '';
      const location = `${sheetName}!${ref}`;
      const cellAlerts: Step4AuditAlert[] = [];

      const citedDocs = [...(rowCitations.get(row) ?? [])];
      const resolvedFilenames = citedDocs.map(
        (c) => exportBundle.docCitationMap.get(c) ?? c,
      );

      // Skip pure citation/reference text cells from numeric grounding
      if (!hasNewFormula && /\bDOC[-\s]?\d+/i.test(payload.value) && Number.isNaN(Number(payload.value))) {
        continue;
      }

      // 1. Evaluate formula or scalar value & check Excel errors
      let evaluatedNumber: number | undefined;
      const evalRes = evaluator.evaluateCell(sheetName, ref);
      if (evalRes.value.kind === 'error') {
        // Ignore #NAME? only if caused by an unsupported lookup function
        if (evalRes.unsupportedFunctions.length === 0) {
          cellAlerts.push({
            kind: 'excel_error',
            severity: 'error',
            location,
            message: `Formula evaluates to Excel error ${evalRes.value.code}${evalRes.value.detail ? ` (${evalRes.value.detail})` : ''}.`,
          });
        }
      } else if (evalRes.value.kind === 'number') {
        evaluatedNumber = evalRes.value.value;
      }

      // 2. Generalized-value misuse check (age in DOB cell, 2-letter state in full address cell)
      const labelCtx = `${rowLabel} | ${colLabel}`;
      if (/\b(?:dob|date of birth|birth\s*date|date de naissance|né\(e\) le)\b/i.test(labelCtx)) {
        const trimmed = payload.value.trim();
        if (/^\d{1,3}$/.test(trimmed) || /age at 31 Dec/i.test(trimmed)) {
          cellAlerts.push({
            kind: 'generalized_in_id_cell',
            severity: 'error',
            location,
            message: `Generalized age "${trimmed}" written into DOB cell (${labelCtx}) instead of [[DOB_...]] tag.`,
          });
        }
      }
      if (/\b(?:street|mailing address|adresse complète|domicile)\b/i.test(labelCtx)) {
        const trimmed = payload.value.trim();
        if (/^(?:\[state:\s*[A-Z]{2}\]|\[département:\s*[0-9AB]{2,3}\]|[A-Z]{2})$/i.test(trimmed)) {
          cellAlerts.push({
            kind: 'generalized_in_id_cell',
            severity: 'warn',
            location,
            message: `Generalized state/département "${trimmed}" written into full-address cell (${labelCtx}) instead of [[ADDRESS_...]] tag.`,
          });
        }
      }

      // 3. Formula inspection, grounding, FX rate & cheatsheet year guard
      let grounding: GroundingStatus = 'non_numeric';
      const unmatchedLiterals: number[] = [];

      const literalsToVerify: number[] = [];
      let referencesCheatsheet = false;

      if (hasNewFormula && payload.formula) {
        const info = inspectFormula(payload.formula);
        for (const r of info.references) {
          if (r.sheet) {
            if (/cheatsheet|input\s*sheet|fx/i.test(r.sheet)) {
              referencesCheatsheet = true;
            }
            const sheetYearMatch = /\b(20\d{2})\s+cheatsheet\b/i.exec(r.sheet);
            if (sheetYearMatch && Number(sheetYearMatch[1]) !== expectedTaxYear) {
              cellAlerts.push({
                kind: 'wrong_year_cheatsheet',
                severity: 'error',
                location,
                message: `Formula references prior-year sheet '${r.sheet}' instead of ${expectedTaxYear} Cheatsheet.`,
              });
            }
          }
        }

        for (const lit of info.numericLiterals) {
          if (TRIVIAL_FORMULA_CONSTANTS.has(Math.abs(lit))) continue;
          // Detect hardcoded FX rate multiplier/divisor like * 1.0845 or / 0.9215
          if (
            !referencesCheatsheet &&
            Math.abs(lit) > 0.65 &&
            Math.abs(lit) < 1.45 &&
            Math.abs(lit) !== 1 &&
            /[*/]/.test(payload.formula)
          ) {
            cellAlerts.push({
              kind: 'fx_hardcoded_rate',
              severity: 'warn',
              location,
              message: `Possible hardcoded FX rate (${lit}) in formula "=${payload.formula}" — prefer referencing '${expectedTaxYear} Cheatsheet' FX cell.`,
            });
            continue;
          }
          literalsToVerify.push(lit);
        }
      } else {
        const stripped = payload.value.trim().replace(/^[$€]\s*/, '').replace(/,/g, '');
        if (stripped !== '' && !Number.isNaN(Number(stripped))) {
          const num = Number(stripped);
          if (!TRIVIAL_FORMULA_CONSTANTS.has(Math.abs(num)) && !(num >= 2000 && num <= 2040 && /year|année/i.test(labelCtx))) {
            literalsToVerify.push(num);
          }
        }
      }

      if (literalsToVerify.length > 0 && exportBundle.sections.length > 0) {
        const citedPool = new Set<number>();
        for (const c of citedDocs) {
          for (const n of docNumbers.get(c.toUpperCase()) ?? []) citedPool.add(n);
        }

        let allInCited = citedDocs.length > 0;
        let allInAny = true;

        for (const lit of literalsToVerify) {
          const inCited = citedDocs.length > 0 && numberMatchesPool(lit, citedPool);
          const inAny = numberMatchesPool(lit, allPacketNumbers);
          if (!inCited) allInCited = false;
          if (!inAny) {
            allInAny = false;
            unmatchedLiterals.push(lit);
          }
        }

        if (allInCited) {
          grounding = 'grounded_cited';
        } else if (allInAny) {
          grounding = 'grounded_uncited';
        } else {
          grounding = 'unverified';
          cellAlerts.push({
            kind: 'unverified_number',
            severity: 'warn',
            location,
            message: `Unverified number(s) [${unmatchedLiterals.join(', ')}] not found in source documents — check source.`,
          });
        }

        // 4. Role / Column swap check (Taxpayer / Declarant 1 / "T" vs Spouse / Declarant 2 / "S")
        const rowOwnerMarker = mergedCells.get(`C${row}`)?.value.trim().toUpperCase() ?? '';
        const isTaxpayerSlot =
          /\b(?:taxpayer|declarant\s*1|déclarant\s*1|vous)\b/i.test(labelCtx) || rowOwnerMarker === 'T';
        const isSpouseSlot =
          /\b(?:spouse|declarant\s*2|déclarant\s*2|conjoint)\b/i.test(labelCtx) || rowOwnerMarker === 'S';

        for (const lit of literalsToVerify) {
          if (isTaxpayerSlot && numberMatchesPool(lit, spouseOnlyNumbers)) {
            cellAlerts.push({
              kind: 'role_swap',
              severity: 'error',
              location,
              message: `Figure ${lit} comes from a [[SPOUSE]] document but was placed in a Taxpayer / Declarant 1 slot (${labelCtx || 'T'}).`,
            });
          } else if (isSpouseSlot && numberMatchesPool(lit, taxpayerOnlyNumbers)) {
            cellAlerts.push({
              kind: 'role_swap',
              severity: 'error',
              location,
              message: `Figure ${lit} comes from a [[TAXPAYER]] document but was placed in a Spouse / Declarant 2 slot (${labelCtx || 'S'}).`,
            });
          }
        }

        // 5. Currency mismatch check (raw EUR number dropped into USD cell without conversion formula, or vice versa)
        const isUsdSlot =
          /\bUSD\b|\$/i.test(labelCtx) || (/^US\s+Leadsheet$/i.test(sheetName) && !/\bEUR\b|€/i.test(labelCtx));
        const isEurSlot =
          /\bEUR\b|€/i.test(labelCtx) || (/^FR\s+Leadsheet$/i.test(sheetName) && !/\bUSD\b|\$/i.test(labelCtx));

        if (!hasNewFormula || (!referencesCheatsheet && !/[*/]/.test(payload.formula ?? ''))) {
          for (const lit of literalsToVerify) {
            if (isUsdSlot && numberMatchesPool(lit, eurOnlyNumbers)) {
              cellAlerts.push({
                kind: 'fx_currency_mismatch',
                severity: 'error',
                location,
                message: `EUR source figure (${lit}) placed in USD cell (${location}) without FX conversion formula.`,
              });
            } else if (isEurSlot && numberMatchesPool(lit, usdOnlyNumbers)) {
              cellAlerts.push({
                kind: 'fx_currency_mismatch',
                severity: 'error',
                location,
                message: `USD source figure (${lit}) placed in EUR cell (${location}) without FX conversion formula.`,
              });
            }
          }
        }
      }

      for (const a of cellAlerts) alerts.push(a);

      const restoredDisplay = restoreDocCitations(
        reidentifyText(payload.value, combinedTags).restoredText,
        exportBundle.docCitationMap,
      ).text;

      cellsAudited.push({
        sheet: sheetName,
        cellRef: ref,
        rowLabel,
        colLabel,
        rawValue: restoredDisplay,
        formula: payload.formula,
        evaluatedNumber,
        citedDocs,
        resolvedFilenames,
        grounding,
        unmatchedLiterals,
        alerts: cellAlerts,
      });
    }
  }

  const groundedCount = cellsAudited.filter(
    (c) => c.grounding === 'grounded_cited' || c.grounding === 'grounded_uncited',
  ).length;
  const unverifiedCount = cellsAudited.filter((c) => c.grounding === 'unverified').length;
  const errorCount = alerts.filter((a) => a.severity === 'error').length;
  const warnCount = alerts.filter((a) => a.severity === 'warn').length;

  return {
    cellsAudited,
    alerts,
    packetYearWarnings,
    llmNotes,
    groundedCount,
    unverifiedCount,
    errorCount,
    warnCount,
  };
}
