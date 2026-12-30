<script lang="ts">
  import { onMount } from 'svelte';
  import DetectionPanel from './app/components/DetectionPanel.svelte';
  import EntityPanel from './app/components/EntityPanel.svelte';
  import ExportPanel from './app/components/ExportPanel.svelte';
  import IntakePanel from './app/components/IntakePanel.svelte';
  import PageViewer from './app/components/PageViewer.svelte';
  import ReidentifyPanel from './app/components/ReidentifyPanel.svelte';
  import VaultPanel from './app/components/VaultPanel.svelte';
  import VerifyRestorePanel from './app/components/VerifyRestorePanel.svelte';
  import { detectLocalOnlyStatus, type LocalOnlyStatus } from './app/offline';
  import { session, type ActiveTab } from './app/state.svelte';
  import { getPipelineWorker } from './workers/client';

  let status = $state<LocalOnlyStatus>(detectLocalOnlyStatus());
  let workerReady = $state(false);
  const appVersion = typeof __LETAX_VERSION__ !== 'undefined' ? __LETAX_VERSION__ : '0.2.0';
  let dragOver = $state(false);
  let passwordInput = $state('');
  let fileInputEl = $state<HTMLInputElement | null>(null);
  type CorpusCategory = 'real' | 'synthetic' | 'blank';
  interface LocalCorpusFile {
    name: string;
    size: number;
    category?: CorpusCategory;
  }

  let localCorpusFiles = $state<LocalCorpusFile[]>([]);
  let selectedCorpusFile = $state<string>('');

  const corpusGroups = $derived.by(() => {
    const order: Array<{ key: CorpusCategory; label: string }> = [
      { key: 'real', label: 'Real' },
      { key: 'synthetic', label: 'Synthetic' },
      { key: 'blank', label: 'Blank Forms' },
    ];
    return order
      .map((g) => ({
        ...g,
        files: localCorpusFiles.filter((f) => (f.category ?? 'real') === g.key),
      }))
      .filter((g) => g.files.length > 0);
  });

  onMount(() => {
    const updateStatus = () => {
      status = detectLocalOnlyStatus();
    };
    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);

    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (session.activeTab !== 'review' || session.reviewSubView !== 'viewer') return;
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

    // Quietly warm & cache the real in-browser ONNX PII model in the background
    void session.initAiRedactor();
    void session.refreshEditLogCount();
    // Local-only dev/preview corpus list (returns 404 silently on GitHub Pages)
    void fetch('./__local_corpus/list')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { files?: LocalCorpusFile[] } | null) => {
        if (data?.files && data.files.length > 0) {
          localCorpusFiles = data.files;
          const firstReal = data.files.find((f) => (f.category ?? 'real') === 'real');
          selectedCorpusFile = (firstReal ?? data.files[0]).name;
        }
      })
      .catch(() => {});

    return () => {
      window.removeEventListener('online', updateStatus);
      window.removeEventListener('offline', updateStatus);
      window.removeEventListener('keydown', handleKeyDown);
    };
  });

  async function handleFileList(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    session.busy = true;
    session.ingestProgress = { current: 0, total: files.length, fileName: files[0].name, stage: 'Reading local file(s)' };
    const batch: Array<{ fileName: string; bytes: Uint8Array }> = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      session.ingestProgress = { current: i + 1, total: files.length, fileName: file.name, stage: 'Reading bytes locally' };
      const buf = await file.arrayBuffer();
      batch.push({ fileName: file.name, bytes: new Uint8Array(buf) });
    }
    if (fileInputEl) fileInputEl.value = '';
    await session.ingestFiles(batch);
    // In simple mode, jump right into the PDF review view once files finish loading
    if (!session.debugMode && session.docs.length > 0 && session.activeTab === 'intake') {
      session.activeTab = 'review';
      session.reviewSubView = 'viewer';
    }
  }

  function toggleDebugMode() {
    session.debugMode = !session.debugMode;
    if (!session.debugMode) {
      session.reviewSubView = 'viewer';
      if (session.activeTab !== 'intake' && session.activeTab !== 'review' && session.activeTab !== 'export') {
        session.activeTab = session.docs.length > 0 ? 'review' : 'intake';
      }
    }
  }

  async function loadSelectedCorpusFile() {
    if (!selectedCorpusFile || session.busy) return;
    session.busy = true;
    session.ingestProgress = { current: 1, total: 1, fileName: selectedCorpusFile, stage: 'Loading local example' };
    try {
      const resp = await fetch(`./__local_corpus/file?name=${encodeURIComponent(selectedCorpusFile)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      session.clearSession();
      await session.ingestFiles([{ fileName: selectedCorpusFile, bytes }]);
      session.activeTab = 'review';
      session.reviewSubView = 'viewer';
    } catch (err) {
      session.statusMessage = `Failed to load corpus file: ${err instanceof Error ? err.message : String(err)}`;
      session.busy = false;
      session.ingestProgress = null;
    }
  }

  async function downloadEditLogFromDebug() {
    const json = await session.exportEditLogJson();
    const dateStamp = new Date().toISOString().slice(0, 10);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `letax-edit-log-${dateStamp}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const simpleSteps: Array<{ id: ActiveTab; label: string }> = [
    { id: 'intake', label: '1. Add Files' },
    { id: 'review', label: '2. Review & Draw' },
    { id: 'export', label: '3. Download & Copy' },
  ];

  const debugSteps: Array<{ id: ActiveTab; label: string }> = [
    { id: 'intake', label: '1. Client & Files' },
    { id: 'review', label: '2. Review PII & Entities' },
    { id: 'export', label: '3. Export Bundle' },
    { id: 'restore', label: '4. Verify & Restore' },
  ];

  const visibleSteps = $derived(session.debugMode ? debugSteps : simpleSteps);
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
    <div style="display: flex; align-items: center; gap: 0.9rem; flex-wrap: wrap;">
      <div style="display: flex; align-items: baseline; gap: 0.35rem;">
        <strong style="font-size: 1.12rem; letter-spacing: -0.01em;">letax</strong>
        <span
          style="font-size: 0.68rem; color: var(--text-muted); opacity: 0.72; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;"
          title="App version"
        >
          v{appVersion}
        </span>
        <span style="font-size: 0.78rem; color: var(--text-muted);">
          {session.debugMode ? 'US & FR Tax Prep Anonymizer (Debug)' : 'Private Document Redactor'}
        </span>
      </div>

      <nav aria-label="Redaction steps" style="display: flex; gap: 0.3rem; flex-wrap: wrap;">
        {#each visibleSteps as s}
          <button
            type="button"
            class={session.activeTab === s.id ? 'primary' : ''}
            onclick={() => (session.activeTab = s.id)}
            style="font-size: 0.82rem; padding: 0.34rem 0.72rem;"
          >
            {s.label}
          </button>
        {/each}
      </nav>

      {#if session.debugMode}
        <div style="display: flex; gap: 0.25rem; padding-left: 0.45rem; border-left: 1px solid var(--border);">
          <button
            type="button"
            class={session.activeTab === 'reidentify' ? 'primary' : ''}
            onclick={() => (session.activeTab = 'reidentify')}
            style="font-size: 0.75rem; padding: 0.28rem 0.55rem;"
          >
            Text Q&amp;A
          </button>
          <button
            type="button"
            class={session.activeTab === 'vault' ? 'primary' : ''}
            onclick={() => (session.activeTab = 'vault')}
            style="font-size: 0.75rem; padding: 0.28rem 0.55rem;"
          >
            Vault
          </button>
        </div>
      {/if}
    </div>

    <div style="display: flex; align-items: center; gap: 0.45rem; font-size: 0.78rem;">
      <input
        bind:this={fileInputEl}
        type="file"
        multiple
        accept={session.debugMode ? '.pdf,.png,.jpg,.jpeg,.webp,.xlsx,.xlsm' : '.pdf,.png,.jpg,.jpeg,.webp'}
        style="display: none;"
        onchange={(e) => void handleFileList((e.currentTarget as HTMLInputElement).files)}
      />

      {#if session.nerStatus.loading || session.nerScanning}
        <span
          style="display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.24rem 0.6rem; border-radius: 999px; background: rgba(56,189,248,0.12); border: 1px solid rgba(56,189,248,0.35); color: #bae6fd; font-size: 0.75rem;"
          title="Downloading local AI redaction model into your browser cache (one-time)"
        >
          <span class="letax-spinner" style="width: 11px; height: 11px;"></span>
          {#if session.nerScanning}
            {#if session.nerScanProgress && session.nerScanProgress.total > 1}
              AI scanning ({Math.min(session.nerScanProgress.completed + 1, session.nerScanProgress.total)}/{session.nerScanProgress.total})…
            {:else}
              AI scanning…
            {/if}
          {:else}
            Preparing AI ({session.nerStatus.downloadProgress ?? 0}%)
          {/if}
        </span>
      {:else if !session.debugMode}
        <span style="padding: 0.24rem 0.6rem; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-muted); font-size: 0.74rem;">
          {session.nerStatus.activeTier === 'standard' ? '● AI Ready · Local Only' : '● Local Only'}
        </span>
      {/if}

      <button type="button" onclick={() => fileInputEl?.click()} disabled={session.busy}>
        {session.busy ? 'Reading…' : '+ Add Files'}
      </button>

      {#if session.debugMode}
        <button type="button" onclick={() => void session.loadSyntheticDemo(true)} disabled={session.busy}>
          Demo Packet
        </button>
        {#if localCorpusFiles.length > 0}
          <span style="display: inline-flex; align-items: center; gap: 0.25rem;">
            <select
              aria-label="Local example corpus"
              bind:value={selectedCorpusFile}
              disabled={session.busy}
              style="max-width: 220px; font-size: 0.74rem; padding: 0.24rem 0.35rem;"
            >
              {#each corpusGroups as group}
                <optgroup label={group.label}>
                  {#each group.files as cf}
                    <option value={cf.name}>{cf.name}</option>
                  {/each}
                </optgroup>
              {/each}
            </select>
            <button
              type="button"
              onclick={() => void loadSelectedCorpusFile()}
              disabled={session.busy || !selectedCorpusFile}
              style="font-size: 0.74rem; padding: 0.24rem 0.5rem;"
              title="Load selected PDF from local examples/2025/stress-corpus"
            >
              Load Example
            </button>
          </span>
        {/if}
      {/if}

      {#if session.docs.length > 0}
        <button type="button" class="danger" onclick={() => session.clearSession()}>
          {session.debugMode ? 'Clear Session' : 'Start Over'}
        </button>
      {/if}

      {#if session.debugMode}
        <span style="padding: 0.22rem 0.55rem; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border);">
          {status.cspActive ? 'CSP Locked' : 'CSP Check'} · {status.online ? 'Local-Only' : 'Offline Verified'} · {workerReady ? 'Worker OK' : '…'}
        </span>
      {/if}

      <button
        type="button"
        onclick={toggleDebugMode}
        title="Toggle advanced preparer tools and technical debug overlays"
        style="padding: 0.26rem 0.55rem; font-size: 0.74rem; color: {session.debugMode ? 'var(--accent)' : 'var(--text-muted)'}; border-color: {session.debugMode ? 'var(--accent)' : 'var(--border)'}; background: transparent;"
      >
        {session.debugMode ? 'Debug: ON' : 'Debug'}
      </button>
    </div>
  </header>

  {#if session.busy}
    {@const pct = session.ingestProgress
      ? Math.max(8, Math.round((session.ingestProgress.current / Math.max(1, session.ingestProgress.total)) * 100))
      : 100}
    <div
      role="status"
      aria-live="polite"
      style="padding: 0.55rem 1rem; background: rgba(2, 132, 199, 0.14); border-bottom: 1px solid var(--accent); display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.82rem;"
    >
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.6rem;">
        <span style="display: inline-flex; align-items: center; gap: 0.5rem;">
          <span class="letax-spinner"></span>
          {#if session.ingestProgress}
            <strong>
              Processing {session.ingestProgress.current}/{session.ingestProgress.total}:
            </strong>
            <code>{session.ingestProgress.fileName}</code>
            <span style="color: var(--text-muted);">— {session.ingestProgress.stage}…</span>
          {:else}
            <strong>{session.statusMessage}</strong>
          {/if}
        </span>
        <span style="font-size: 0.76rem; color: var(--accent); font-weight: 600;">{pct}%</span>
      </div>
      <div class="letax-progress-track">
        <div class="letax-progress-fill" style="width: {pct}%;"></div>
      </div>
    </div>
  {/if}

  {#if session.debugMode && status.sharedGithubIoOrigin}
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
        <strong>{session.pendingPasswordFile.fileName}</strong> is password-protected ({session.pendingPasswordFile.reason === 'incorrect' ? 'wrong password, try again' : 'enter password'}):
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
        Unlock
      </button>
      <button type="button" onclick={() => (session.pendingPasswordFile = null)}>Cancel</button>
    </div>
  {/if}

  <main style="flex: 1; min-height: 0; padding: 0.75rem; display: flex; flex-direction: column;">
    {#if session.activeTab === 'intake'}
      <div style="flex: 1; min-height: 0;">
        <IntakePanel />
      </div>
    {:else if session.activeTab === 'review'}
      {#if session.debugMode}
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.55rem; gap: 0.5rem;">
          <div style="display: inline-flex; gap: 0.3rem;">
            <button
              type="button"
              class={session.reviewSubView === 'viewer' ? 'primary' : ''}
              onclick={() => (session.reviewSubView = 'viewer')}
              style="font-size: 0.78rem; padding: 0.26rem 0.65rem;"
            >
              Document &amp; Spreadsheet Viewer ({session.detections.filter((d) => d.status !== 'rejected').length} spans)
            </button>
            <button
              type="button"
              class={session.reviewSubView === 'entities' ? 'primary' : ''}
              onclick={() => (session.reviewSubView = 'entities')}
              style="font-size: 0.78rem; padding: 0.26rem 0.65rem;"
            >
              Entities &amp; Roles ({session.entities.length})
            </button>
          </div>

          <div style="display: flex; gap: 0.75rem; align-items: center; font-size: 0.8rem;">
            <label style="display: flex; gap: 0.35rem; align-items: center; cursor: pointer; color: {session.paranoidMode ? 'var(--warn)' : 'var(--text-muted)'};">
              <input
                type="checkbox"
                checked={session.paranoidMode}
                onchange={(e) => session.setParanoidMode((e.currentTarget as HTMLInputElement).checked)}
              />
              Paranoid Mode (redact all non-label proper nouns &amp; codes)
            </label>
            <button type="button" class="primary" onclick={() => (session.activeTab = 'export')} style="font-size: 0.78rem; padding: 0.26rem 0.65rem;">
              Next: 3. Export Bundle →
            </button>
          </div>
        </div>
      {/if}

      <div style="flex: 1; min-height: 0;">
        {#if session.reviewSubView === 'viewer' || !session.debugMode}
          <div style="display: grid; grid-template-columns: 1fr 340px; gap: 0.75rem; height: 100%;">
            <PageViewer />
            <DetectionPanel />
          </div>
        {:else}
          <EntityPanel />
        {/if}
      </div>
    {:else if session.activeTab === 'export'}
      <div style="flex: 1; min-height: 0;">
        <ExportPanel />
      </div>
    {:else if session.activeTab === 'restore'}
      <div style="flex: 1; min-height: 0;">
        <VerifyRestorePanel />
      </div>
    {:else if session.activeTab === 'reidentify'}
      <div style="flex: 1; min-height: 0;">
        <ReidentifyPanel />
      </div>
    {:else if session.activeTab === 'vault'}
      <div style="flex: 1; min-height: 0;">
        <VaultPanel />
      </div>
    {/if}
  </main>

  {#if session.debugMode}
    <footer style="display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; flex-wrap: wrap; padding: 0.35rem 1rem; font-size: 0.76rem; color: var(--text-muted); background: var(--bg-panel); border-top: 1px solid var(--border);">
      <span>{session.statusMessage}</span>
      <span style="display: inline-flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
        <span>
          Client: <strong style="color: var(--text);">{session.activeClientLabel}</strong> · Tax Year:
          <strong style="color: var(--text);">{session.taxYear}</strong> · AI NER:
          <strong style="color: var(--text);">{session.nerStatus.modelName}</strong>
        </span>
        <span style="display: inline-flex; align-items: center; gap: 0.3rem; padding-left: 0.5rem; border-left: 1px solid var(--border);">
          <button
            type="button"
            disabled={session.editLogCount === 0}
            onclick={() => void downloadEditLogFromDebug()}
            style="padding: 0.14rem 0.48rem; font-size: 0.72rem;"
            title="Export privacy-safe manual edit telemetry JSON across sessions"
          >
            Export Edit Log ({session.editLogCount})
          </button>
          {#if session.editLogCount > 0}
            <button
              type="button"
              onclick={() => void session.clearEditLog()}
              style="padding: 0.14rem 0.42rem; font-size: 0.72rem;"
            >
              Clear Log
            </button>
          {/if}
        </span>
      </span>
    </footer>
  {/if}
</div>
