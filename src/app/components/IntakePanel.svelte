<script lang="ts">
  import { onMount } from 'svelte';
  import { classifyTaxDocument } from '../../structure/builder';
  import type { VaultClientRow } from '../../vault/db';
  import { defaultVault } from '../../vault/service';
  import { session } from '../state.svelte';

  let packetInputEl = $state<HTMLInputElement | null>(null);
  let priorInputEl = $state<HTMLInputElement | null>(null);
  let vaultUnlocked = $state<boolean>(false);
  let vaultInitialized = $state<boolean>(false);
  let clients = $state<VaultClientRow[]>([]);

  async function refreshClients() {
    const st = await defaultVault.getStatus().catch(() => ({ initialized: false, unlocked: false, mode: null }));
    vaultInitialized = st.initialized;
    vaultUnlocked = st.unlocked;
    if (st.unlocked) {
      clients = await defaultVault.listClients();
    }
  }

  onMount(() => {
    void refreshClients();
  });

  async function selectClient(clientId: string) {
    if (!clientId) {
      session.activeClientId = null;
      session.activeClientLabel = 'Unassigned Session';
      session.vaultSeeds = [];
      session.vaultEntitiesList = [];
      session.vaultTagMap = new Map();
      session.vaultReverseLookup = new Map();
      if (session.docs.length > 0) session.recomputeDetectionsAndEntities();
      return;
    }
    const ctx = await defaultVault.loadClientContext(clientId);
    session.activeClientId = ctx.client.id;
    session.activeClientLabel = ctx.client.label;
    session.vaultSeeds = ctx.seeds;
    session.vaultEntitiesList = ctx.entities;
    session.vaultTagMap = ctx.tagMap;
    session.vaultReverseLookup = ctx.reverseLookup;
    if (session.docs.length > 0) {
      session.recomputeDetectionsAndEntities();
      session.crossClientAlerts = await defaultVault.checkCrossClientLeaks(clientId, session.allUnits);
    } else {
      await session.syncLeadSheetAndSaly();
    }
  }

  async function handlePacketUpload(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    session.busy = true;
    session.ingestProgress = { current: 0, total: files.length, fileName: files[0].name, stage: 'Reading file(s)' };
    const batch: Array<{ fileName: string; bytes: Uint8Array }> = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      session.ingestProgress = { current: i + 1, total: files.length, fileName: f.name, stage: 'Reading file locally' };
      batch.push({ fileName: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    }
    if (packetInputEl) packetInputEl.value = '';
    await session.ingestFiles(batch);
  }

  async function handlePriorUpload(fileList: FileList | null) {
    const f = fileList?.[0];
    if (!f) return;
    await session.loadPriorYearLeadSheet(new Uint8Array(await f.arrayBuffer()), f.name);
  }

  const detCountByDoc = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const d of session.detections) {
      if (d.status === 'rejected') continue;
      counts.set(d.docId, (counts.get(d.docId) ?? 0) + 1);
    }
    return counts;
  });

  const activeTotal = $derived(session.detections.filter((d) => d.status !== 'rejected').length);
</script>

{#if !session.debugMode}
  <!-- SIMPLE MODE: Calm, jargon-free 1-column start screen -->
  <section style="height: 100%; overflow-y: auto; padding: 0.75rem 0.5rem;">
    <div style="max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 1rem;">
      <div style="padding: 2rem 1.5rem; border: 2px dashed var(--border); border-radius: 12px; background: var(--bg-panel); display: flex; flex-direction: column; align-items: center; text-align: center; gap: 0.65rem;">
        <input
          bind:this={packetInputEl}
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,.webp"
          style="display: none;"
          onchange={(e) => void handlePacketUpload((e.currentTarget as HTMLInputElement).files)}
        />
        <h2 style="margin: 0; font-size: 1.2rem;">Drop your PDFs or scans here</h2>
        <p style="margin: 0; font-size: 0.88rem; color: var(--text-muted); max-width: 500px;">
          Personal names, addresses, tax IDs, and account numbers are hidden automatically while keeping your financial numbers intact. Everything stays privately on your computer.
        </p>
        <div style="display: flex; gap: 0.6rem; flex-wrap: wrap; margin-top: 0.4rem;">
          <button
            type="button"
            class="primary"
            onclick={() => packetInputEl?.click()}
            disabled={session.busy}
            style="padding: 0.6rem 1.25rem; font-size: 0.92rem;"
          >
            {session.busy ? 'Reading files…' : '+ Choose Files'}
          </button>
        </div>
      </div>

      <!-- Optional Client-First Seeding (Layer 1b): guarantees 100% redaction of known names/addresses -->
      <div style="padding: 0.95rem 1.1rem; border-radius: 10px; background: var(--bg-panel); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.65rem;">
        <div style="display: flex; justify-content: space-between; align-items: baseline; gap: 0.5rem; flex-wrap: wrap;">
          <strong style="font-size: 0.9rem;">Optional: Make sure these are always hidden</strong>
          <span style="font-size: 0.78rem; color: var(--text-muted);">Helpful for unusual names, spouses, or addresses</span>
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.65rem;">
          <label style="display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: var(--text-muted);">
            Client / Spouse Name(s)
            <input
              type="text"
              placeholder="e.g. Jane Doe, John Doe"
              bind:value={session.quickClientNames}
              onchange={() => session.applyQuickClientSeeds()}
            />
          </label>
          <label style="display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: var(--text-muted);">
            Address or other words to hide
            <input
              type="text"
              placeholder="e.g. 12 rue de la Paix, Acme Corp"
              bind:value={session.quickAddresses}
              onchange={() => session.applyQuickClientSeeds()}
            />
          </label>
        </div>
      </div>

      {#if session.docs.length > 0}
        <div style="background: var(--bg-panel); border: 1px solid var(--border); border-radius: 10px; padding: 0.95rem 1.1rem; display: flex; flex-direction: column; gap: 0.75rem;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <strong style="font-size: 0.95rem;">Added Files ({session.docs.length})</strong>
            <span style="font-size: 0.82rem; color: var(--text-muted);">
              {activeTotal} sensitive item{activeTotal === 1 ? '' : 's'} hidden so far
            </span>
          </div>

          <div class="md-rendered" style="overflow-x: auto;">
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Pages</th>
                  <th>Hidden Items</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {#each session.docs as d (d.ingested.meta.id)}
                  <tr>
                    <td><strong>{d.ingested.meta.fileName}</strong></td>
                    <td>{d.ingested.meta.pageCount}</td>
                    <td>{detCountByDoc.get(d.ingested.meta.id) ?? 0}</td>
                    <td style="text-align: right; white-space: nowrap;">
                      <button
                        type="button"
                        onclick={() => {
                          session.selectedDocId = d.ingested.meta.id;
                          session.selectedPage = 0;
                          session.activeTab = 'review';
                          session.reviewSubView = 'viewer';
                        }}
                        style="padding: 0.22rem 0.6rem; font-size: 0.78rem;"
                      >
                        Review
                      </button>
                      <button
                        type="button"
                        class="danger"
                        onclick={() => session.removeDocument(d.ingested.meta.id)}
                        style="padding: 0.22rem 0.55rem; font-size: 0.78rem; margin-left: 0.3rem;"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>

          <div style="display: flex; justify-content: flex-end;">
            <button
              type="button"
              class="primary"
              onclick={() => {
                session.activeTab = 'review';
                session.reviewSubView = 'viewer';
              }}
              style="padding: 0.6rem 1.35rem; font-size: 0.92rem;"
            >
              Review &amp; Draw Boxes →
            </button>
          </div>
        </div>
      {/if}
    </div>
  </section>
{:else}
  <!-- DEBUG / ADVANCED MODE: Full preparer workflow (Vault, SALY, XLSX Lead Sheet, Demo Packets) -->
  <section style="display: grid; grid-template-columns: 360px 1fr; gap: 0.85rem; height: 100%; overflow: hidden;">
    <aside style="padding: 0.95rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.85rem; overflow-y: auto;">
      <div>
        <h2 style="margin: 0; font-size: 1rem;">Step 1 — Client &amp; Filing Setup</h2>
        <p style="margin: 0.25rem 0 0; font-size: 0.8rem; color: var(--text-muted);">
          Link a local Vault client for stable cross-year <code>[[TAGS]]</code>, then drop all source PDFs/scans and your <code>.xlsx</code> lead sheet together.
        </p>
      </div>

      <div style="padding: 0.7rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.5rem; font-size: 0.82rem;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <strong>Local Client Vault</strong>
          <button type="button" onclick={() => (session.activeTab = 'vault')} style="font-size: 0.74rem; padding: 0.2rem 0.5rem;">
            {vaultUnlocked ? 'Manage Vault' : vaultInitialized ? 'Unlock Vault…' : 'Set Up Vault…'}
          </button>
        </div>

        {#if vaultUnlocked}
          <select
            aria-label="Active client"
            value={session.activeClientId ?? ''}
            onchange={(e) => void selectClient((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="">— Unassigned Session —</option>
            {#each clients as c (c.id)}
              <option value={c.id}>{c.label} ({c.jurisdiction})</option>
            {/each}
          </select>
        {:else}
          <span style="font-size: 0.77rem; color: var(--text-muted);">
            Active: <strong>{session.activeClientLabel}</strong> (session-only memory unless saved to Vault).
          </span>
        {/if}

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; margin-top: 0.15rem;">
          <label style="display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.76rem; color: var(--text-muted);">
            Tax Year
            <input type="number" min="2000" max="2040" bind:value={session.taxYear} onchange={() => void session.syncLeadSheetAndSaly()} />
          </label>
          <label style="display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.76rem; color: var(--text-muted);">
            Preparer
            <input type="text" bind:value={session.preparerName} />
          </label>
        </div>
      </div>

      <div style="padding: 0.7rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.5rem; font-size: 0.8rem;">
        <strong>Prior-Year ("SALY") Missing-Doc Radar</strong>
        <input
          bind:this={priorInputEl}
          type="file"
          accept=".xlsx,.xlsm"
          style="display: none;"
          onchange={(e) => void handlePriorUpload((e.currentTarget as HTMLInputElement).files)}
        />
        <div style="display: flex; gap: 0.4rem; align-items: center;">
          <button type="button" onclick={() => priorInputEl?.click()} style="font-size: 0.78rem;">
            {session.priorYearFileName ? 'Replace Prior-Year .xlsx' : '+ Load Prior-Year .xlsx'}
          </button>
          {#if session.priorYearFileName}
            <span style="font-size: 0.75rem; color: var(--ok); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              {session.priorYearFileName}
            </span>
          {/if}
        </div>
      </div>

      <label style="display: flex; gap: 0.45rem; align-items: center; font-size: 0.78rem; color: var(--text-muted); cursor: pointer;">
        <input
          type="checkbox"
          bind:checked={session.allowStripMacros}
          onchange={() => void session.syncLeadSheetAndSaly()}
        />
        Auto-strip VBA macros (<code>vbaProject.bin</code>) if a <code>.xlsm</code> is dropped
      </label>

      <div style="margin-top: auto; border-top: 1px solid var(--border); padding-top: 0.75rem;">
        <button
          type="button"
          class="primary"
          disabled={session.docs.length === 0}
          onclick={() => (session.activeTab = 'review')}
          style="width: 100%; padding: 0.55rem;"
        >
          Next: 2. Review PII &amp; Entities ({activeTotal} spans) →
        </button>
      </div>
    </aside>

    <div style="display: flex; flex-direction: column; gap: 0.8rem; overflow-y: auto; padding-right: 0.15rem;">
      <div style="padding: 1.25rem; border: 2px dashed var(--border); border-radius: 10px; background: var(--bg-panel); display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 0.6rem;">
        <input
          bind:this={packetInputEl}
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.xlsm"
          style="display: none;"
          onchange={(e) => void handlePacketUpload((e.currentTarget as HTMLInputElement).files)}
        />
        <strong style="font-size: 1rem;">Drop Source PDFs, Scans, &amp; Current Lead Sheet (.xlsx) Here</strong>
        <div style="display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.25rem;">
          <button type="button" class="primary" onclick={() => packetInputEl?.click()} disabled={session.busy}>
            {session.busy ? 'Processing files…' : '+ Browse PDFs / Scans / Lead Sheet (.xlsx)'}
          </button>
          <button type="button" onclick={() => void session.loadSyntheticDemo(true)} disabled={session.busy}>
            Load US+FR Demo Case (3 PDFs + Lead Sheet)
          </button>
          <button type="button" onclick={() => void session.loadFrenchSyntheticDemo()} disabled={session.busy}>
            Load FR 4-Doc Demo (Avis + 2042 + Paie + RIB)
          </button>
        </div>
      </div>

      {#if session.packetYearWarnings.length > 0}
        <div style="padding: 0.65rem 0.85rem; border-radius: 8px; border: 1px solid var(--warn); background: rgba(245, 158, 11, 0.12); font-size: 0.81rem;">
          <strong style="color: var(--warn);">Tax-Year Sanity Notice ({session.packetYearWarnings.length}):</strong>
          {#each session.packetYearWarnings as w}
            <div style="margin-top: 0.2rem;">• {w.message}</div>
          {/each}
        </div>
      {/if}

      {#if session.salyReport && (session.salyReport.missingEntities.length > 0 || session.salyReport.missingCategories.length > 0)}
        <div style="padding: 0.65rem 0.85rem; border-radius: 8px; border: 1px solid var(--accent); background: rgba(56, 189, 248, 0.10); font-size: 0.81rem;">
          <strong style="color: var(--accent);">SALY Missing-Document Radar:</strong>
          {#each session.salyReport.missingEntities as me}
            <div style="margin-top: 0.2rem;">
              • Recurring {me.role.toLowerCase()} <strong>{me.displayName}</strong> (<code>{me.tag}</code>) from {me.source === 'vault' ? 'Vault' : 'prior-year XLSX'} is not in current source docs.
            </div>
          {/each}
          {#each session.salyReport.missingCategories as mc}
            <div style="margin-top: 0.2rem;">• <strong>{mc.category}:</strong> {mc.note}</div>
          {/each}
        </div>
      {/if}

      <div style="flex: 1; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem; display: flex; flex-direction: column; gap: 0.6rem;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <strong style="font-size: 0.92rem;">Loaded Session Files ({session.docs.length})</strong>
          <span style="font-size: 0.78rem; color: var(--text-muted);">
            {session.sourceDocs.length} source doc(s) · {session.leadSheetDoc ? '1 lead sheet (.xlsx)' : '0 lead sheets'}
          </span>
        </div>

        {#if session.docs.length === 0}
          <p style="margin: 1rem 0; color: var(--text-muted); font-size: 0.85rem;">
            No files loaded yet. Drop files above or load a synthetic demo packet.
          </p>
        {:else}
          <div class="md-rendered" style="overflow-x: auto;">
            <table>
              <thead>
                <tr>
                  <th>Role / Citation</th>
                  <th>Local File Name</th>
                  <th>Detected Form</th>
                  <th>Size</th>
                  <th>Active PII</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {#each session.docs as d (d.ingested.meta.id)}
                  {@const isXlsx = d.ingested.meta.kind === 'xlsx'}
                  {@const srcIdx = session.sourceDocs.findIndex((s) => s.ingested.meta.id === d.ingested.meta.id)}
                  <tr>
                    <td>
                      {#if isXlsx}
                        <span class="md-tag">LEAD SHEET</span>
                      {:else}
                        <span class="md-doc-ref">[DOC-{srcIdx + 1}]</span>
                      {/if}
                    </td>
                    <td><code>{d.ingested.meta.fileName}</code></td>
                    <td>{classifyTaxDocument(d.ingested)}</td>
                    <td>{d.ingested.meta.pageCount} {isXlsx ? 'sheet(s)' : 'page(s)'}</td>
                    <td><strong>{detCountByDoc.get(d.ingested.meta.id) ?? 0}</strong></td>
                    <td style="white-space: nowrap;">
                      <button
                        type="button"
                        onclick={() => {
                          session.selectedDocId = d.ingested.meta.id;
                          session.selectedPage = 0;
                          session.activeTab = 'review';
                          session.reviewSubView = 'viewer';
                        }}
                        style="padding: 0.18rem 0.45rem; font-size: 0.74rem;"
                      >
                        Review
                      </button>
                      <button
                        type="button"
                        class="danger"
                        onclick={() => session.removeDocument(d.ingested.meta.id)}
                        style="padding: 0.18rem 0.45rem; font-size: 0.74rem; margin-left: 0.25rem;"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    </div>
  </section>
{/if}
