<script lang="ts">
  import { PII_TYPES, type PiiType } from '../../core/types';
  import { colorForPiiType } from '../pii-colors';
  import { session } from '../state.svelte';

  let filterType = $state<string>('ALL');
  let filterStatus = $state<string>('ALL');
  let searchRedactQuery = $state<string>('');
  let searchRedactType = $state<PiiType>('PERSON');

  const filtered = $derived(
    session.detections.filter((d) => {
      if (filterType !== 'ALL' && d.type !== filterType) return false;
      if (filterStatus !== 'ALL' && d.status !== filterStatus) return false;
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

<aside style="display: flex; flex-direction: column; height: 100%; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; overflow: hidden;">
  <div style="padding: 0.7rem 0.8rem; border-bottom: 1px solid var(--border);">
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem;">
      <strong style="font-size: 0.92rem;">Detections ({acceptedCount} active · {rejectedCount} ignored)</strong>
      <span style="font-size: 0.74rem; color: var(--text-muted);" title="Shortcuts: j/k next/prev, a accept, r reject">
        Keys: j/k · a/r
      </span>
    </div>

    <div style="font-size: 0.73rem; color: var(--text-muted); margin-bottom: 0.25rem;">
      Missed PII? Type any word/ID to redact every match across all files:
    </div>
    <form onsubmit={handleSearchRedact} style="display: flex; gap: 0.35rem; margin-bottom: 0.5rem;">
      <input
        type="text"
        placeholder="e.g. nickname, account #, company…"
        bind:value={searchRedactQuery}
        style="flex: 1; min-width: 0; font-size: 0.82rem;"
      />
      <select bind:value={searchRedactType} style="font-size: 0.78rem; max-width: 108px;" aria-label="PII type for search redaction">
        {#each PII_TYPES as t}
          <option value={t}>{t}</option>
        {/each}
      </select>
      <button
        type="submit"
        class="primary"
        disabled={!searchRedactQuery.trim()}
        title="Find and redact every occurrence of the typed text across all loaded documents"
        style="font-size: 0.78rem; padding: 0.35rem 0.55rem; white-space: nowrap;"
      >
        + Redact All
      </button>
    </form>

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
  </div>

  <div style="flex: 1; overflow-y: auto; padding: 0.5rem; display: flex; flex-direction: column; gap: 0.45rem;">
    {#if filtered.length === 0}
      <p style="text-align: center; color: var(--text-muted); font-size: 0.85rem; margin-top: 1.5rem;">
        No detections match the current filter.
      </p>
    {:else}
      {#each filtered as det (det.id)}
        {@const color = colorForPiiType(det.type)}
        {@const tag = session.tagForDetection(det)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          onclick={() => {
            session.selectedDetectionId = det.id;
            session.selectedDocId = det.docId;
            const u = session.allUnits.find((x) => x.id === det.unitId);
            if (u?.page !== undefined) session.selectedPage = u.page;
          }}
          style="padding: 0.5rem 0.6rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid {session.selectedDetectionId === det.id ? 'var(--accent)' : 'var(--border)'}; opacity: {det.status === 'rejected' ? 0.58 : 1}; cursor: pointer;"
        >
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.4rem; font-size: 0.76rem;">
            <span style="display: inline-flex; align-items: center; gap: 0.3rem; font-weight: 700; color: {color};">
              <span style="width: 8px; height: 8px; border-radius: 50%; background: {color};"></span>
              {det.type}
            </span>
            <code style="color: var(--accent); font-size: 0.75rem;">{tag}</code>
          </div>

          <div style="margin: 0.28rem 0; font-size: 0.86rem; word-break: break-word; font-weight: 500;">
            {det.text}
          </div>

          <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.35rem; font-size: 0.73rem; color: var(--text-muted);">
            <span>{det.detectors.join(', ')} · {Math.round(det.score * 100)}%</span>
            <div style="display: flex; gap: 0.25rem;">
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  session.updateStatus(det.id, det.status === 'rejected' ? 'accepted' : 'rejected', 'one');
                }}
                style="padding: 0.15rem 0.4rem; font-size: 0.72rem;"
              >
                {det.status === 'rejected' ? 'Accept' : 'Ignore'}
              </button>
              <button
                type="button"
                title="Toggle all occurrences of this value across all documents"
                onclick={(e) => {
                  e.stopPropagation();
                  session.updateStatus(det.id, det.status === 'rejected' ? 'accepted' : 'rejected', 'value');
                }}
                style="padding: 0.15rem 0.4rem; font-size: 0.72rem;"
              >
                All value
              </button>
              <button
                type="button"
                title="Toggle all detections of type {det.type}"
                onclick={(e) => {
                  e.stopPropagation();
                  session.updateStatus(det.id, det.status === 'rejected' ? 'accepted' : 'rejected', 'type');
                }}
                style="padding: 0.15rem 0.4rem; font-size: 0.72rem;"
              >
                All {det.type}
              </button>
            </div>
          </div>
        </div>
      {/each}
    {/if}
  </div>
</aside>
