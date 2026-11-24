<script lang="ts">
  import { onMount } from 'svelte';
  import { detectLocalOnlyStatus, type LocalOnlyStatus } from './app/offline';
  import { getPipelineWorker } from './workers/client';

  let status = $state<LocalOnlyStatus>(detectLocalOnlyStatus());
  let workerReady = $state(false);

  onMount(() => {
    const updateStatus = () => {
      status = detectLocalOnlyStatus();
    };
    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);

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
    };
  });
</script>

<main style="padding: 1.5rem; max-width: 960px; margin: 0 auto;">
  <header style="display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); padding-bottom: 1rem;">
    <div>
      <h1 style="margin: 0; font-size: 1.4rem;">letax</h1>
      <p style="margin: 0.25rem 0 0; color: var(--text-muted); font-size: 0.9rem;">
        Local-Only US &amp; FR Tax Document Anonymizer
      </p>
    </div>
    <div style="display: flex; gap: 0.5rem; font-size: 0.8rem;">
      <span style="padding: 0.25rem 0.6rem; border-radius: 999px; background: var(--bg-panel); border: 1px solid var(--border);">
        CSP: {status.cspActive ? 'Strict Self-Only' : 'Check Meta'}
      </span>
      <span style="padding: 0.25rem 0.6rem; border-radius: 999px; background: var(--bg-panel); border: 1px solid var(--border);">
        {status.online ? 'Network: Online (Unused)' : 'Offline Verified'}
      </span>
      <span style="padding: 0.25rem 0.6rem; border-radius: 999px; background: var(--bg-panel); border: 1px solid var(--border);">
        Worker: {workerReady ? 'Ready' : 'Initializing'}
      </span>
    </div>
  </header>

  {#if status.sharedGithubIoOrigin}
    <div style="margin-top: 1rem; padding: 0.75rem 1rem; border: 1px solid var(--warn); border-radius: 8px; background: rgba(245, 158, 11, 0.12);">
      <strong>Shared Origin Notice:</strong> Running on <code>{status.origin}</code>. Keep Vault passphrase encryption enabled or deploy on a dedicated custom domain.
    </div>
  {/if}
</main>
