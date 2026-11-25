import {
  buildDetectionToEntityMap,
  canonicalEntityValueKey,
  formatDetectionTag,
  type SessionEntity,
} from '../anonymize/entities';
import type { Detection, PiiType, Role, TextUnit } from '../core/types';
import { escapeRegExp, uid } from '../core/util';
import { HARD_ID_TYPES } from '../detect/amounts';
import { generateVariants, type SeedPiiEntry } from '../detect/propagate';
import type { IngestedDocument } from '../ingest/types';
import {
  decryptJson,
  deriveVaultKey,
  encryptJson,
  randomSaltHex,
  VaultAuthError,
  type EncryptedBlob,
} from './crypto';
import {
  LetaxVaultDb,
  type ClientJurisdiction,
  type EntitySecretPayload,
  type PiiSecretPayload,
  type VaultClientRow,
  type VaultExportAuditRow,
  type VaultMode,
  type VaultReidentAuditRow,
} from './db';

const CANARY_MAGIC = 'letax-vault-canary-ok';
const APP_VERSION = '0.1.0';

export interface DecryptedVaultEntity {
  id: string;
  clientId: string;
  role: Role;
  roleIndex?: number;
  tag: string;
  primaryType: PiiType;
  displayName: string;
  updatedBy: string;
  updatedAt: number;
}

export interface DecryptedVaultPiiItem extends PiiSecretPayload {
  id: string;
  clientId: string;
  entityId: string;
  type: PiiType;
  tag: string;
  firstSeen: number;
  lastSeen: number;
  confirmedBy: 'user' | 'auto';
  recordedBy: string;
}

export interface LoadedClientVaultContext {
  client: VaultClientRow;
  entities: DecryptedVaultEntity[];
  piiItems: DecryptedVaultPiiItem[];
  seeds: SeedPiiEntry[];
  tagMap: Map<string, { role: Role; tag: string; displayName: string }>;
  reverseLookup: Map<string, string>;
}

export interface VaultBackupEnvelope {
  format: 'letaxvault-v1';
  exportedAt: number;
  exportedBy: string;
  saltHex: string;
  payload: EncryptedBlob;
}

interface BackupCleartextDump {
  clients: VaultClientRow[];
  entities: DecryptedVaultEntity[];
  piiItems: DecryptedVaultPiiItem[];
  exports: VaultExportAuditRow[];
  reidents: VaultReidentAuditRow[];
}

export class VaultService {
  readonly db: LetaxVaultDb;
  private sessionKey: CryptoKey | null = null;
  private mode: VaultMode | null = null;

  constructor(dbName = 'letax_vault_v1') {
    this.db = new LetaxVaultDb(dbName);
  }

  async getStatus(): Promise<{ initialized: boolean; mode: VaultMode | null; unlocked: boolean }> {
    const cfg = await this.db.meta.get('config');
    if (!cfg) {
      return { initialized: false, mode: null, unlocked: false };
    }
    this.mode = cfg.mode;
    const unlocked = cfg.mode === 'unencrypted' || this.sessionKey !== null;
    return { initialized: true, mode: cfg.mode, unlocked };
  }

  private requestPersistentStorage(): void {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => undefined);
    }
  }

  async initializeEncrypted(passphrase: string): Promise<void> {
    const existing = await this.db.meta.get('config');
    if (existing) throw new Error('Vault is already initialized');
    const saltHex = randomSaltHex(16);
    const key = await deriveVaultKey(passphrase, saltHex);
    const canary = await encryptJson(key, { magic: CANARY_MAGIC });
    await this.db.meta.put({
      id: 'config',
      mode: 'encrypted',
      saltHex,
      canary,
      createdAt: Date.now(),
    });
    this.sessionKey = key;
    this.mode = 'encrypted';
    this.requestPersistentStorage();
  }

  async initializeUnencrypted(): Promise<void> {
    const existing = await this.db.meta.get('config');
    if (existing) throw new Error('Vault is already initialized');
    await this.db.meta.put({
      id: 'config',
      mode: 'unencrypted',
      createdAt: Date.now(),
    });
    this.sessionKey = null;
    this.mode = 'unencrypted';
    this.requestPersistentStorage();
  }

  async unlock(passphrase: string): Promise<void> {
    const cfg = await this.db.meta.get('config');
    if (!cfg) throw new Error('Vault is not initialized');
    if (cfg.mode === 'unencrypted') {
      this.mode = 'unencrypted';
      return;
    }
    if (!cfg.saltHex || !cfg.canary) {
      throw new VaultAuthError('Corrupted vault configuration');
    }
    const key = await deriveVaultKey(passphrase, cfg.saltHex);
    const check = await decryptJson<{ magic?: string }>(key, cfg.canary);
    if (check.magic !== CANARY_MAGIC) {
      throw new VaultAuthError();
    }
    this.sessionKey = key;
    this.mode = 'encrypted';
  }

  lock(): void {
    this.sessionKey = null;
  }

  private assertUnlocked(): VaultMode {
    if (!this.mode) throw new Error('Vault not initialized');
    if (this.mode === 'encrypted' && !this.sessionKey) {
      throw new VaultAuthError('Vault is locked');
    }
    return this.mode;
  }

  private async seal<T>(payload: T): Promise<{ encrypted?: EncryptedBlob; plain?: T }> {
    const mode = this.assertUnlocked();
    if (mode === 'encrypted') {
      return { encrypted: await encryptJson(this.sessionKey!, payload) };
    }
    return { plain: payload };
  }

  private async open<T>(row: { encrypted?: EncryptedBlob; plain?: T }): Promise<T> {
    const mode = this.assertUnlocked();
    if (mode === 'encrypted') {
      if (!row.encrypted) throw new VaultAuthError('Missing encrypted payload');
      return decryptJson<T>(this.sessionKey!, row.encrypted);
    }
    if (row.plain === undefined) throw new Error('Missing vault payload');
    return row.plain;
  }

  async createClient(params: {
    label: string;
    jurisdiction?: ClientJurisdiction;
    performedBy: string;
  }): Promise<VaultClientRow> {
    this.assertUnlocked();
    const now = Date.now();
    const row: VaultClientRow = {
      id: uid('cli_'),
      label: params.label.trim() || 'Unnamed Client',
      jurisdiction: params.jurisdiction ?? 'both',
      createdBy: params.performedBy.trim() || 'Preparer',
      createdAt: now,
      updatedAt: now,
    };
    await this.db.clients.put(row);
    return row;
  }

  async listClients(): Promise<VaultClientRow[]> {
    this.assertUnlocked();
    const all = await this.db.clients.toArray();
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** GDPR right-to-erasure: delete a client and all associated entities, PII items, and audit records. */
  async deleteClient(clientId: string): Promise<void> {
    this.assertUnlocked();
    await this.db.transaction(
      'rw',
      [this.db.clients, this.db.entities, this.db.piiItems, this.db.exports, this.db.reidents],
      async () => {
        await this.db.clients.delete(clientId);
        await this.db.entities.where('clientId').equals(clientId).delete();
        await this.db.piiItems.where('clientId').equals(clientId).delete();
        await this.db.exports.where('clientId').equals(clientId).delete();
        await this.db.reidents.where('clientId').equals(clientId).delete();
      },
    );
  }

  /** Erase the entire local PII vault including configuration and keys. */
  async wipeVault(): Promise<void> {
    await this.db.transaction(
      'rw',
      [this.db.meta, this.db.clients, this.db.entities, this.db.piiItems, this.db.exports, this.db.reidents],
      async () => {
        await this.db.meta.clear();
        await this.db.clients.clear();
        await this.db.entities.clear();
        await this.db.piiItems.clear();
        await this.db.exports.clear();
        await this.db.reidents.clear();
      },
    );
    this.sessionKey = null;
    this.mode = null;
  }

  async saveSessionToClient(
    clientId: string,
    sessionEntities: SessionEntity[],
    detections: Detection[],
    ingestedDocs: IngestedDocument[],
    performedBy: string,
  ): Promise<void> {
    this.assertUnlocked();
    const client = await this.db.clients.get(clientId);
    if (!client) throw new Error(`Client not found: ${clientId}`);

    const now = Date.now();
    const user = performedBy.trim() || 'Preparer';
    const docById = new Map(ingestedDocs.map((d) => [d.meta.id, d]));
    const unitById = new Map(ingestedDocs.flatMap((d) => d.units).map((u) => [u.id, u]));
    const detToEntity = buildDetectionToEntityMap(sessionEntities);

    const existingEntRows = await this.db.entities.where('clientId').equals(clientId).toArray();
    const existingEntByTag = new Map(existingEntRows.map((r) => [r.tag, r]));

    const sessionToVaultEntityId = new Map<string, string>();
    for (const se of sessionEntities) {
      const existing = existingEntByTag.get(se.tag);
      const vaultEntId = existing?.id ?? uid('vent_');
      sessionToVaultEntityId.set(se.id, vaultEntId);
      const sealed = await this.seal<EntitySecretPayload>({ displayName: se.displayName });
      await this.db.entities.put({
        id: vaultEntId,
        clientId,
        role: se.role,
        roleIndex: se.roleIndex,
        tag: se.tag,
        primaryType: se.primaryType,
        ...sealed,
        updatedBy: user,
        updatedAt: now,
      });
    }

    // Load existing PII items for deduplication by (type + normalized value)
    const existingItemRows = await this.db.piiItems.where('clientId').equals(clientId).toArray();
    const existingDecoded: Array<{ rowId: string; firstSeen: number; secret: PiiSecretPayload; type: PiiType }> = [];
    for (const r of existingItemRows) {
      const secret = await this.open<PiiSecretPayload>(r);
      existingDecoded.push({ rowId: r.id, firstSeen: r.firstSeen, secret, type: r.type });
    }

    for (const det of detections) {
      if (det.status === 'rejected') continue;
      const rawVal = det.text.trim();
      if (!rawVal || rawVal === '[MANUAL_REGION]') continue;

      const norm = canonicalEntityValueKey(rawVal, det.type);
      const ownerSe = detToEntity.get(det.id);
      const vaultEntityId = ownerSe ? (sessionToVaultEntityId.get(ownerSe.id) ?? '') : '';
      const tag = formatDetectionTag(det, ownerSe);

      const doc = docById.get(det.docId);
      const unit = unitById.get(det.unitId);
      const srcRef = {
        docHash: doc?.meta.sha256 ?? 'unknown',
        docLabel: doc?.meta.label ?? 'Session Doc',
        page: unit?.page,
        detector: det.detector,
      };

      const prev = existingDecoded.find((x) => x.type === det.type && x.secret.normalized === norm);
      const mergedVariants = [
        ...new Set([...(prev?.secret.variants ?? []), ...generateVariants(rawVal, det.type)]),
      ];
      const mergedSources = [...(prev?.secret.sources ?? []), srcRef].slice(-20);

      const secret: PiiSecretPayload = {
        value: prev && prev.secret.value.length > rawVal.length && !/^[X*•]/.test(prev.secret.value)
          ? prev.secret.value
          : rawVal,
        normalized: norm,
        variants: mergedVariants,
        sources: mergedSources,
      };

      const sealed = await this.seal(secret);
      const itemId = prev?.rowId ?? uid('vpii_');
      await this.db.piiItems.put({
        id: itemId,
        clientId,
        entityId: vaultEntityId,
        type: det.type,
        tag,
        ...sealed,
        firstSeen: prev?.firstSeen ?? now,
        lastSeen: now,
        confirmedBy: det.detector.startsWith('manual:') ? 'user' : 'auto',
        recordedBy: user,
      });

      if (!prev) {
        existingDecoded.push({ rowId: itemId, firstSeen: now, secret, type: det.type });
      }
    }

    await this.db.clients.update(clientId, { updatedAt: now });
  }

  async loadClientContext(clientId: string): Promise<LoadedClientVaultContext> {
    this.assertUnlocked();
    const client = await this.db.clients.get(clientId);
    if (!client) throw new Error(`Client not found: ${clientId}`);

    const entRows = await this.db.entities.where('clientId').equals(clientId).toArray();
    const entities: DecryptedVaultEntity[] = [];
    const entById = new Map<string, DecryptedVaultEntity>();
    for (const r of entRows) {
      const secret = await this.open<EntitySecretPayload>(r);
      const dec: DecryptedVaultEntity = {
        id: r.id,
        clientId: r.clientId,
        role: r.role,
        roleIndex: r.roleIndex,
        tag: r.tag,
        primaryType: r.primaryType,
        displayName: secret.displayName,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      };
      entities.push(dec);
      entById.set(dec.id, dec);
    }

    const itemRows = await this.db.piiItems.where('clientId').equals(clientId).toArray();
    const piiItems: DecryptedVaultPiiItem[] = [];
    for (const r of itemRows) {
      const secret = await this.open<PiiSecretPayload>(r);
      piiItems.push({
        id: r.id,
        clientId: r.clientId,
        entityId: r.entityId,
        type: r.type,
        tag: r.tag,
        ...secret,
        firstSeen: r.firstSeen,
        lastSeen: r.lastSeen,
        confirmedBy: r.confirmedBy,
        recordedBy: r.recordedBy,
      });
    }

    const seeds: SeedPiiEntry[] = piiItems.map((item) => ({
      value: item.value,
      type: item.type,
      variants: item.variants,
      detector: 'vault:seed',
    }));

    const tagMap = new Map<string, { role: Role; tag: string; displayName: string }>();
    const reverseLookup = new Map<string, string>();

    for (const ent of entities) {
      const key = `${ent.primaryType}:${canonicalEntityValueKey(ent.displayName, ent.primaryType)}`;
      tagMap.set(key, { role: ent.role, tag: ent.tag, displayName: ent.displayName });
      if (ent.displayName && ent.displayName !== 'Bank Account') {
        reverseLookup.set(ent.tag, ent.displayName);
      }
    }

    for (const item of piiItems) {
      const owner = entById.get(item.entityId);
      const key = `${item.type}:${item.normalized}`;
      if (!tagMap.has(key)) {
        tagMap.set(key, {
          role: owner?.role ?? 'OTHER',
          tag: owner ? owner.tag : item.tag,
          displayName: owner?.displayName ?? item.value,
        });
      }
      if (!/^[X*•]/.test(item.value)) {
        reverseLookup.set(item.tag, item.value);
      }
    }

    return { client, entities, piiItems, seeds, tagMap, reverseLookup };
  }

  /**
   * Cross-Client Guard (DESIGN.md §6C.2): check whether any high-specificity PII belonging to
   * OTHER vault clients appears inside `units` (indicating a misfiled document).
   */
  async checkCrossClientLeaks(activeClientId: string | null, units: TextUnit[]): Promise<string[]> {
    this.assertUnlocked();
    if (units.length === 0) return [];
    const allClients = await this.db.clients.toArray();
    const otherClients = allClients.filter((c) => c.id !== activeClientId);
    if (otherClients.length === 0) return [];

    const combinedText = units.map((u) => u.text).join('\n');
    const alerts: string[] = [];

    for (const other of otherClients) {
      const itemRows = await this.db.piiItems.where('clientId').equals(other.id).toArray();
      for (const r of itemRows) {
        const isHighSpec =
          HARD_ID_TYPES.has(r.type) || r.type === 'PERSON' || r.type === 'ORG';
        if (!isHighSpec) continue;
        const secret = await this.open<PiiSecretPayload>(r);
        const val = secret.value.trim();
        // Require multi-word >= 8 chars for names/orgs or >= 7 chars for hard IDs to avoid surname collisions
        if ((r.type === 'PERSON' || r.type === 'ORG') && (!val.includes(' ') || val.length < 8)) continue;
        if (val.length < 7 || /^[X*•]/.test(val)) continue;

        const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(val)}(?![A-Za-z0-9])`, 'i');
        if (re.test(combinedText)) {
          alerts.push(`Detected ${r.type} belonging to another vault client ("${other.label}")`);
          break;
        }
      }
    }

    return alerts;
  }

  async recordExportAudit(params: {
    clientId: string;
    performedBy: string;
    files: Array<{ name: string; sha256: string }>;
    tagsUsed: string[];
  }): Promise<VaultExportAuditRow> {
    this.assertUnlocked();
    const row: VaultExportAuditRow = {
      id: uid('exp_'),
      clientId: params.clientId,
      createdAt: Date.now(),
      performedBy: params.performedBy.trim() || 'Preparer',
      files: params.files,
      tagsUsed: [...new Set(params.tagsUsed)],
      appVersion: APP_VERSION,
    };
    await this.db.exports.put(row);
    return row;
  }

  async recordReidentAudit(params: {
    clientId: string;
    performedBy: string;
    inputSha256: string;
    outputSha256: string;
    unknownTags: string[];
  }): Promise<VaultReidentAuditRow> {
    this.assertUnlocked();
    const row: VaultReidentAuditRow = {
      id: uid('reid_'),
      clientId: params.clientId,
      createdAt: Date.now(),
      performedBy: params.performedBy.trim() || 'Preparer',
      inputSha256: params.inputSha256,
      outputSha256: params.outputSha256,
      unknownTags: params.unknownTags,
    };
    await this.db.reidents.put(row);
    return row;
  }

  async getClientAuditLogs(clientId: string): Promise<{
    exports: VaultExportAuditRow[];
    reidents: VaultReidentAuditRow[];
  }> {
    this.assertUnlocked();
    const exports = (await this.db.exports.where('clientId').equals(clientId).toArray()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    const reidents = (await this.db.reidents.where('clientId').equals(clientId).toArray()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    return { exports, reidents };
  }

  /**
   * Export the entire vault as an always-encrypted `.letaxvault` JSON string
   * (Argon2id + AES-GCM, regardless of whether the live IndexedDB session used passphrase mode).
   */
  async exportVaultFile(backupPassphrase: string, exportedBy: string): Promise<string> {
    this.assertUnlocked();
    const clients = await this.db.clients.toArray();
    const entities: DecryptedVaultEntity[] = [];
    for (const r of await this.db.entities.toArray()) {
      const secret = await this.open<EntitySecretPayload>(r);
      entities.push({
        id: r.id,
        clientId: r.clientId,
        role: r.role,
        roleIndex: r.roleIndex,
        tag: r.tag,
        primaryType: r.primaryType,
        displayName: secret.displayName,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      });
    }

    const piiItems: DecryptedVaultPiiItem[] = [];
    for (const r of await this.db.piiItems.toArray()) {
      const secret = await this.open<PiiSecretPayload>(r);
      piiItems.push({
        id: r.id,
        clientId: r.clientId,
        entityId: r.entityId,
        type: r.type,
        tag: r.tag,
        ...secret,
        firstSeen: r.firstSeen,
        lastSeen: r.lastSeen,
        confirmedBy: r.confirmedBy,
        recordedBy: r.recordedBy,
      });
    }

    const exports = await this.db.exports.toArray();
    const reidents = await this.db.reidents.toArray();

    const dump: BackupCleartextDump = { clients, entities, piiItems, exports, reidents };
    const saltHex = randomSaltHex(16);
    const backupKey = await deriveVaultKey(backupPassphrase, saltHex);
    const payload = await encryptJson(backupKey, dump);

    const envelope: VaultBackupEnvelope = {
      format: 'letaxvault-v1',
      exportedAt: Date.now(),
      exportedBy: exportedBy.trim() || 'Preparer',
      saltHex,
      payload,
    };
    return JSON.stringify(envelope, null, 2);
  }

  async importVaultFile(backupJson: string, backupPassphrase: string): Promise<{ clientsImported: number }> {
    this.assertUnlocked();
    let envelope: VaultBackupEnvelope;
    try {
      envelope = JSON.parse(backupJson) as VaultBackupEnvelope;
    } catch {
      throw new Error('Invalid .letaxvault JSON format');
    }
    if (envelope.format !== 'letaxvault-v1' || !envelope.saltHex || !envelope.payload) {
      throw new Error('Unsupported .letaxvault file version');
    }

    const backupKey = await deriveVaultKey(backupPassphrase, envelope.saltHex);
    const dump = await decryptJson<BackupCleartextDump>(backupKey, envelope.payload);

    for (const c of dump.clients) {
      await this.db.clients.put(c);
    }
    for (const e of dump.entities) {
      const sealed = await this.seal<EntitySecretPayload>({ displayName: e.displayName });
      await this.db.entities.put({
        id: e.id,
        clientId: e.clientId,
        role: e.role,
        roleIndex: e.roleIndex,
        tag: e.tag,
        primaryType: e.primaryType,
        ...sealed,
        updatedBy: e.updatedBy,
        updatedAt: e.updatedAt,
      });
    }
    for (const item of dump.piiItems) {
      const sealed = await this.seal<PiiSecretPayload>({
        value: item.value,
        normalized: item.normalized,
        variants: item.variants,
        sources: item.sources,
      });
      await this.db.piiItems.put({
        id: item.id,
        clientId: item.clientId,
        entityId: item.entityId,
        type: item.type,
        tag: item.tag,
        ...sealed,
        firstSeen: item.firstSeen,
        lastSeen: item.lastSeen,
        confirmedBy: item.confirmedBy,
        recordedBy: item.recordedBy,
      });
    }
    for (const ex of dump.exports) {
      await this.db.exports.put(ex);
    }
    for (const re of dump.reidents) {
      await this.db.reidents.put(re);
    }

    return { clientsImported: dump.clients.length };
  }
}

export const defaultVault = new VaultService();
