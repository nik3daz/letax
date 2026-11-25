import {
  buildDetectionToEntityMap,
  buildEntitiesFromDetections,
  formatDetectionTag,
  type SessionEntity,
} from '../anonymize/entities';
import { buildAnonymizedExport, type AnonymizedExportBundle } from '../anonymize/exporter';
import { verifyAnonymizedText, type TextVerificationReport } from '../verify/text-gate';
import { defaultVault } from '../vault/service';
import type { Detection, DetectionStatus, PiiType, Rect, Role, TextUnit } from '../core/types';
import { runDetectionEnsemble } from '../detect/ensemble';
import type { SeedPiiEntry } from '../detect/propagate';
import { ingestImageBytes } from '../ingest/image';
import { ingestPdfBytes } from '../ingest/pdf';
import { generateSyntheticDemoPacket } from '../ingest/synthetic-demo';
import { PdfPasswordRequiredError, type IngestedDocument } from '../ingest/types';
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

export type ActiveTab = 'review' | 'entities' | 'export' | 'reidentify' | 'leadsheet' | 'vault';

class LetaxSessionState {
  activeTab = $state<ActiveTab>('review');
  preparerName = $state<string>('Preparer 1');
  taxYear = $state<number>(2025);
  includePreamble = $state<boolean>(true);
  customPreamble = $state<string>('');
  generalizeDobs = $state<boolean>(true);
  generalizeAddresses = $state<boolean>(true);
  roundAmounts = $state<boolean>(false);

  docs = $state<LoadedSessionDoc[]>([]);
  selectedDocId = $state<string | null>(null);
  selectedPage = $state<number>(0);
  zoom = $state<number>(1.15);
  showDebugTokens = $state<boolean>(false);

  detections = $state<ManualBoxDetection[]>([]);
  entities = $state<SessionEntity[]>([]);
  selectedDetectionId = $state<string | null>(null);

  busy = $state<boolean>(false);
  statusMessage = $state<string>('Drop US or French tax PDFs / images, or click Load Synthetic Demo.');
  warnings = $state<string[]>([]);

  // Password prompt state when a PDF requires decryption
  pendingPasswordFile = $state<{ fileName: string; bytes: Uint8Array; reason: 'required' | 'incorrect' } | null>(null);

  // Vault seed hook (populated when a Vault client is active in M5a)
  vaultSeeds = $state<SeedPiiEntry[]>([]);
  vaultTagMap = $state<Map<string, { role: Role; tag: string; displayName: string }>>(new Map());
  vaultReverseLookup = $state<Map<string, string>>(new Map());
  activeClientId = $state<string | null>(null);
  activeClientLabel = $state<string>('Unassigned Session');
  crossClientAlerts = $state<string[]>([]);
  onExportAuditHook: ((files: Array<{ name: string; sha256: string }>, tagsUsed: string[]) => Promise<void>) | null = null;
  onReidentAuditHook: ((inputSha256: string, outputSha256: string, unknownTags: string[]) => Promise<void>) | null = null;

  allUnits = $derived<TextUnit[]>(this.docs.flatMap((d) => d.ingested.units));

  selectedDoc = $derived<LoadedSessionDoc | undefined>(
    this.docs.find((d) => d.ingested.meta.id === this.selectedDocId) ?? this.docs[0],
  );

  detToEntity = $derived<Map<string, SessionEntity>>(buildDetectionToEntityMap(this.entities));

  exportBundle = $derived<AnonymizedExportBundle>(
    buildAnonymizedExport(
      this.docs.map((d) => d.ingested),
      this.detections,
      this.entities,
      {
        taxYear: this.taxYear,
        includePreamble: this.includePreamble,
        customPreamble: this.customPreamble || undefined,
        generalizeDobs: this.generalizeDobs,
        generalizeAddresses: this.generalizeAddresses,
        roundAmounts: this.roundAmounts,
      },
    ),
  );

  verificationReport = $derived<TextVerificationReport>(
    verifyAnonymizedText(
      this.exportBundle.markdown,
      this.detections,
      this.vaultSeeds.map((s) => s.value),
    ),
  );

  combinedTagMap = $derived.by<Map<string, string>>(() => {
    const merged = new Map<string, string>(this.vaultReverseLookup);
    for (const [k, v] of this.exportBundle.tagMap.entries()) {
      merged.set(k, v);
    }
    return merged;
  });

  tagForDetection(det: Detection): string {
    return formatDetectionTag(det, this.detToEntity.get(det.id));
  }

  recomputeDetectionsAndEntities(): void {
    const units = this.docs.flatMap((d) => d.ingested.units);
    const autoDets = runDetectionEnsemble(units, {
      enablePropagation: true,
      seeds: this.vaultSeeds,
    });
    // Preserve any user manual detections across re-runs
    const manualDets = this.detections.filter((d) => d.detector.startsWith('manual:'));
    this.detections = [...autoDets, ...manualDets];
    this.entities = buildEntitiesFromDetections(this.detections, units, this.vaultTagMap);
    if (!this.selectedDetectionId && this.detections.length > 0) {
      this.selectedDetectionId = this.detections[0].id;
    }
  }

  refreshEntitiesOnly(): void {
    this.entities = buildEntitiesFromDetections(this.detections, this.allUnits, this.vaultTagMap);
  }

  async ingestFiles(files: Array<{ fileName: string; bytes: Uint8Array; password?: string }>): Promise<void> {
    this.busy = true;
    try {
      for (const f of files) {
        const lower = f.fileName.toLowerCase();
        const docNumber = this.docs.length + 1;
        if (lower.endsWith('.pdf')) {
          try {
            const ingested = await ingestPdfBytes(f.bytes, {
              fileName: f.fileName,
              label: `Document ${docNumber}`,
              password: f.password,
            });
            this.docs = [...this.docs, { ingested, rawBytes: f.bytes, password: f.password }];
            for (const w of ingested.ocrWarnings) {
              if (!this.warnings.includes(w)) this.warnings = [...this.warnings, w];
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
            label: `Scan ${docNumber}`,
          });
          this.docs = [...this.docs, { ingested, rawBytes: f.bytes }];
          for (const w of ingested.ocrWarnings) {
            if (!this.warnings.includes(w)) this.warnings = [...this.warnings, w];
          }
        }
      }

      if (!this.selectedDocId && this.docs.length > 0) {
        this.selectedDocId = this.docs[0].ingested.meta.id;
        this.selectedPage = 0;
      }

      this.recomputeDetectionsAndEntities();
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
      this.busy = false;
    }
  }

  async submitPendingPassword(password: string): Promise<void> {
    const pending = this.pendingPasswordFile;
    if (!pending) return;
    this.pendingPasswordFile = null;
    await this.ingestFiles([{ fileName: pending.fileName, bytes: pending.bytes, password }]);
  }

  async loadSyntheticDemo(): Promise<void> {
    this.clearSession();
    this.busy = true;
    this.statusMessage = 'Generating synthetic US W-2, Form 1040, and French Avis PDFs locally...';
    try {
      const packet = await generateSyntheticDemoPacket();
      await this.ingestFiles(packet);
    } finally {
      this.busy = false;
    }
  }

  updateStatus(id: string, status: DetectionStatus, scope: StatusScope = 'one'): void {
    this.detections = setDetectionStatus(this.detections, id, status, scope);
    this.refreshEntitiesOnly();
  }

  drawManualBox(pageIndex: number, box: Rect, type: PiiType): void {
    const doc = this.selectedDoc;
    if (!doc) return;
    const pageUnit = doc.ingested.units.find((u) => u.kind === 'page' && u.page === pageIndex);
    if (!pageUnit) return;
    const det = createManualBoxDetection(pageUnit, box, type);
    this.detections = [...this.detections, det];
    this.selectedDetectionId = det.id;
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
  }

  mergeTwoEntities(targetId: string, sourceId: string): void {
    this.entities = mergeEntities(this.entities, targetId, sourceId);
  }

  splitFromEntity(entityId: string, detectionId: string): void {
    this.entities = splitDetectionOutOfEntity(this.entities, entityId, detectionId, this.detections);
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
    this.selectedDetectionId = null;
    this.pendingPasswordFile = null;
    this.warnings = [];
    this.crossClientAlerts = [];
    this.statusMessage = 'Session cleared from memory.';
  }
}

export const session = new LetaxSessionState();
