<script lang="ts">
  import { reidentifyText } from '../../anonymize/reidentify';
  import { sha256Hex } from '../../core/util';
  import { session } from '../state.svelte';

  let llmInput = $state<string>('');
  let copyFeedback = $state<string>('');

  const result = $derived(reidentifyText(llmInput, session.combinedTagMap));

  async function copyRestored() {
    if (!result.restoredText) return;
    await navigator.clipboard.writeText(result.restoredText);
    if (session.onReidentAuditHook) {
      const inHash = await sha256Hex(llmInput);
      const outHash = await sha256Hex(result.restoredText);
      await session.onReidentAuditHook(inHash, outHash, result.unknownTags);
    }
    copyFeedback = 'Copied!';
    setTimeout(() => (copyFeedback = ''), 2000);
  }
</script>

<section style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.85rem; height: 100%;">
  <div style="display: flex; flex-direction: column; gap: 0.55rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.9rem;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <strong>Paste LLM Answer (with <code>[[TAGS]]</code>)</strong>
      <span style="font-size: 0.78rem; color: var(--text-muted);">
        {session.combinedTagMap.size} tag mapping(s) active locally
      </span>
    </div>
    <textarea
      bind:value={llmInput}
      placeholder="Paste ChatGPT / Gemini response here. Exact [[TAXPAYER]] tags as well as mutated [Taxpayer] or SSN_TAXPAYER tokens are restored automatically..."
      style="flex: 1; width: 100%; resize: none; font-size: 0.85rem; line-height: 1.45;"
    ></textarea>
  </div>

  <div style="display: flex; flex-direction: column; gap: 0.55rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.9rem; overflow: hidden;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <strong>Locally Restored Output ({result.restoredCount} restored)</strong>
      <button type="button" class="primary" disabled={!result.restoredText} onclick={() => void copyRestored()}>
        {copyFeedback || 'Copy Restored Text'}
      </button>
    </div>

    {#if result.unknownTags.length > 0}
      <div style="padding: 0.45rem 0.65rem; border-radius: 6px; border: 1px solid var(--warn); background: rgba(245, 158, 11, 0.14); font-size: 0.8rem;">
        <strong>Unrecognized / LLM-invented tags left untouched:</strong>
        <code>{result.unknownTags.join(', ')}</code>
      </div>
    {/if}

    <div style="flex: 1; overflow: auto; background: var(--bg-input); border: 1px solid var(--border); border-radius: 6px; padding: 0.75rem;">
      <pre style="margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 0.85rem; line-height: 1.45;">{result.restoredText || 'Restored output will appear here locally…'}</pre>
    </div>
  </div>
</section>
