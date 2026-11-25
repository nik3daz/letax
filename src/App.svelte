<script lang="ts">
  import { onMount } from 'svelte';
  import DetectionPanel from './app/components/DetectionPanel.svelte';
  import EntityPanel from './app/components/EntityPanel.svelte';
  import ExportPanel from './app/components/ExportPanel.svelte';
  import PageViewer from './app/components/PageViewer.svelte';
  import ReidentifyPanel from './app/components/ReidentifyPanel.svelte';
  import VaultPanel from './app/components/VaultPanel.svelte';
  import { detectLocalOnlyStatus, type LocalOnlyStatus } from './app/offline';
  import { session, type ActiveTab } from './app/state.svelte';
  import { getPipelineWorker } from './workers/client';

  let status = $state<LocalOnlyStatus>(detectLocalOnlyStatus());
  let workerReady = $state(false);
  let dragOver = $state(false);
  let passwordInput = $state('');
  let fileInputEl = $state<HTMLInputElement | null>(null);

  onMount(() => {
    const updateStatus = () => {
      status = detectLocalOnlyStatus();
    };
    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);

    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (session.activeTab !== 'review') return;
      if (e.key === 'j' || e.key === 'n') {
        e.preventDefault();
        session.selectNextDetection(1);
      } else if (e.key === 'k' || e.key === 'p') {
        e.preventDefault();
        session.selectNextDetection(-1);
      } else if (e.key === 'a' && session.selectedDetectionId) {
        e.preventDefault();
        session.updateStatus(session.selectedDetectionId, 'accepted', 'one');
      } else if (e.key === 'r' && session.selectedDetectionId) {
        e.preventDefault();
        session.updateStatus(session.selectedDetectionId, 'rejected', 'one');
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    getPipelineWorker()
      .ping()
      .then((res) => {
        workerReady = res.ok;
      })
      .catch(() => {
        workerReady = false;
      });

    return () => {
      window.removeEventListener('online', updateStatus);
      window.removeEventListener('offline', updateStatus);
      window.removeEventListener('keydown', handleKeyDown);
    };
  });

  async function handleFileList(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const batch: Array<{ fileName: string; bytes: Uint8Array }> = [];
    for (const file of Array.from(fileList)) {
      const buf = await file.arrayBuffer();
      batch.push({ fileName: file.name, bytes: new Uint8Array(buf) });
    }
    await session.ingestFiles(batch);
  }

  const tabs: Array<{ id: ActiveTab; label: string }> = [
    { id: 'review', label: '1. Review Docs' },
    { id: 'entities', label: '2. Entities & Roles' },
    { id: 'export', label: '3. Export for LLM' },
    { id: 'reidentify', label: '4. Re-identify Text' },
    { id: 'leadsheet', label: '5. Lead Sheet XLSX' },
    { id: 'vault', label: '6. Local PII Vault' },
  ];
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  ondragover={(e) => {
    e.preventDefault();
    dragOver = true;
  }}
  ondragleave={() => (dragOver = false)}
  ondrop={(e) => {
    e.preventDefault();
    dragOver = false;
    void handleFileList(e.dataTransfer?.files ?? null);
  }}
  style="display: flex; flex-direction: column; height: 100vh; width: 100vw; overflow: hidden; outline: {dragOver ? '3px dashed var(--accent)' : 'none'}; outline-offset: -4px;"
>
  <header style="display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; justify-content: space-between; padding: 0.6rem 1rem; background: var(--bg-panel); border-bottom: 1px solid var(--border);">
    <div style="display: flex; align-items: center; gap: 0.85rem;">
      <div>
        <strong style="font-size: 1.1rem; letter-spacing: -0.01em;">letax</strong>
        <span style="font-size: 0.78rem; color: var(--text-muted); margin-left: 0.4rem;">US &amp; FR Local Anonymizer</span>
      </div>

      <nav style="display: flex; gap: 0.3rem; flex-wrap: wrap;">
        {#each tabs as t}
          <button
            type="button"
            class={session.activeTab === t.id ? 'primary' : ''}
            onclick={() => (session.activeTab = t.id)}
            style="font-size: 0.8rem; padding: 0.32rem 0.65rem;"
          >
            {t.label}
          </button>
        {/each}
      </nav>
    </div>

    <div style="display: flex; align-items: center; gap: 0.45rem; font-size: 0.78rem;">
      <input
        bind:this={fileInputEl}
        type="file"
        multiple
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        style="display: none;"
        onchange={(e) => void handleFileList((e.currentTarget as HTMLInputElement).files)}
      />
      <button type="button" onclick={() => fileInputEl?.click()}>+ Add PDF / Scan</button>
      <button type="button" onclick={() => session.loadSyntheticDemo()}>Demo Packet</button>
      <button type="button" class="danger" onclick={() => session.clearSession()} disabled={session.docs.length === 0}>
        Clear Session
      </button>

      <span style="padding: 0.22rem 0.55rem; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border);" title="Strict CSP blocks all external network origins">
        {status.cspActive ? 'CSP Locked' : 'CSP Check'} · {status.online ? 'Local-Only' : 'Offline Verified'} · {workerReady ? 'Worker OK' : '…'}
      </span>
    </div>
  </header>

  {#if status.sharedGithubIoOrigin}
    <div style="padding: 0.4rem 1rem; font-size: 0.78rem; background: rgba(245, 158, 11, 0.14); border-bottom: 1px solid var(--warn);">
      Shared <code>github.io</code> origin detected ({status.origin}). Keep Vault passphrase encryption enabled or host on a dedicated custom domain.
    </div>
  {/if}

  {#if session.crossClientAlerts.length > 0}
    <div style="padding: 0.45rem 1rem; font-size: 0.8rem; background: rgba(239, 68, 68, 0.2); border-bottom: 1px solid var(--danger); color: #fecaca;">
      <strong>Cross-Client Misfile Alert:</strong> {session.crossClientAlerts.join(' · ')}
    </div>
  {/if}

  {#if session.pendingPasswordFile}
    <div style="padding: 0.6rem 1rem; background: var(--bg-elevated); border-bottom: 1px solid var(--accent); display: flex; gap: 0.5rem; align-items: center; font-size: 0.85rem;">
      <span>
        <strong>{session.pendingPasswordFile.fileName}</strong> is encrypted ({session.pendingPasswordFile.reason === 'incorrect' ? 'wrong password, retry' : 'enter password'}):
      </span>
      <input type="password" placeholder="PDF password" bind:value={passwordInput} />
      <button
        type="button"
        class="primary"
        onclick={() => {
          const pw = passwordInput;
          passwordInput = '';
          void session.submitPendingPassword(pw);
        }}
      >
        Unlock Locally
      </button>
      <button type="button" onclick={() => (session.pendingPasswordFile = null)}>Cancel</button>
    </div>
  {/if}

  <main style="flex: 1; min-height: 0; padding: 0.75rem;">
    {#if session.activeTab === 'review'}
      <div style="display: grid; grid-template-columns: 1fr 390px; gap: 0.75rem; height: 100%;">
        <PageViewer />
        <DetectionPanel />
      </div>
    {:else if session.activeTab === 'entities'}
      <EntityPanel />
    {:else if session.activeTab === 'export'}
      <ExportPanel />
    {:else if session.activeTab === 'reidentify'}
      <ReidentifyPanel />
    {:else if session.activeTab === 'vault'}
      <VaultPanel />
    {:else}
      <div style="padding: 1.5rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px;">
        <p style="margin: 0; color: var(--text-muted);">Panel initializing ({session.activeTab})…</p>
      </div>
    {/if}
  </main>

  <footer style="display: flex; justify-content: space-between; align-items: center; padding: 0.35rem 1rem; font-size: 0.76rem; color: var(--text-muted); background: var(--bg-panel); border-top: 1px solid var(--border);">
    <span>{session.statusMessage}</span>
    <span>
      Client: <strong style="color: var(--text);">{session.activeClientLabel}</strong> · Tax Year:
      <input
        type="number"
        min="2000"
        max="2040"
        bind:value={session.taxYear}
        style="width: 68px; padding: 0.1rem 0.3rem; font-size: 0.75rem; margin-left: 0.25rem;"
      />
      · Preparer:
      <input
        type="text"
        bind:value={session.preparerName}
        style="width: 110px; padding: 0.1rem 0.35rem; font-size: 0.75rem; margin-left: 0.25rem;"
      />
    </span>
  </footer>
</div>
