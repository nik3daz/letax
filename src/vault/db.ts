import Dexie, { type Table } from 'dexie';
import type { PiiType, Role } from '../core/types';
import type { EncryptedBlob } from './crypto';

export type VaultMode = 'encrypted' | 'unencrypted';
export type ClientJurisdiction = 'US' | 'FR' | 'both';

export interface VaultMetaRow {
  id: 'config';
  mode: VaultMode;
  saltHex?: string;
  canary?: EncryptedBlob;
  createdAt: number;
}

export interface VaultClientRow {
  id: string;
  label: string;
  jurisdiction: ClientJurisdiction;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface EntitySecretPayload {
  displayName: string;
}

export interface VaultEntityRow {
  id: string;
  clientId: string;
  role: Role;
  roleIndex?: number;
  tag: string;
  primaryType: PiiType;
  encrypted?: EncryptedBlob;
  plain?: EntitySecretPayload;
  updatedBy: string;
  updatedAt: number;
}

export interface PiiSourceRef {
  docHash: string;
  docLabel: string;
  page?: number;
  detector: string;
}

export interface PiiSecretPayload {
  value: string;
  normalized: string;
  variants: string[];
  sources: PiiSourceRef[];
}

export interface VaultPiiItemRow {
  id: string;
  clientId: string;
  entityId: string;
  type: PiiType;
  tag: string;
  encrypted?: EncryptedBlob;
  plain?: PiiSecretPayload;
  firstSeen: number;
  lastSeen: number;
  confirmedBy: 'user' | 'auto';
  recordedBy: string;
}

export interface VaultExportAuditRow {
  id: string;
  clientId: string;
  createdAt: number;
  performedBy: string;
  files: Array<{ name: string; sha256: string }>;
  tagsUsed: string[];
  appVersion: string;
}

export interface VaultReidentAuditRow {
  id: string;
  clientId: string;
  createdAt: number;
  performedBy: string;
  inputSha256: string;
  outputSha256: string;
  unknownTags: string[];
}

export class LetaxVaultDb extends Dexie {
  meta!: Table<VaultMetaRow, string>;
  clients!: Table<VaultClientRow, string>;
  entities!: Table<VaultEntityRow, string>;
  piiItems!: Table<VaultPiiItemRow, string>;
  exports!: Table<VaultExportAuditRow, string>;
  reidents!: Table<VaultReidentAuditRow, string>;

  constructor(dbName = 'letax_vault_v1') {
    super(dbName);
    this.version(1).stores({
      meta: 'id',
      clients: 'id, label, updatedAt',
      entities: 'id, clientId, tag',
      piiItems: 'id, clientId, entityId, type, tag',
      exports: 'id, clientId, createdAt',
      reidents: 'id, clientId, createdAt',
    });
  }
}
