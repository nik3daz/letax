<script lang="ts">
  import { PII_TYPES, type PiiType } from '../../core/types';
  import { colorForPiiType } from '../pii-colors';
  import { session } from '../state.svelte';

  let filterType = $state<string>('ALL');
  let filterStatus = $state<string>('ALL');
  let scopeView = $state<'page' | 'all'>('page');
  let showRemoved = $state<boolean>(false);
  let searchRedactQuery = $state<string>('');
  let searchRedactType = $state<PiiType>('ID_OTHER');

  function friendlyCategory(type: PiiType, isManual: boolean): string {
    if (isManual) return 'Custom Box';
    switch (type) {
      case 'PERSON':
        return 'Name';
      case 'ORG':
        return 'Company / Org';
      case 'ADDRESS':
      case 'ZIP':
        return 'Address';
      case 'SSN':
      case 'ITIN':
      case 'EIN':
      case 'PTIN':
      case 'NIR':
      case 'FR_TAX_ID':
      case 'FR_AVIS_REF':
      case 'SIREN':
      case 'SIRET':
      case 'VAT':
        return 'Tax ID';
      case 'IBAN':
      case 'BIC':
      case 'ROUTING':
      case 'BANK_ACCOUNT':
      case 'CARD':
        return 'Account / Bank';
      case 'EMAIL':
        return 'Email';
      case 'PHONE':
        return 'Phone';
      case 'DOB':
        return 'Birth Date';
      default:
        return 'ID / Reference';
    }
  }

  const unitPageById = $derived.by(() => {
    const map = new Map<string, number>();
    for (const u of session.allUnits) {
      if (u.page !== undefined) map.set(u.id, u.page);
    }
    return map;
  });

  const filtered = $derived(
    session.detections.filter((d) => {
      if (session.debugMode) {
        if (filterType !== 'ALL' && d.type !== filterType) return false;
        if (filterStatus !== 'ALL' && d.status !== filterStatus) return false;
        return true;
      }
      // Simple Mode: clean page-scoped list, hiding un-redacted items unless user toggles "Show removed"
      if (!showRemoved && d.status === 'rejected') return false;
      if (scopeView === 'page' && session.selectedDoc) {
        if (d.docId !== session.selectedDoc.ingested.meta.id) return false;
        const p = unitPageById.get(d.unitId);
        if (p !== undefined && p !== session.selectedPage) return false;
      }
      return true;
    }),
  );

  const acceptedCount = $derived(session.detections.filter((d) => d.status !== 'rejected').length);
  const rejectedCount = $derived(session.detections.filter((d) => d.status === 'rejected').length);

  function handleSearchRedact(e: SubmitEvent) {
    e.preventDefault();
    if (!searchRedactQuery.trim()) return;
    session.searchAndRedactAll(searchRedactQuery, searchRedactType);
    searchRedactQuery = '';
  }
</script>

<aside style="display: flex; flex-direction: column; height: 100%; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden;">
  <div style="padding: 0.75rem 0.85rem; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.55rem;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <strong style="font-size: 0.94rem;">
        {session.debugMode ? `Detections (${acceptedCount} active · ${rejectedCount} ignored)` : `Hidden Items (${acceptedCount})`}
      </strong>
      {#if session.debugMode}
        <span style="font-size: 0.74rem; color: var(--text-muted);" title="Shortcuts: j/k next/prev, a accept, r reject">
          Keys: j/k · a/r
        </span>
      {:else}
        <div style="display: inline-flex; gap: 0.2rem; font-size: 0.74rem;">
          <button
            type="button"
            class={scopeView === 'page' ? 'primary' : ''}
            onclick={() => (scopeView = 'page')}
            style="padding: 0.16rem 0.45rem; font-size: 0.73rem;"
          >
            This page
          </button>
          <button
            type="button"
            class={scopeView === 'all' ? 'primary' : ''}
            onclick={() => (scopeView = 'all')}
            style="padding: 0.16rem 0.45rem; font-size: 0.73rem;"
          >
            All files
          </button>
        </div>
      {/if}
    </div>

    <div>
      <div style="font-size: 0.74rem; color: var(--text-muted); margin-bottom: 0.25rem;">
        Missed a name, company, or number? Hide every match:
      </div>
      <form onsubmit={handleSearchRedact} style="display: flex; gap: 0.35rem;">
        <input
          type="text"
          placeholder="Type word or ID to hide…"
          bind:value={searchRedactQuery}
          style="flex: 1; min-width: 0; font-size: 0.82rem;"
        />
        {#if session.debugMode}
          <select bind:value={searchRedactType} style="font-size: 0.78rem; max-width: 108px;" aria-label="PII type for search redaction">
            {#each PII_TYPES as t}
              <option value={t}>{t}</option>
            {/each}
          </select>
        {/if}
        <button
          type="submit"
          class="primary"
          disabled={!searchRedactQuery.trim()}
          title="Hide every occurrence of this word across all loaded files"
          style="font-size: 0.78rem; padding: 0.35rem 0.6rem; white-space: nowrap;"
        >
          Hide All
        </button>
      </form>
    </div>

    {#if session.debugMode}
      <div style="display: flex; gap: 0.4rem; font-size: 0.8rem;">
        <select bind:value={filterType} style="flex: 1;">
          <option value="ALL">All Types ({session.detections.length})</option>
          {#each PII_TYPES as t}
            <option value={t}>{t}</option>
          {/each}
        </select>
        <select bind:value={filterStatus} style="width: 120px;">
          <option value="ALL">All Status</option>
          <option value="accepted">Accepted</option>
          <option value="rejected">Rejected</option>
        </select>
      </div>
    {:else if rejectedCount > 0}
      <label style="display: flex; align-items: center; gap: 0.35rem; font-size: 0.76rem; color: var(--text-muted); cursor: pointer;">
        <input type="checkbox" bind:checked={showRemoved} />
        Show {rejectedCount} un-redacted item{rejectedCount === 1 ? '' : 's'}
      </label>
    {/if}
  </div>

  <div style="flex: 1; overflow-y: auto; padding: 0.55rem; display: flex; flex-direction: column; gap: 0.45rem;">
    {#if filtered.length === 0}
      <p style="text-align: center; color: var(--text-muted); font-size: 0.84rem; margin-top: 1.5rem; padding: 0 0.5rem;">
        {#if !session.debugMode && scopeView === 'page'}
          No sensitive items hidden on this page. Use <strong>+ Draw Redaction Box</strong> above to cover anything manually.
        {:else}
          No items match the current view.
        {/if}
      </p>
    {:else}
      {#each filtered as det (det.id)}
        {@const color = colorForPiiType(det.type)}
        {@const tag = session.tagForDetection(det)}
        {@const isManual = det.detector.startsWith('manual:')}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          onclick={() => {
            session.selectedDetectionId = det.id;
            session.selectedDocId = det.docId;
            const p = unitPageById.get(det.unitId);
            if (p !== undefined) session.selectedPage = p;
          }}
          style="padding: 0.52rem 0.65rem; border-radius: 7px; background: var(--bg-elevated); border: 1px solid {session.selectedDetectionId === det.id ? 'var(--accent)' : 'var(--border)'}; opacity: {det.status === 'rejected' ? 0.55 : 1}; cursor: pointer;"
        >
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.4rem; font-size: 0.75rem;">
            <span style="display: inline-flex; align-items: center; gap: 0.3rem; font-weight: 600; color: {session.debugMode ? color : 'var(--text-muted)'};">
              <span style="width: 7px; height: 7px; border-radius: 50%; background: {color};"></span>
              {session.debugMode ? det.type : friendlyCategory(det.type, isManual)}
            </span>
            <code style="color: var(--accent); font-size: 0.74rem;">{tag}</code>
          </div>

          <div style="margin: 0.25rem 0; font-size: 0.85rem; word-break: break-word; font-weight: 500;">
            {det.text === '[MANUAL_REGION]' ? 'Drawn cover box' : det.text}
          </div>

          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.35rem; font-size: 0.73rem; color: var(--text-muted);">
            {#if session.debugMode}
              <span>{det.detectors.join(', ')} · {Math.round(det.score * 100)}%</span>
            {:else}
              <span>{det.status === 'rejected' ? 'Visible (un-redacted)' : 'Hidden'}</span>
            {/if}

            <div style="display: flex; gap: 0.25rem;">
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  if (isManual && det.status !== 'rejected') {
                    session.removeDetection(det.id);
                  } else {
                    session.updateStatus(det.id, det.status === 'rejected' ? 'accepted' : 'rejected', 'one');
                  }
                }}
                style="padding: 0.16rem 0.45rem; font-size: 0.72rem;"
              >
                {det.status === 'rejected' ? 'Hide' : isManual ? 'Delete' : 'Un-redact'}
              </button>

              {#if !isManual && det.status !== 'rejected'}
                <button
                  type="button"
                  title="Un-redact every occurrence of this value across all pages"
                  onclick={(e) => {
                    e.stopPropagation();
                    session.updateStatus(det.id, 'rejected', 'value');
                  }}
                  style="padding: 0.16rem 0.42rem; font-size: 0.72rem;"
                >
                  All
                </button>
              {/if}

              {#if session.debugMode}
                <button
                  type="button"
                  title="Toggle all detections of type {det.type}"
                  onclick={(e) => {
                    e.stopPropagation();
                    session.updateStatus(det.id, det.status === 'rejected' ? 'accepted' : 'rejected', 'type');
                  }}
                  style="padding: 0.16rem 0.42rem; font-size: 0.72rem;"
                >
                  All {det.type}
                </button>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    {/if}
  </div>

  {#if !session.debugMode}
    <div style="padding: 0.7rem 0.85rem; border-top: 1px solid var(--border); background: var(--bg-panel);">
      <button
        type="button"
        class="primary"
        disabled={session.docs.length === 0}
        onclick={() => (session.activeTab = 'export')}
        style="width: 100%; padding: 0.55rem; font-size: 0.88rem;"
      >
        Done — Download &amp; Copy →
      </button>
    </div>
  {/if}
</aside>
