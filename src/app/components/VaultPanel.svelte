<script lang="ts">
  import { onMount } from 'svelte';
  import type { ClientJurisdiction, VaultClientRow, VaultExportAuditRow, VaultMode, VaultReidentAuditRow } from '../../vault/db';
  import {
    defaultVault,
    type DecryptedVaultEntity,
    type DecryptedVaultPiiItem,
  } from '../../vault/service';
  import { session } from '../state.svelte';

  let initialized = $state<boolean>(false);
  let unlocked = $state<boolean>(false);
  let mode = $state<VaultMode | null>(null);

  let passphrase = $state<string>('');
  let newClientLabel = $state<string>('');
  let newClientJurisdiction = $state<ClientJurisdiction>('both');

  let clients = $state<VaultClientRow[]>([]);
  let clientEntities = $state<DecryptedVaultEntity[]>([]);
  let clientItems = $state<DecryptedVaultPiiItem[]>([]);
  let exportLogs = $state<VaultExportAuditRow[]>([]);
  let reidentLogs = $state<VaultReidentAuditRow[]>([]);

  let backupPassphrase = $state<string>('');
  let feedback = $state<string>('');
  let importInputEl = $state<HTMLInputElement | null>(null);

  async function refreshVaultState() {
    const st = await defaultVault.getStatus();
    initialized = st.initialized;
    unlocked = st.unlocked;
    mode = st.mode;
    if (unlocked) {
      clients = await defaultVault.listClients();
      if (session.activeClientId) {
        await activateClient(session.activeClientId, false);
      }
    } else {
      clients = [];
      clientEntities = [];
      clientItems = [];
      exportLogs = [];
      reidentLogs = [];
    }
  }

  onMount(() => {
    void refreshVaultState();
  });

  async function initEncrypted() {
    try {
      await defaultVault.initializeEncrypted(passphrase);
      passphrase = '';
      feedback = 'Encrypted local PII vault initialized (Argon2id + AES-GCM).';
      await refreshVaultState();
    } catch (err) {
      feedback = err instanceof Error ? err.message : String(err);
    }
  }

  async function initUnencrypted() {
    try {
      await defaultVault.initializeUnencrypted();
      feedback = 'Initialized unencrypted vault (convenience mode — PII is stored unencrypted on this device).';
      await refreshVaultState();
    } catch (err) {
      feedback = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleUnlock() {
    try {
      await defaultVault.unlock(passphrase);
      passphrase = '';
      feedback = 'Vault unlocked.';
      await refreshVaultState();
    } catch (err) {
      feedback = err instanceof Error ? err.message : String(err);
    }
  }

  function handleLock() {
    defaultVault.lock();
    unlocked = false;
    feedback = 'Vault locked in memory.';
  }

  async function handleCreateClient(e: SubmitEvent) {
    e.preventDefault();
    if (!newClientLabel.trim()) return;
    const c = await defaultVault.createClient({
      label: newClientLabel,
      jurisdiction: newClientJurisdiction,
      performedBy: session.preparerName,
    });
    newClientLabel = '';
    clients = await defaultVault.listClients();
    await activateClient(c.id, true);
  }

  async function activateClient(clientId: string, recompute: boolean) {
    const ctx = await defaultVault.loadClientContext(clientId);
    session.activeClientId = ctx.client.id;
    session.activeClientLabel = ctx.client.label;
    session.vaultSeeds = ctx.seeds;
    session.vaultEntitiesList = ctx.entities;
    session.vaultTagMap = ctx.tagMap;
    session.vaultReverseLookup = ctx.reverseLookup;
    void session.syncLeadSheetAndSaly();

    session.onExportAuditHook = async (files, tagsUsed) => {
      await defaultVault.recordExportAudit({
        clientId: ctx.client.id,
        performedBy: session.preparerName,
        files,
        tagsUsed,
      });
    };
    session.onReidentAuditHook = async (inputSha256, outputSha256, unknownTags) => {
      await defaultVault.recordReidentAudit({
        clientId: ctx.client.id,
        performedBy: session.preparerName,
        inputSha256,
        outputSha256,
        unknownTags,
      });
    };

    clientEntities = ctx.entities;
    clientItems = ctx.piiItems;
    const logs = await defaultVault.getClientAuditLogs(clientId);
    exportLogs = logs.exports;
    reidentLogs = logs.reidents;

    if (recompute && session.docs.length > 0) {
      session.recomputeDetectionsAndEntities();
      session.crossClientAlerts = await defaultVault.checkCrossClientLeaks(clientId, session.allUnits);
    }
  }

  async function syncSessionIntoClient() {
    if (!session.activeClientId) return;
    await defaultVault.saveSessionToClient(
      session.activeClientId,
      session.entities,
      session.detections,
      session.docs.map((d) => d.ingested),
      session.preparerName,
    );
    await activateClient(session.activeClientId, false);
    feedback = `Saved ${session.entities.length} entities and ${clientItems.length} PII item(s) to "${session.activeClientLabel}" (by ${session.preparerName}).`;
  }

  async function handleDeleteClient(clientId: string) {
    await defaultVault.deleteClient(clientId);
    if (session.activeClientId === clientId) {
      session.activeClientId = null;
      session.activeClientLabel = 'Unassigned Session';
      session.vaultSeeds = [];
      session.vaultTagMap = new Map();
      session.vaultReverseLookup = new Map();
      clientEntities = [];
      clientItems = [];
      exportLogs = [];
      reidentLogs = [];
    }
    clients = await defaultVault.listClients();
    feedback = 'Client and all associated PII records & logs permanently erased.';
  }

  async function handleWipeVault() {
    await defaultVault.wipeVault();
    session.activeClientId = null;
    session.activeClientLabel = 'Unassigned Session';
    session.vaultSeeds = [];
    session.vaultTagMap = new Map();
    session.vaultReverseLookup = new Map();
    await refreshVaultState();
    feedback = 'Entire local PII vault wiped.';
  }

  async function handleExportBackup() {
    if (!backupPassphrase) {
      feedback = 'Enter a backup passphrase before exporting .letaxvault.';
      return;
    }
    try {
      const json = await defaultVault.exportVaultFile(backupPassphrase, session.preparerName);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `backup_${new Date().toISOString().slice(0, 10)}.letaxvault`;
      a.click();
      URL.revokeObjectURL(url);
      feedback = 'Exported encrypted .letaxvault backup.';
    } catch (err) {
      feedback = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleImportBackup(files: FileList | null) {
    if (!files || files.length === 0) return;
    if (!backupPassphrase) {
      feedback = 'Enter the backup passphrase before importing .letaxvault.';
      return;
    }
    try {
      const text = await files[0].text();
      const res = await defaultVault.importVaultFile(text, backupPassphrase);
      await refreshVaultState();
      feedback = `Imported ${res.clientsImported} client(s) from encrypted backup.`;
    } catch (err) {
      feedback = err instanceof Error ? err.message : String(err);
    }
  }
</script>

<section style="display: flex; flex-direction: column; gap: 0.85rem; height: 100%; overflow-y: auto; padding: 0.25rem;">
  {#if feedback}
    <div style="padding: 0.5rem 0.8rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid var(--accent); font-size: 0.82rem;">
      {feedback}
    </div>
  {/if}

  {#if !initialized}
    <div style="max-width: 560px; margin: 2rem auto; padding: 1.25rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.8rem;">
      <h2 style="margin: 0; font-size: 1.1rem;">Initialize Local PII Vault</h2>
      <p style="margin: 0; font-size: 0.85rem; color: var(--text-muted);">
        Store per-client tag mappings, known PII seeds across tax years, and hash-only audit logs locally in this browser's IndexedDB. Source PDFs/XLSX files are never stored.
      </p>
      <div style="display: flex; gap: 0.5rem;">
        <input
          type="password"
          placeholder="Set vault passphrase (recommended)"
          bind:value={passphrase}
          style="flex: 1;"
        />
        <button type="button" class="primary" disabled={!passphrase} onclick={() => void initEncrypted()}>
          Create Encrypted Vault
        </button>
      </div>
      <div style="border-top: 1px solid var(--border); padding-top: 0.65rem; display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem;">
        <span style="color: var(--warn);">Warning: unencrypted mode stores PII in cleartext in IndexedDB.</span>
        <button type="button" onclick={() => void initUnencrypted()}>Use Without Passphrase</button>
      </div>
    </div>
  {:else if !unlocked}
    <div style="max-width: 480px; margin: 2rem auto; padding: 1.25rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.75rem;">
      <h2 style="margin: 0; font-size: 1.05rem;">Unlock Encrypted PII Vault</h2>
      <div style="display: flex; gap: 0.5rem;">
        <input type="password" placeholder="Vault passphrase" bind:value={passphrase} style="flex: 1;" />
        <button type="button" class="primary" onclick={() => void handleUnlock()}>Unlock</button>
      </div>
    </div>
  {:else}
    <div style="display: grid; grid-template-columns: 330px 1fr; gap: 0.85rem; flex: 1; min-height: 0;">
      <aside style="padding: 0.85rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.7rem; overflow-y: auto;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <strong>Clients ({clients.length})</strong>
          <div style="display: flex; gap: 0.35rem; font-size: 0.75rem;">
            {#if mode === 'encrypted'}
              <button type="button" onclick={handleLock}>Lock</button>
            {/if}
          </div>
        </div>

        {#if mode === 'unencrypted'}
          <div style="padding: 0.4rem 0.55rem; border-radius: 4px; border: 1px solid var(--warn); font-size: 0.75rem; color: var(--warn);">
            Unencrypted mode active. Backups (.letaxvault) remain encrypted.
          </div>
        {/if}

        <form onsubmit={(e) => void handleCreateClient(e)} style="display: flex; gap: 0.35rem;">
          <input type="text" placeholder="New client label..." bind:value={newClientLabel} style="flex: 1; font-size: 0.82rem;" />
          <select bind:value={newClientJurisdiction} style="font-size: 0.78rem;">
            <option value="both">US+FR</option>
            <option value="US">US</option>
            <option value="FR">FR</option>
          </select>
          <button type="submit" class="primary" style="font-size: 0.8rem;">Add</button>
        </form>

        <div style="display: flex; flex-direction: column; gap: 0.35rem;">
          {#each clients as c (c.id)}
            <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.45rem 0.6rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid {session.activeClientId === c.id ? 'var(--accent)' : 'var(--border)'};">
              <button
                type="button"
                onclick={() => void activateClient(c.id, true)}
                style="background: transparent; border: none; padding: 0; text-align: left; flex: 1;"
              >
                <div style="font-weight: 600; font-size: 0.86rem;">{c.label}</div>
                <div style="font-size: 0.72rem; color: var(--text-muted);">
                  {c.jurisdiction} · by {c.createdBy}
                </div>
              </button>
              <button
                type="button"
                class="danger"
                onclick={() => void handleDeleteClient(c.id)}
                style="padding: 0.15rem 0.4rem; font-size: 0.72rem;"
                title="GDPR Erase client"
              >
                Erase
              </button>
            </div>
          {/each}
        </div>

        <div style="margin-top: auto; border-top: 1px solid var(--border); padding-top: 0.65rem; display: flex; flex-direction: column; gap: 0.45rem; font-size: 0.78rem;">
          <strong>Encrypted Backup (.letaxvault)</strong>
          <input
            type="password"
            placeholder="Backup file passphrase"
            bind:value={backupPassphrase}
            style="font-size: 0.78rem;"
          />
          <input
            bind:this={importInputEl}
            type="file"
            accept=".letaxvault,.json"
            style="display: none;"
            onchange={(e) => void handleImportBackup((e.currentTarget as HTMLInputElement).files)}
          />
          <div style="display: flex; gap: 0.35rem;">
            <button type="button" onclick={() => void handleExportBackup()} style="flex: 1;">Export</button>
            <button type="button" onclick={() => importInputEl?.click()} style="flex: 1;">Import</button>
          </div>
          <button type="button" class="danger" onclick={() => void handleWipeVault()}>Wipe Entire Vault</button>
        </div>
      </aside>

      <div style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.9rem;">
        {#if !session.activeClientId}
          <p style="color: var(--text-muted);">Select or create a client on the left to seed PII detection and persist stable tags across sessions.</p>
        {:else}
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <div>
              <h3 style="margin: 0; font-size: 1rem;">Active Client: {session.activeClientLabel}</h3>
              <span style="font-size: 0.78rem; color: var(--text-muted);">
                {clientEntities.length} saved entities · {clientItems.length} PII records · Preparer: {session.preparerName}
              </span>
            </div>
            <button
              type="button"
              class="primary"
              disabled={session.detections.length === 0}
              onclick={() => void syncSessionIntoClient()}
            >
              Save Current Session PII to Client
            </button>
          </div>

          <div>
            <strong style="font-size: 0.86rem;">Stored PII Items ({clientItems.length})</strong>
            <div style="margin-top: 0.4rem; display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 0.4rem; font-size: 0.8rem;">
              {#each clientItems as item (item.id)}
                <div style="padding: 0.45rem 0.6rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid var(--border);">
                  <div style="display: flex; justify-content: space-between;">
                    <strong style="color: var(--text-muted); font-size: 0.72rem;">{item.type}</strong>
                    <code style="color: var(--accent); font-size: 0.73rem;">{item.tag}</code>
                  </div>
                  <div style="margin-top: 0.2rem; font-weight: 500;">{item.value}</div>
                  <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 0.15rem;">
                    Recorded by {item.recordedBy} · {item.sources.length} source(s)
                  </div>
                </div>
              {/each}
            </div>
          </div>

          <div style="border-top: 1px solid var(--border); padding-top: 0.7rem;">
            <strong style="font-size: 0.86rem;">Audit Trail (Hash-Only, Multi-Preparer)</strong>
            <div style="margin-top: 0.4rem; display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.76rem; color: var(--text-muted);">
              {#if exportLogs.length === 0 && reidentLogs.length === 0}
                <span>No exports or re-identifications recorded for this client yet.</span>
              {/if}
              {#each exportLogs as ex (ex.id)}
                <div style="padding: 0.35rem 0.55rem; background: var(--bg-input); border-radius: 4px;">
                  <strong>EXPORT</strong> by <code>{ex.performedBy}</code> at {new Date(ex.createdAt).toISOString()} ·
                  Files: {ex.files.map((f) => `${f.name} (${f.sha256.slice(0, 10)}…)`).join(', ')} ·
                  {ex.tagsUsed.length} tag(s)
                </div>
              {/each}
              {#each reidentLogs as re (re.id)}
                <div style="padding: 0.35rem 0.55rem; background: var(--bg-input); border-radius: 4px;">
                  <strong>RE-IDENT</strong> by <code>{re.performedBy}</code> at {new Date(re.createdAt).toISOString()} ·
                  in:{re.inputSha256.slice(0, 10)}… → out:{re.outputSha256.slice(0, 10)}… ·
                  Unknown tags: {re.unknownTags.length}
                </div>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</section>
