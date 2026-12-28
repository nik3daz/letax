import {
  buildDetectionToEntityMap,
  buildEntitiesFromDetections,
  formatDetectionTag,
  type SessionEntity,
} from '../anonymize/entities';
import { buildAnonymizedExport, type AnonymizedExportBundle } from '../anonymize/exporter';
import type { Detection, DetectionStatus, Match, PiiType, Rect, Role, TextUnit } from '../core/types';
import { runDetectionEnsemble } from '../detect/ensemble';
import type { NerTierStatus } from '../detect/ner';
import type { SeedPiiEntry } from '../detect/propagate';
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
  extraNerMatchesByUnit = $state<Map<string, Match[]>>(new Map());

  docs = $state<LoadedSessionDoc[]>([]);
  selectedDocId = $state<string | null>(null);
  selectedPage = $state<number>(0);
  zoom = $state<number>(1.15);
  showDebugTokens = $state<boolean>(false);

  detections = $state<ManualBoxDetection[]>([]);
  entities = $state<SessionEntity[]>([]);
  selectedDetectionId = $state<string | null>(null);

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
        await this.runOnnxNerOnCurrentDocs();
      }
    } catch {
      // Graceful fallback to deterministic rules
    } finally {
      window.clearInterval(pollId);
    }
  }

  async runOnnxNerOnCurrentDocs(): Promise<void> {
    if (this.nerStatus.activeTier !== 'standard') return;
    const pageUnits = this.allUnits.filter(
      (u) => u.kind === 'page' && u.text.trim().length > 0 && !this.extraNerMatchesByUnit.has(u.id),
    );
    if (pageUnits.length === 0) return;

    this.nerScanning = true;
    try {
      const worker = getNerWorker();
      const res = await worker.inferUnits(pageUnits.map((u) => ({ id: u.id, text: u.text })));
      const nextMap = new Map(this.extraNerMatchesByUnit);
      for (const r of res) {
        nextMap.set(r.unitId, r.matches);
      }
      this.extraNerMatchesByUnit = nextMap;
      this.recomputeDetectionsAndEntities();
    } catch {
      // Keep deterministic detections intact if worker inference fails
    } finally {
      this.nerScanning = false;
    }
  }

  applyQuickClientSeeds(): void {
    if (this.docs.length > 0) {
      this.recomputeDetectionsAndEntities();
      this.statusMessage = `Updated redactions across ${this.docs.length} document(s).`;
    }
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
        stage:
          this.nerStatus.activeTier === 'standard'
            ? 'Running local AI privacy check'
            : 'Scanning for sensitive info',
      };
      this.statusMessage =
        this.nerStatus.activeTier === 'standard'
          ? `Running local AI privacy scan on ${this.docs.length} document(s)…`
          : `Scanning ${this.docs.length} document(s) for sensitive info…`;
      await this.yieldPaint();

      if (this.nerStatus.activeTier === 'standard') {
        await this.runOnnxNerOnCurrentDocs();
      } else {
        this.recomputeDetectionsAndEntities();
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
    this.detections = setDetectionStatus(this.detections, id, status, scope);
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
      this.detections = this.detections.filter((d) => d.id !== id);
    } else {
      this.detections = setDetectionStatus(this.detections, id, 'rejected', 'one');
    }
    if (this.selectedDetectionId === id) {
      this.selectedDetectionId = null;
    }
    this.refreshEntitiesOnly();
  }

  searchAndRedactAll(query: string, type: PiiType): number {
    const { detections, addedCount } = addSearchRedactions(this.allUnits, this.detections, query, type);
    this.detections = detections;
    if (addedCount > 0) this.refreshEntitiesOnly();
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

  clearSession(): void {
    this.docs = [];
    this.selectedDocId = null;
    this.selectedPage = 0;
    this.detections = [];
    this.entities = [];
    this.extraNerMatchesByUnit = new Map();
    this.selectedDetectionId = null;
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
