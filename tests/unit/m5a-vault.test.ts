import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { buildUnitFromString } from '../../src/core/units';
import { uid } from '../../src/core/util';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';
import { VaultAuthError } from '../../src/vault/crypto';
import { VaultService } from '../../src/vault/service';

describe('M5a — Local PII Vault (Dexie, Argon2id + AES-GCM, Seeding, Cross-Client Guard, Audit, Backup, Wipe)', () => {
  it('encrypts PII at rest with Argon2id + AES-GCM, rejects wrong passphrases, and seeds stable tags across sessions', async () => {
    const vault = new VaultService(uid('test_vault_'));
    await vault.initializeEncrypted('correct-horse-battery-staple');

    const clientA = await vault.createClient({
      label: 'Laurent Household',
      jurisdiction: 'both',
      performedBy: 'Alice Preparer',
    });

    const packet = await generateSyntheticDemoPacket();
    const w2 = await ingestPdfBytes(packet[0].bytes, { fileName: packet[0].fileName, runOcr: false });
    const dets = runDetectionEnsemble(w2.units);
    const entities = buildEntitiesFromDetections(dets, w2.units);

    await vault.saveSessionToClient(clientA.id, entities, dets, [w2], 'Alice Preparer');

    // Verify raw IndexedDB rows contain NO cleartext PII in encrypted mode
    const rawRows = await vault.db.piiItems.toArray();
    expect(rawRows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rawRows)).not.toContain('Sophia Laurent');
    expect(JSON.stringify(rawRows)).not.toContain('987-65-4320');
    expect(rawRows.every((r) => Boolean(r.encrypted) && r.plain === undefined)).toBe(true);

    // Lock and verify wrong passphrase fails with VaultAuthError
    vault.lock();
    await expect(vault.unlock('wrong-passphrase')).rejects.toBeInstanceOf(VaultAuthError);

    // Unlock with right passphrase and load client context
    await vault.unlock('correct-horse-battery-staple');
    const ctx = await vault.loadClientContext(clientA.id);
    expect(ctx.reverseLookup.get('[[TAXPAYER]]')).toBe('Sophia Laurent');
    expect(ctx.reverseLookup.get('[[SSN_TAXPAYER]]')).toBe('987-65-4320');
    expect(ctx.piiItems.every((i) => i.recordedBy === 'Alice Preparer')).toBe(true);

    // Seed detection on a brand-new unlabeled memo in next year's session
    const unlabeledMemo = buildUnitFromString(
      'memo1',
      'doc_memo',
      'Prior year carryover worksheet for Laurent (ref 987654320) at Northstar Robotics Inc.',
      { kind: 'page', page: 0 },
    );
    const seededDets = runDetectionEnsemble([unlabeledMemo], { seeds: ctx.seeds });
    const seededEntities = buildEntitiesFromDetections(seededDets, [unlabeledMemo], ctx.tagMap);
    expect(seededEntities.some((e) => e.tag === '[[TAXPAYER]]')).toBe(true);
    expect(seededDets.some((d) => d.text === '987654320' && d.type === 'SSN')).toBe(true);

    // Cross-client guard: create Client B and upload a doc containing Client A's SSN & name
    const clientB = await vault.createClient({
      label: 'Martin Family',
      jurisdiction: 'FR',
      performedBy: 'Bob Reviewer',
    });
    const alerts = await vault.checkCrossClientLeaks(clientB.id, [unlabeledMemo]);
    expect(alerts.length).toBeGreaterThan(0);
    expect(alerts[0]).toContain('Laurent Household');
  }, 20000);

  it('records multi-preparer audit logs, exports/imports encrypted .letaxvault backups, and supports GDPR erase & wipe', async () => {
    const srcVault = new VaultService(uid('src_vault_'));
    await srcVault.initializeUnencrypted();

    const cli = await srcVault.createClient({
      label: 'Dupont SAS',
      jurisdiction: 'FR',
      performedBy: 'Claire Tax',
    });

    await srcVault.recordExportAudit({
      clientId: cli.id,
      performedBy: 'Claire Tax',
      files: [{ name: 'documents.md', sha256: 'a'.repeat(64) }],
      tagsUsed: ['[[TAXPAYER]]', '[[NIR_TAXPAYER]]'],
    });

    await srcVault.recordReidentAudit({
      clientId: cli.id,
      performedBy: 'David Senior',
      inputSha256: 'b'.repeat(64),
      outputSha256: 'c'.repeat(64),
      unknownTags: ['[[UNKNOWN_1]]'],
    });

    const logs = await srcVault.getClientAuditLogs(cli.id);
    expect(logs.exports).toHaveLength(1);
    expect(logs.exports[0].performedBy).toBe('Claire Tax');
    expect(logs.reidents).toHaveLength(1);
    expect(logs.reidents[0].performedBy).toBe('David Senior');

    // Export .letaxvault (always encrypted even when source vault used unencrypted mode!)
    const backupText = await srcVault.exportVaultFile('backup-secret-2026', 'Claire Tax');
    expect(backupText).not.toContain('Dupont SAS');

    const destVault = new VaultService(uid('dest_vault_'));
    await destVault.initializeEncrypted('dest-vault-pw');

    await expect(destVault.importVaultFile(backupText, 'bad-backup-pw')).rejects.toBeInstanceOf(VaultAuthError);
    const imported = await destVault.importVaultFile(backupText, 'backup-secret-2026');
    expect(imported.clientsImported).toBe(1);

    const destClients = await destVault.listClients();
    expect(destClients[0].label).toBe('Dupont SAS');

    // GDPR per-client erase
    await destVault.deleteClient(destClients[0].id);
    expect(await destVault.listClients()).toHaveLength(0);

    // Full vault wipe
    await destVault.wipeVault();
    expect((await destVault.getStatus()).initialized).toBe(false);
  }, 20000);
});
