import {
  buildDetectionToEntityMap,
  buildEntitiesFromDetections,
  formatDetectionTag,
  type SessionEntity,
} from '../anonymize/entities';
import { buildAnonymizedExport, type AnonymizedExportBundle } from '../anonymize/exporter';
import type { Detection, DetectionStatus, Match, PiiType, Rect, Role, TextUnit } from '../core/types';
import { rectsForSpan } from '../core/units';
import { escapeRegExp, uid } from '../core/util';
import { runDetectionEnsemble } from '../detect/ensemble';
import type { NerTierStatus } from '../detect/ner';
import type { SeedPiiEntry } from '../detect/propagate';
import { classifyTaxDocument } from '../structure/builder';
import {
  buildSanitizedContextSnippet,
  editLogStore,
  isSafeToLogAsFalsePositive,
  normalizeBoxToPagePct,
  toCharShape,
  type EditLogAction,
  type EditLogEvent,
} from '../telemetry/edit-log';
import { getNerWorker } from '../workers/client';
import { ingestImageBytes } from '../ingest/image';
import { ingestPdfBytes } from '../ingest/pdf';
import { generateSyntheticDemoPacket } from '../ingest/synthetic-demo';
import { generateSyntheticFrenchPacket } from '../ingest/synthetic-fr';
import { PdfPasswordRequiredError, type IngestedDocument } from '../ingest/types';
import { barcodeRegionsToDetections } from '../ocr/barcode';
import { defaultVault, type DecryptedVaultEntity } from '../vault/service';
import { verifyAnonymizedText, type TextVerificationReport } from '../verify/text-gate';
import {
  anonymizeLeadSheetXlsx,
  ingestLeadSheetXlsx,
  type AnonymizedLeadSheetResult,
} from '../xlsx/leadsheet';
import { analyzeSalyRollover, type SalyComparisonReport } from '../xlsx/saly';
import { checkPacketTaxYears, type PacketYearWarning } from '../xlsx/step4-verify';
import { generateSyntheticLeadSheetXlsx } from '../xlsx/synthetic-leadsheet';
import {
  addSearchRedactions,
  assignEntityRole,
  createManualBoxDetection,
  mergeEntities,
  setDetectionStatus,
  splitDetectionOutOfEntity,
  type ManualBoxDetection,
  type StatusScope,
} from './review-ops';

export interface LoadedSessionDoc {
  ingested: IngestedDocument;
  /** Raw bytes held strictly in memory; cleared on Clear Session. */
  rawBytes: Uint8Array;
  password?: string;
}

export type ActiveTab = 'intake' | 'review' | 'export' | 'restore' | 'reidentify' | 'vault';

export interface WarningIssueLocation {
  docId: string;
  docName: string;
  pageIndex: number;
  detectionId?: string;
  rect?: Rect;
}

export interface HighlightedIssueState {
  docId: string;
  pageIndex: number;
  rect?: Rect;
  detectionId?: string;
  text: string;
  type?: PiiType;
  seq: number;
}

class LetaxSessionState {
  activeTab = $state<ActiveTab>('intake');
  debugMode = $state<boolean>(false);
  reviewSubView = $state<'viewer' | 'entities'>('viewer');
  preparerName = $state<string>('Preparer 1');
  taxYear = $state<number>(2025);
  includePreamble = $state<boolean>(true);
  includeSalyInPrompt = $state<boolean>(true);
  customPreamble = $state<string>('');
  generalizeDobs = $state<boolean>(true);
  generalizeAddresses = $state<boolean>(true);
  roundAmounts = $state<boolean>(false);
  paranoidMode = $state<boolean>(false);
  allowStripMacros = $state<boolean>(false);

  // Layer 1b: Simple Client-First Seeding (plain-English optional fields for non-technical users)
  quickClientNames = $state<string>('');
  quickAddresses = $state<string>('');
  quickExtraWords = $state<string>('');

  // Layer 3: Real in-browser ONNX PII NER state
  nerStatus = $state<NerTierStatus>({
    activeTier: 'lite',
    standardCached: false,
    maxCached: false,
    modelName: 'Rules + Local Contextual',
    loading: false,
    downloadProgress: 0,
  });
  nerScanning = $state<boolean>(false);
  nerScanProgress = $state<{ completed: number; total: number } | null>(null);
  private nerScanGeneration = 0;
  extraNerMatchesByUnit = $state<Map<string, Match[]>>(new Map());

  // Persistent privacy-safe manual-edit telemetry log count
  private sessionId: string = uid('sess_');
  editLogCount = $state<number>(0);

  docs = $state<LoadedSessionDoc[]>([]);
  selectedDocId = $state<string | null>(null);
  selectedPage = $state<number>(0);
  zoom = $state<number>(1.15);
  showDebugTokens = $state<boolean>(false);

  detections = $state<ManualBoxDetection[]>([]);
  entities = $state<SessionEntity[]>([]);
  selectedDetectionId = $state<string | null>(null);
  highlightedIssue = $state<HighlightedIssueState | null>(null);

  // Lead Sheet & Prior-Year SALY state integrated into the unified session
  leadSheetAnon = $state<AnonymizedLeadSheetResult | null>(null);
  priorYearFileName = $state<string>('');
  priorYearXlsxBytes = $state<Uint8Array | null>(null);
  salyReport = $state<SalyComparisonReport | null>(null);

  busy = $state<boolean>(false);
  ingestProgress = $state<{ current: number; total: number; fileName: string; stage: string } | null>(null);
  statusMessage = $state<string>('Select a client or drop PDFs, scans, and your .xlsx lead sheet to begin.');
  warnings = $state<string[]>([]);

  pendingPasswordFile = $state<{ fileName: string; bytes: Uint8Array; reason: 'required' | 'incorrect' } | null>(null);

  // Vault seed hook (populated when a Vault client is active in M5a)
  vaultSeeds = $state<SeedPiiEntry[]>([]);
  vaultEntitiesList = $state<DecryptedVaultEntity[]>([]);
  vaultTagMap = $state<Map<string, { role: Role; tag: string; displayName: string }>>(new Map());
  vaultReverseLookup = $state<Map<string, string>>(new Map());
  activeClientId = $state<string | null>(null);
  activeClientLabel = $state<string>('Unassigned Session');
  crossClientAlerts = $state<string[]>([]);
  onExportAuditHook: ((files: Array<{ name: string; sha256: string }>, tagsUsed: string[]) => Promise<void>) | null = null;
  onReidentAuditHook: ((inputSha256: string, outputSha256: string, unknownTags: string[]) => Promise<void>) | null = null;

  /** Source tax documents (PDFs & scanned images), excluding the `.xlsx` lead sheet. */
  sourceDocs = $derived<LoadedSessionDoc[]>(
    this.docs.filter((d) => d.ingested.meta.kind !== 'xlsx'),
  );

  /** Active `.xlsx` lead sheet loaded into the session (if any). */
  leadSheetDoc = $derived<LoadedSessionDoc | undefined>(
    this.docs.find((d) => d.ingested.meta.kind === 'xlsx'),
  );

  allUnits = $derived<TextUnit[]>(this.docs.flatMap((d) => d.ingested.units));

  selectedDoc = $derived<LoadedSessionDoc | undefined>(
    this.docs.find((d) => d.ingested.meta.id === this.selectedDocId) ?? this.docs[0],
  );

  detToEntity = $derived<Map<string, SessionEntity>>(buildDetectionToEntityMap(this.entities));

  exportBundle = $derived<AnonymizedExportBundle>(
    buildAnonymizedExport(
      this.sourceDocs.map((d) => d.ingested),
      this.detections,
      this.entities,
      {
        taxYear: this.taxYear,
        includePreamble: this.includePreamble,
        customPreamble: this.customPreamble || undefined,
        generalizeDobs: this.generalizeDobs,
        generalizeAddresses: this.generalizeAddresses,
        roundAmounts: this.roundAmounts,
        hasLeadSheet: Boolean(this.leadSheetDoc),
        salyCarryoverMarkdown:
          this.includeSalyInPrompt && this.salyReport?.promptCarryoverMarkdown
            ? this.salyReport.promptCarryoverMarkdown
            : undefined,
      },
    ),
  );

  packetYearWarnings = $derived<PacketYearWarning[]>(
    checkPacketTaxYears(this.exportBundle.sections, this.taxYear),
  );

  manualSeeds = $derived.by<SeedPiiEntry[]>(() => {
    const seeds: SeedPiiEntry[] = [];
    const splitItems = (raw: string) =>
      raw
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);

    for (const name of splitItems(this.quickClientNames)) {
      seeds.push({ value: name, type: 'PERSON', detector: 'client:seed' });
    }
    for (const addr of splitItems(this.quickAddresses)) {
      seeds.push({ value: addr, type: 'ADDRESS', detector: 'client:seed' });
    }
    for (const extra of splitItems(this.quickExtraWords)) {
      seeds.push({ value: extra, type: 'ID_OTHER', detector: 'client:seed' });
    }
    return seeds;
  });

  allSeeds = $derived<SeedPiiEntry[]>([...this.vaultSeeds, ...this.manualSeeds]);

  verificationReport = $derived<TextVerificationReport>(
    verifyAnonymizedText(
      this.exportBundle.markdown,
      this.detections.filter((d) => {
        const doc = this.docs.find((x) => x.ingested.meta.id === d.docId);
        return doc?.ingested.meta.kind !== 'xlsx';
      }),
      this.allSeeds.map((s) => s.value),
    ),
  );

  combinedTagMap = $derived.by<Map<string, string>>(() => {
    const merged = new Map<string, string>(this.vaultReverseLookup);
    for (const [k, v] of this.exportBundle.tagMap.entries()) {
      merged.set(k, v);
    }
    if (this.leadSheetAnon) {
      for (const [k, v] of this.leadSheetAnon.tagMap.entries()) {
        merged.set(k, v);
      }
    }
    return merged;
  });

  tagForDetection(det: Detection): string {
    const custom = (det as ManualBoxDetection).customLabel?.trim();
    if (custom) return custom;
    return formatDetectionTag(det, this.detToEntity.get(det.id));
  }

  async initAiRedactor(): Promise<void> {
    if (typeof window === 'undefined') return;
    const worker = getNerWorker();
    const ortWasmPath = new URL('./vendor/ort/', window.location.href).toString();
    this.nerStatus = { ...this.nerStatus, loading: true };

    const pollId = window.setInterval(async () => {
      try {
        const st = await worker.getStatus();
        this.nerStatus = st;
      } catch {
        // Ignore transient poll errors
      }
    }, 600);

    try {
      const finalStatus = await worker.warmBackgroundStandardTier(ortWasmPath);
      this.nerStatus = finalStatus;
      if (finalStatus.activeTier === 'standard' && this.docs.length > 0) {
        void this.runOnnxNerOnCurrentDocs();
      }
    } catch {
      // Graceful fallback to deterministic rules
    } finally {
      window.clearInterval(pollId);
    }
  }

  async runOnnxNerOnCurrentDocs(): Promise<void> {
    if (this.nerStatus.activeTier !== 'standard') return;
    const pendingUnits = this.allUnits
      .filter((u) => u.kind === 'page' && u.text.trim().length > 0 && !this.extraNerMatchesByUnit.has(u.id))
      .sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
    if (pendingUnits.length === 0) return;

    const gen = ++this.nerScanGeneration;
    this.nerScanning = true;
    this.nerScanProgress = { completed: 0, total: pendingUnits.length };

    try {
      const worker = getNerWorker();
      for (let i = 0; i < pendingUnits.length; i++) {
        if (this.nerScanGeneration !== gen) return;
        const unit = pendingUnits[i];
        const res = await worker.inferUnits([{ id: unit.id, text: unit.text, page: unit.page }]);
        if (this.nerScanGeneration !== gen) return;

        const nextMap = new Map(this.extraNerMatchesByUnit);
        let addedAny = false;
        for (const r of res) {
          nextMap.set(r.unitId, r.matches);
          if (r.matches.length > 0) addedAny = true;
        }
        this.extraNerMatchesByUnit = nextMap;
        this.nerScanProgress = { completed: i + 1, total: pendingUnits.length };
        if (addedAny) {
          this.recomputeDetectionsAndEntities();
        }
      }
      if (this.nerScanGeneration === gen) {
        this.statusMessage = `Loaded ${this.docs.length} document(s) · ${this.detections.length} PII span(s) detected across ${this.entities.length} entities.`;
      }
    } catch {
      // Keep deterministic detections intact if worker inference fails
    } finally {
      if (this.nerScanGeneration === gen) {
        this.nerScanning = false;
        this.nerScanProgress = null;
      }
    }
  }

  applyQuickClientSeeds(): void {
    if (this.docs.length > 0) {
      this.recomputeDetectionsAndEntities();
      const seedHits = this.detections.filter(
        (d) => d.status !== 'rejected' && d.detectors.includes('client:seed'),
      ).length;
      if (this.manualSeeds.length > 0) {
        void this.appendEditLog({
          action: 'client_seed_applied',
          hitCount: seedHits,
          notes: `names=${this.manualSeeds.filter((s) => s.type === 'PERSON').length}, addresses_or_extra=${this.manualSeeds.filter((s) => s.type !== 'PERSON').length}`,
        });
      }
      this.statusMessage = `Updated redactions across ${this.docs.length} document(s).`;
    }
  }

  async refreshEditLogCount(): Promise<void> {
    this.editLogCount = await editLogStore.count();
  }

  async exportEditLogJson(): Promise<string> {
    const payload = await editLogStore.exportPayload();
    return JSON.stringify(payload, null, 2);
  }

  async clearEditLog(): Promise<void> {
    await editLogStore.clear();
    this.editLogCount = 0;
  }

  private docMetaForLog(docId?: string): {
    docAnonId?: string;
    docFormType?: string;
    pageCount?: number;
  } {
    if (!docId) return {};
    const doc = this.docs.find((d) => d.ingested.meta.id === docId);
    if (!doc) return { docAnonId: docId.slice(0, 12) };
    return {
      docAnonId: `doc_${doc.ingested.meta.sha256.slice(0, 8)}`,
      docFormType: classifyTaxDocument(doc.ingested),
      pageCount: doc.ingested.meta.pageCount,
    };
  }

  private async appendEditLog(
    partial: Omit<EditLogEvent, 'id' | 'timestamp' | 'sessionId' | 'aiModelTier'>,
  ): Promise<void> {
    await editLogStore.append({
      ...partial,
      sessionId: this.sessionId,
      aiModelTier: this.nerStatus.activeTier,
    });
    this.editLogCount = await editLogStore.count();
  }

  logManualBoxAdjustment(detId: string, mode: 'move' | 'resize', prevRect: Rect, nextRect: Rect): void {
    const dx = Math.abs(nextRect.x - prevRect.x) + Math.abs(nextRect.y - prevRect.y);
    const dw = Math.abs(nextRect.w - prevRect.w) + Math.abs(nextRect.h - prevRect.h);
    if (dx + dw < 1.5) return;
    const det = this.detections.find((d) => d.id === detId);
    if (!det) return;
    const doc = this.docs.find((d) => d.ingested.meta.id === det.docId);
    const unit = this.allUnits.find((u) => u.id === det.unitId);
    const pageIndex = unit?.page ?? 0;
    const pageSize = doc?.ingested.pageSizes[pageIndex];
    void this.appendEditLog({
      action: mode === 'move' ? 'manual_box_move' : 'manual_box_resize',
      ...this.docMetaForLog(det.docId),
      pageIndex,
      piiType: det.type,
      detectors: det.detectors,
      prevBoxPct: normalizeBoxToPagePct(prevRect, pageSize),
      boxPct: normalizeBoxToPagePct(nextRect, pageSize),
    });
  }

  commitDetectionCustomLabel(id: string, prevLabel: string, nextLabel: string): void {
    const cleanPrev = prevLabel.trim();
    const cleanNext = nextLabel.trim();
    if (!cleanNext || cleanPrev === cleanNext) return;
    const det = this.detections.find((d) => d.id === id);
    if (!det) return;
    const unit = this.allUnits.find((u) => u.id === det.unitId);
    void this.appendEditLog({
      action: 'relabel_box',
      ...this.docMetaForLog(det.docId),
      pageIndex: unit?.page,
      piiType: det.type,
      detectors: det.detectors,
      shape: det.text === '[MANUAL_REGION]' ? '[MANUAL_REGION]' : toCharShape(det.text),
      prevLabel: cleanPrev,
      newLabel: cleanNext,
    });
  }

  logExportAction(action: 'export_pdf' | 'export_text', fileCount: number): void {
    const forms = [...new Set(this.sourceDocs.map((d) => classifyTaxDocument(d.ingested)))];
    const activeDets = this.detections.filter((d) => d.status !== 'rejected').length;
    const rejectedDets = this.detections.filter((d) => d.status === 'rejected').length;
    const manualDets = this.detections.filter((d) => d.status !== 'rejected' && d.detector.startsWith('manual:')).length;
    void this.appendEditLog({
      action,
      docFormType: forms.join(', ') || undefined,
      hitCount: fileCount,
      notes: `active=${activeDets}, unredacted=${rejectedDets}, manual=${manualDets}`,
    });
  }

  recomputeDetectionsAndEntities(): void {
    const units = this.docs.flatMap((d) => d.ingested.units);
    // Preserve custom labels and manual/rejected status on existing auto detections by matching key
    const prevRejectedKeys = new Set(
      this.detections
        .filter((d) => d.status === 'rejected' && !d.detector.startsWith('manual:'))
        .map((d) => `${d.unitId}:${d.start}:${d.end}`),
    );
    const prevCustomLabels = new Map(
      this.detections
        .filter((d) => d.customLabel && !d.detector.startsWith('manual:'))
        .map((d) => [`${d.unitId}:${d.start}:${d.end}`, d.customLabel!]),
    );

    const autoDets: ManualBoxDetection[] = runDetectionEnsemble(units, {
      enablePropagation: true,
      paranoidMode: this.paranoidMode,
      seeds: this.allSeeds,
      extraMatchesByUnit: this.extraNerMatchesByUnit,
    }).map((d) => {
      const k = `${d.unitId}:${d.start}:${d.end}`;
      return {
        ...d,
        status: prevRejectedKeys.has(k) ? 'rejected' : d.status,
        customLabel: prevCustomLabels.get(k),
      };
    });

    // Preserve manual boxes, manual searches, AND barcode detections across re-runs
    const preservedDets = this.detections.filter(
      (d) =>
        (d.detector.startsWith('manual:') || d.detector.startsWith('barcode:')) &&
        this.docs.some((doc) => doc.ingested.meta.id === d.docId),
    );
    this.detections = [...autoDets, ...preservedDets];
    this.entities = buildEntitiesFromDetections(this.detections, units, this.vaultTagMap);
    if (!this.selectedDetectionId && this.detections.length > 0) {
      this.selectedDetectionId = this.detections[0].id;
    }
    void this.syncLeadSheetAndSaly();
  }

  refreshEntitiesOnly(): void {
    this.entities = buildEntitiesFromDetections(this.detections, this.allUnits, this.vaultTagMap);
    void this.syncLeadSheetAndSaly();
  }

  setParanoidMode(enabled: boolean): void {
    this.paranoidMode = enabled;
    this.recomputeDetectionsAndEntities();
  }

  async syncLeadSheetAndSaly(): Promise<void> {
    const lsDoc = this.leadSheetDoc;
    if (lsDoc) {
      try {
        const lsDets = this.detections.filter((d) => d.docId === lsDoc.ingested.meta.id);
        this.leadSheetAnon = await anonymizeLeadSheetXlsx(lsDoc.rawBytes, {
          taxYear: this.taxYear,
          allowStripMacros: this.allowStripMacros,
          seeds: this.vaultSeeds,
          vaultTagMap: this.vaultTagMap,
          existingEntities: this.entities,
          existingTagMap: this.exportBundle.tagMap,
          preIngested: lsDoc.ingested,
          overrideDetections: lsDets,
        });
      } catch (err) {
        this.leadSheetAnon = null;
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.warnings.includes(msg)) this.warnings = [...this.warnings, msg];
      }
    } else {
      this.leadSheetAnon = null;
    }

    if (this.priorYearXlsxBytes || this.vaultEntitiesList.length > 0 || lsDoc) {
      try {
        this.salyReport = await analyzeSalyRollover({
          priorYearXlsxBytes: this.priorYearXlsxBytes ?? undefined,
          currentLeadSheetBytes: lsDoc?.rawBytes,
          vaultEntities: this.vaultEntitiesList.map((ve) => ({
            tag: ve.tag,
            role: ve.role,
            displayName: ve.displayName,
          })),
          vaultSeeds: this.vaultSeeds,
          vaultTagMap: this.vaultTagMap,
          currentDocs: this.sourceDocs.map((d) => d.ingested),
          currentEntities: this.entities,
        });
      } catch {
        this.salyReport = null;
      }
    } else {
      this.salyReport = null;
    }
  }

  private async yieldPaint(): Promise<void> {
    if (typeof requestAnimationFrame === 'function') {
      await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    }
  }

  async ingestFiles(files: Array<{ fileName: string; bytes: Uint8Array; password?: string }>): Promise<void> {
    if (files.length === 0) return;
    this.busy = true;
    const total = files.length;
    const newBarcodeDets: ManualBoxDetection[] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const lower = f.fileName.toLowerCase();
        const sourceCount = this.docs.filter((d) => d.ingested.meta.kind !== 'xlsx').length + 1;
        const stage = lower.endsWith('.pdf')
          ? 'Extracting PDF text & layout'
          : /\.(?:png|jpe?g|webp)$/i.test(lower)
            ? 'Running local OCR on scan'
            : 'Parsing .xlsx workbook';
        this.ingestProgress = { current: i + 1, total, fileName: f.fileName, stage };
        this.statusMessage = `Processing (${i + 1}/${total}): ${f.fileName} — ${stage}…`;
        await this.yieldPaint();

        if (lower.endsWith('.pdf')) {
          try {
            const ingested = await ingestPdfBytes(f.bytes, {
              fileName: f.fileName,
              label: `Document ${sourceCount}`,
              password: f.password,
            });
            this.docs = [...this.docs, { ingested, rawBytes: f.bytes, password: f.password }];
            for (const w of ingested.ocrWarnings) {
              if (!this.warnings.includes(w)) this.warnings = [...this.warnings, w];
            }
            if (ingested.barcodeRegions?.length) {
              for (const bc of ingested.barcodeRegions) {
                const pageUnit = ingested.units.find((u) => u.kind === 'page' && u.page === bc.page);
                if (pageUnit) {
                  newBarcodeDets.push(...barcodeRegionsToDetections([bc], ingested.meta.id, pageUnit.id));
                }
              }
            }
          } catch (err) {
            if (err instanceof PdfPasswordRequiredError) {
              this.pendingPasswordFile = { fileName: f.fileName, bytes: f.bytes, reason: err.reason };
              this.statusMessage = `Password required for ${f.fileName}`;
              return;
            }
            throw err;
          }
        } else if (/\.(?:png|jpe?g|webp)$/i.test(lower)) {
          const ingested = await ingestImageBytes(f.bytes, {
            fileName: f.fileName,
            label: `Scan ${sourceCount}`,
          });
          this.docs = [...this.docs, { ingested, rawBytes: f.bytes }];
          for (const w of ingested.ocrWarnings) {
            if (!this.warnings.includes(w)) this.warnings = [...this.warnings, w];
          }
        } else if (/\.(?:xlsx|xlsm)$/i.test(lower)) {
          const ingested = await ingestLeadSheetXlsx(f.bytes, {
            fileName: f.fileName,
            allowStripMacros: this.allowStripMacros,
          });
          // Replace any previously loaded current-year lead sheet cleanly
          const withoutPrevXlsx = this.docs.filter((d) => d.ingested.meta.kind !== 'xlsx');
          this.docs = [...withoutPrevXlsx, { ingested, rawBytes: f.bytes }];
        }
      }

      if (newBarcodeDets.length > 0) {
        this.detections = [...this.detections, ...newBarcodeDets];
      }

      if (!this.selectedDocId && this.docs.length > 0) {
        this.selectedDocId = this.docs[0].ingested.meta.id;
        this.selectedPage = 0;
      }

      this.ingestProgress = {
        current: total,
        total,
        fileName: `${this.docs.length} file(s)`,
        stage: 'Scanning for sensitive info',
      };
      this.statusMessage = `Scanning ${this.docs.length} document(s) for sensitive info…`;
      await this.yieldPaint();

      // Run Layer 1+2 deterministic detection immediately (< 0.2s) so the UI is interactive right away
      this.recomputeDetectionsAndEntities();

      // Stream Layer 3 ONNX NER asynchronously page-by-page (Page 1 first) without blocking the UI
      if (this.nerStatus.activeTier === 'standard') {
        void this.runOnnxNerOnCurrentDocs();
      }
      const vStatus = await defaultVault.getStatus().catch(() => ({ unlocked: false }));
      if (vStatus.unlocked) {
        this.crossClientAlerts = await defaultVault
          .checkCrossClientLeaks(this.activeClientId, this.allUnits)
          .catch(() => []);
      }
      this.statusMessage = `Loaded ${this.docs.length} document(s) · ${this.detections.length} PII span(s) detected across ${this.entities.length} entities.`;
    } catch (err) {
      this.statusMessage = `Ingest error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.ingestProgress = null;
      this.busy = false;
    }
  }

  async loadPriorYearLeadSheet(bytes: Uint8Array, fileName: string): Promise<void> {
    this.priorYearXlsxBytes = bytes;
    this.priorYearFileName = fileName;
    await this.syncLeadSheetAndSaly();
    this.statusMessage = `Loaded prior-year SALY workbook "${fileName}" for missing-document comparison.`;
  }

  removeDocument(docId: string): void {
    this.nerScanGeneration++;
    this.nerScanning = false;
    this.nerScanProgress = null;
    this.docs = this.docs.filter((d) => d.ingested.meta.id !== docId);
    this.detections = this.detections.filter((d) => d.docId !== docId);
    if (this.selectedDocId === docId) {
      this.selectedDocId = this.docs[0]?.ingested.meta.id ?? null;
      this.selectedPage = 0;
    }
    this.recomputeDetectionsAndEntities();
  }

  async submitPendingPassword(password: string): Promise<void> {
    const pending = this.pendingPasswordFile;
    if (!pending) return;
    this.pendingPasswordFile = null;
    await this.ingestFiles([{ fileName: pending.fileName, bytes: pending.bytes, password }]);
  }

  async loadSyntheticDemo(includeLeadSheet = true): Promise<void> {
    this.clearSession();
    this.busy = true;
    this.statusMessage = 'Generating synthetic US W-2, Form 1040, French Avis, and XLSX Lead Sheet locally...';
    try {
      const packet = await generateSyntheticDemoPacket();
      const files = [...packet];
      if (includeLeadSheet) {
        const xlsxBytes = await generateSyntheticLeadSheetXlsx();
        files.push({ fileName: 'sample_leadsheet_2025.xlsx', bytes: xlsxBytes });
      }
      await this.ingestFiles(files);
      this.activeTab = 'review';
    } finally {
      this.busy = false;
    }
  }

  async loadFrenchSyntheticDemo(): Promise<void> {
    this.clearSession();
    this.busy = true;
    this.statusMessage = 'Generating 4-document French synthetic corpus (Avis, 2042, Bulletin de paie, RIB)...';
    try {
      const fr = await generateSyntheticFrenchPacket(this.taxYear);
      await this.ingestFiles(fr.files);
      this.activeTab = 'review';
    } finally {
      this.busy = false;
    }
  }

  updateStatus(id: string, status: DetectionStatus, scope: StatusScope = 'one'): void {
    const target = this.detections.find((d) => d.id === id);
    const beforeStatuses = new Map(this.detections.map((d) => [d.id, d.status]));
    this.detections = setDetectionStatus(this.detections, id, status, scope);

    if (target) {
      const changedCount = this.detections.filter((d) => beforeStatuses.get(d.id) !== d.status).length;
      if (changedCount > 0) {
        const unit = this.allUnits.find((u) => u.id === target.unitId);
        const doc = this.docs.find((d) => d.ingested.meta.id === target.docId);
        const pageIndex = unit?.page ?? 0;
        const unitDets = this.detections.filter((d) => d.unitId === target.unitId);
        const rect =
          target.manualRect ??
          (unit && target.end > target.start ? rectsForSpan(unit, target.start, target.end)[0] : undefined);
        const shape = target.text === '[MANUAL_REGION]' ? '[MANUAL_REGION]' : toCharShape(target.text);
        const action: EditLogAction =
          status === 'rejected'
            ? scope === 'one'
              ? 'unredact_one'
              : scope === 'value'
                ? 'unredact_all_value'
                : 'unredact_all_type'
            : 'rehide_one';

        const isFp = status === 'rejected';
        const rawFp = isFp && isSafeToLogAsFalsePositive(target.text) ? target.text.trim() : undefined;
        const marker = isFp
          ? rawFp
            ? `<UNREDACTED text=${JSON.stringify(rawFp)}>`
            : `<UNREDACTED shape="${shape}">`
          : `<REHIDDEN shape="${shape}" len=${target.text.length}>`;

        void this.appendEditLog({
          action,
          ...this.docMetaForLog(target.docId),
          pageIndex,
          piiType: target.type,
          detectors: target.detectors,
          score: Math.round(target.score * 100) / 100,
          shape,
          charLen: target.text.length,
          wordCount: target.text.trim().split(/\s+/).filter(Boolean).length,
          rawFalsePositive: rawFp,
          sanitizedContext: buildSanitizedContextSnippet(
            unit,
            target.start,
            target.end,
            unitDets,
            (d) => this.tagForDetection(d),
            marker,
          ),
          boxPct: normalizeBoxToPagePct(rect, doc?.ingested.pageSizes[pageIndex]),
          hitCount: changedCount,
        });
      }
    }

    this.refreshEntitiesOnly();
  }

  drawManualBox(pageIndex: number, box: Rect, type: PiiType = 'ID_OTHER', customLabel = '[[REDACTED]]'): ManualBoxDetection | null {
    const doc = this.selectedDoc;
    if (!doc) return null;
    const pageUnit = doc.ingested.units.find((u) => u.kind === 'page' && u.page === pageIndex);
    if (!pageUnit) return null;
    const det = createManualBoxDetection(pageUnit, box, type, customLabel);
    this.detections = [...this.detections, det];
    this.selectedDetectionId = det.id;
    this.refreshEntitiesOnly();

    const isRegion = det.text === '[MANUAL_REGION]';
    const shape = isRegion ? '[MANUAL_REGION]' : toCharShape(det.text);
    const unitDets = this.detections.filter((d) => d.unitId === pageUnit.id && d.id !== det.id);
    void this.appendEditLog({
      action: 'manual_box_draw',
      ...this.docMetaForLog(doc.ingested.meta.id),
      pageIndex,
      piiType: det.type,
      detectors: det.detectors,
      shape,
      charLen: isRegion ? 0 : det.text.length,
      wordCount: isRegion ? 0 : det.text.trim().split(/\s+/).filter(Boolean).length,
      sanitizedContext: isRegion
        ? undefined
        : buildSanitizedContextSnippet(
            pageUnit,
            det.start,
            det.end,
            unitDets,
            (d) => this.tagForDetection(d),
            `<MISSED shape="${shape}" len=${det.text.length}>`,
          ),
      boxPct: normalizeBoxToPagePct(box, doc.ingested.pageSizes[pageIndex]),
      newLabel: customLabel,
      hitCount: 1,
    });

    return det;
  }

  updateDetectionCustomLabel(id: string, customLabel: string): void {
    const trimmed = customLabel.trim();
    this.detections = this.detections.map((d) =>
      d.id === id ? { ...d, customLabel: trimmed || undefined } : d,
    );
    this.refreshEntitiesOnly();
  }

  updateManualBoxRect(id: string, rect: Rect): void {
    this.detections = this.detections.map((d) =>
      d.id === id ? { ...d, manualRect: rect } : d,
    );
  }

  removeDetection(id: string): void {
    const target = this.detections.find((d) => d.id === id);
    if (!target) return;
    if (target.detector.startsWith('manual:')) {
      const unit = this.allUnits.find((u) => u.id === target.unitId);
      const doc = this.docs.find((d) => d.ingested.meta.id === target.docId);
      const pageIndex = unit?.page ?? 0;
      void this.appendEditLog({
        action: 'delete_manual_box',
        ...this.docMetaForLog(target.docId),
        pageIndex,
        piiType: target.type,
        detectors: target.detectors,
        shape: target.text === '[MANUAL_REGION]' ? '[MANUAL_REGION]' : toCharShape(target.text),
        boxPct: normalizeBoxToPagePct(target.manualRect, doc?.ingested.pageSizes[pageIndex]),
      });
      this.detections = this.detections.filter((d) => d.id !== id);
      if (this.selectedDetectionId === id) {
        this.selectedDetectionId = null;
      }
      this.refreshEntitiesOnly();
    } else {
      this.updateStatus(id, 'rejected', 'one');
      if (this.selectedDetectionId === id) {
        this.selectedDetectionId = null;
      }
    }
  }

  searchAndRedactAll(query: string, type: PiiType): number {
    const prevIds = new Set(this.detections.map((d) => d.id));
    const { detections, addedCount } = addSearchRedactions(this.allUnits, this.detections, query, type);
    this.detections = detections;
    if (addedCount > 0) {
      this.refreshEntitiesOnly();
      const addedDets = detections.filter((d) => !prevIds.has(d.id));
      const shape = toCharShape(query);
      const contexts: string[] = [];
      for (const ad of addedDets.slice(0, 3)) {
        const unit = this.allUnits.find((u) => u.id === ad.unitId);
        const unitDets = this.detections.filter((d) => d.unitId === ad.unitId && d.id !== ad.id);
        const snippet = buildSanitizedContextSnippet(
          unit,
          ad.start,
          ad.end,
          unitDets,
          (d) => this.tagForDetection(d),
          `<MISSED shape="${shape}" len=${query.trim().length}>`,
        );
        if (snippet) contexts.push(snippet);
      }
      const firstDocId = addedDets[0]?.docId;
      void this.appendEditLog({
        action: 'search_redact_all',
        ...this.docMetaForLog(firstDocId),
        piiType: type,
        detectors: ['manual:search'],
        shape,
        charLen: query.trim().length,
        wordCount: query.trim().split(/\s+/).filter(Boolean).length,
        sanitizedContexts: contexts.length > 0 ? contexts : undefined,
        hitCount: addedCount,
      });
    }
    this.statusMessage =
      addedCount > 0 ? `Added ${addedCount} redaction(s) for "${query}".` : `No new unredacted matches for "${query}".`;
    return addedCount;
  }

  setEntityRole(entityId: string, role: Role): void {
    this.entities = assignEntityRole(this.entities, entityId, role);
    void this.syncLeadSheetAndSaly();
  }

  mergeTwoEntities(targetId: string, sourceId: string): void {
    this.entities = mergeEntities(this.entities, targetId, sourceId);
    void this.syncLeadSheetAndSaly();
  }

  splitFromEntity(entityId: string, detectionId: string): void {
    this.entities = splitDetectionOutOfEntity(this.entities, entityId, detectionId, this.detections);
    void this.syncLeadSheetAndSaly();
  }

  selectNextDetection(delta: 1 | -1): void {
    if (this.detections.length === 0) return;
    const idx = this.detections.findIndex((d) => d.id === this.selectedDetectionId);
    const nextIdx = idx < 0 ? 0 : (idx + delta + this.detections.length) % this.detections.length;
    const det = this.detections[nextIdx];
    this.selectedDetectionId = det.id;
    this.selectedDocId = det.docId;
    const unit = this.allUnits.find((u) => u.id === det.unitId);
    if (unit?.page !== undefined) {
      this.selectedPage = unit.page;
    }
  }

  locateIssueInDocs(text: string, type?: PiiType): WarningIssueLocation | null {
    const clean = text.trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const digitsOnly = clean.replace(/\D/g, '');
    const docById = new Map(this.sourceDocs.map((d) => [d.ingested.meta.id, d]));
    const unitById = new Map(this.sourceDocs.flatMap((d) => d.ingested.units.map((u) => [u.id, u])));

    const rectForDetection = (det: ManualBoxDetection, unit?: TextUnit): Rect | undefined => {
      if (det.manualRect) return det.manualRect;
      if (!unit) return undefined;
      if (unit.kind === 'form') return unit.tokens[0]?.bbox;
      return rectsForSpan(unit, det.start, det.end)[0];
    };

    const matchesDetText = (det: ManualBoxDetection): boolean => {
      const dt = det.text.trim().toLowerCase();
      if (dt === lower) return true;
      if (digitsOnly.length >= 6 && dt.replace(/\D/g, '') === digitsOnly) return true;
      return false;
    };

    // 1. Prefer an existing un-redacted (`status === 'rejected'`) detection on a page unit (then form unit)
    const rejectedMatches = this.detections
      .filter((d) => d.status === 'rejected' && docById.has(d.docId) && matchesDetText(d))
      .sort((a, b) => {
        const typeA = type && a.type === type ? 0 : 1;
        const typeB = type && b.type === type ? 0 : 1;
        if (typeA !== typeB) return typeA - typeB;
        const kindA = unitById.get(a.unitId)?.kind === 'page' ? 0 : 1;
        const kindB = unitById.get(b.unitId)?.kind === 'page' ? 0 : 1;
        return kindA - kindB;
      });

    if (rejectedMatches.length > 0) {
      const det = rejectedMatches[0];
      const doc = docById.get(det.docId)!;
      const unit = unitById.get(det.unitId);
      return {
        docId: det.docId,
        docName: doc.ingested.meta.fileName,
        pageIndex: unit?.page ?? 0,
        detectionId: det.id,
        rect: rectForDetection(det, unit),
      };
    }

    // 2. Fall back to searching raw source document text (exact or spaced-digit match)
    const exactRe = new RegExp(escapeRegExp(clean), 'i');
    const spacedDigitRe =
      digitsOnly.length >= 7 ? new RegExp(`(?<!\\d)${digitsOnly.split('').join('[\\s.-]*')}(?!\\d)`) : null;

    for (const doc of this.sourceDocs) {
      const orderedUnits = [
        ...doc.ingested.units.filter((u) => u.kind === 'page'),
        ...doc.ingested.units.filter((u) => u.kind === 'form'),
      ];
      for (const unit of orderedUnits) {
        const m = exactRe.exec(unit.text) ?? (spacedDigitRe ? spacedDigitRe.exec(unit.text) : null);
        if (!m) continue;
        const start = m.index;
        const end = start + m[0].length;
        // Skip spans already covered by an accepted detection on this unit
        const covered = this.detections.some(
          (d) => d.unitId === unit.id && d.status !== 'rejected' && d.start <= start && d.end >= end,
        );
        if (covered) continue;
        const rect =
          unit.kind === 'form' ? unit.tokens[0]?.bbox : rectsForSpan(unit, start, end)[0];
        return {
          docId: doc.ingested.meta.id,
          docName: doc.ingested.meta.fileName,
          pageIndex: unit.page ?? 0,
          rect,
        };
      }
    }

    return null;
  }

  jumpToWarningIssue(text: string, type?: PiiType): void {
    const loc = this.locateIssueInDocs(text, type);
    this.activeTab = 'review';
    this.reviewSubView = 'viewer';
    if (!loc) return;
    this.selectedDocId = loc.docId;
    this.selectedPage = loc.pageIndex;
    this.selectedDetectionId = loc.detectionId ?? null;
    this.highlightedIssue = {
      docId: loc.docId,
      pageIndex: loc.pageIndex,
      rect: loc.rect,
      detectionId: loc.detectionId,
      text,
      type,
      seq: Date.now(),
    };
  }

  rehideDetectionAndCoLocatedTwins(id: string): void {
    const target = this.detections.find((d) => d.id === id);
    if (!target) return;
    const unitById = new Map(this.allUnits.map((u) => [u.id, u]));
    const targetPage = unitById.get(target.unitId)?.page;
    const targetNorm = target.text.trim().toLowerCase();

    // Re-hide target + any co-located AcroForm/page twin on the same page with the exact same text
    this.updateStatus(id, 'accepted', 'one');
    for (const other of this.detections) {
      if (other.id === id || other.status !== 'rejected' || other.docId !== target.docId) continue;
      if (unitById.get(other.unitId)?.page !== targetPage) continue;
      if (other.text.trim().toLowerCase() === targetNorm) {
        this.updateStatus(other.id, 'accepted', 'one');
      }
    }
    if (this.highlightedIssue?.detectionId === id || this.highlightedIssue?.text.trim().toLowerCase() === targetNorm) {
      this.highlightedIssue = null;
    }
  }

  clearSession(): void {
    this.nerScanGeneration++;
    this.nerScanning = false;
    this.nerScanProgress = null;
    this.docs = [];
    this.selectedDocId = null;
    this.selectedPage = 0;
    this.detections = [];
    this.entities = [];
    this.extraNerMatchesByUnit = new Map();
    this.selectedDetectionId = null;
    this.highlightedIssue = null;
    this.quickClientNames = '';
    this.quickAddresses = '';
    this.quickExtraWords = '';
    this.leadSheetAnon = null;
    this.priorYearXlsxBytes = null;
    this.priorYearFileName = '';
    this.salyReport = null;
    this.pendingPasswordFile = null;
    this.warnings = [];
    this.crossClientAlerts = [];
    this.statusMessage = 'Session cleared from memory.';
  }
}

export const session = new LetaxSessionState();
