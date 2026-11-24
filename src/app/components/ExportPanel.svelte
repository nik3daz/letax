<script lang="ts">
  import { sha256Hex } from '../../core/util';
  import { session } from '../state.svelte';

  type OutputFormat = 'markdown' | 'json' | 'plain';

  let format = $state<OutputFormat>('markdown');
  let showPromptEditor = $state<boolean>(false);
  let previewReviewed = $state<boolean>(false);
  let copyFeedback = $state<string>('');

  const bundle = $derived(session.exportBundle);
  const gate = $derived(session.verificationReport);

  const displayedOutput = $derived(
    format === 'markdown' ? bundle.markdown : format === 'json' ? bundle.json : bundle.plainText,
  );

  const canExport = $derived(session.docs.length > 0 && gate.passed && previewReviewed);

  async function recordAudit(fileName: string, content: string) {
    if (session.onExportAuditHook) {
      const hash = await sha256Hex(content);
      await session.onExportAuditHook([{ name: fileName, sha256: hash }], [...bundle.tagMap.keys()]);
    }
  }

  async function copyOutput() {
    if (!canExport) return;
    await navigator.clipboard.writeText(displayedOutput);
    await recordAudit(`clipboard.${format}`, displayedOutput);
    copyFeedback = 'Copied to clipboard!';
    setTimeout(() => (copyFeedback = ''), 2200);
  }

  async function downloadFile(name: string, content: string, mime = 'text/markdown;charset=utf-8') {
    if (!canExport) return;
    await recordAudit(name, content);
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  function escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  const highlightedHtml = $derived.by(() => {
    const safe = escapeHtml(displayedOutput);
    return safe
      .replace(
        /(\[\[[^\]]+\]\])/g,
        '<mark style="background: rgba(56, 189, 248, 0.25); color: #7dd3fc; padding: 0 3px; border-radius: 3px; font-weight: 600;">$1</mark>',
      )
      .replace(
        /(\[(?:age at 31 Dec \d{4}: \d+|state: [A-Z]{2}|département: [0-9AB]{2,3}|country: [A-Z]{2})\])/g,
        '<span style="color: #86efac;">$1</span>',
      );
  });
</script>

<section style="display: grid; grid-template-columns: 340px 1fr; gap: 0.85rem; height: 100%;">
  <aside style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.75rem; overflow-y: auto;">
    <h2 style="margin: 0; font-size: 1rem;">LLM Export Settings &amp; Gate</h2>

    <div style="padding: 0.65rem 0.75rem; border-radius: 6px; border: 1px solid {gate.passed ? 'var(--ok)' : 'var(--danger)'}; background: {gate.passed ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.15)'}; font-size: 0.82rem;">
      {#if gate.passed}
        <strong style="color: var(--ok);">Verification Gate PASSED</strong>
        <div style="color: var(--text-muted); margin-top: 0.2rem;">
          0 PII/variant leaks · 0 residual ID hits · {bundle.totalReplacements} span(s) replaced.
        </div>
      {:else}
        <strong style="color: var(--danger);">Verification Gate BLOCKED</strong>
        {#if gate.leakedValues.length > 0}
          <div style="margin-top: 0.25rem;">Leaked strings: {gate.leakedValues.join(', ')}</div>
        {/if}
        {#if gate.residualDetections.length > 0}
          <div style="margin-top: 0.25rem;">
            Unredacted hits: {gate.residualDetections.map((r) => `${r.type}(${r.text})`).join(', ')}
          </div>
        {/if}
      {/if}
    </div>

    <div style="display: flex; flex-direction: column; gap: 0.45rem; font-size: 0.84rem;">
      <label style="display: flex; justify-content: space-between; align-items: center;">
        <span>Format:</span>
        <select bind:value={format}>
          <option value="markdown">Markdown (documents + prompt)</option>
          <option value="json">Structured JSON</option>
          <option value="plain">Plain Text</option>
        </select>
      </label>

      <label style="display: flex; gap: 0.45rem; align-items: center; cursor: pointer;">
        <input type="checkbox" bind:checked={session.includePreamble} />
        Include <code>PROMPT.md</code> wrapper preamble
      </label>

      <label style="display: flex; gap: 0.45rem; align-items: center; cursor: pointer;">
        <input type="checkbox" bind:checked={session.generalizeDobs} />
        Generalize DOB → age at 31 Dec {session.taxYear}
      </label>

      <label style="display: flex; gap: 0.45rem; align-items: center; cursor: pointer;">
        <input type="checkbox" bind:checked={session.generalizeAddresses} />
        Generalize address → US state / FR département
      </label>

      <label style="display: flex; gap: 0.45rem; align-items: center; cursor: pointer;">
        <input type="checkbox" bind:checked={session.roundAmounts} />
        Round amounts to nearest 100 (general advice)
      </label>
    </div>

    <button type="button" onclick={() => (showPromptEditor = !showPromptEditor)} style="font-size: 0.8rem;">
      {showPromptEditor ? 'Hide Prompt Wrapper Editor' : 'Customize PROMPT.md Wrapper…'}
    </button>

    {#if showPromptEditor}
      <textarea
        rows="7"
        placeholder={bundle.preamble}
        bind:value={session.customPreamble}
        style="width: 100%; font-size: 0.76rem; font-family: monospace;"
      ></textarea>
    {/if}

    <div style="border-top: 1px solid var(--border); padding-top: 0.6rem; font-size: 0.8rem;">
      <strong>Replacements by Type ({bundle.totalReplacements})</strong>
      <div style="display: flex; flex-wrap: wrap; gap: 0.3rem; margin-top: 0.4rem;">
        {#each Object.entries(bundle.replacementCounts) as [type, count]}
          <span style="padding: 0.15rem 0.45rem; border-radius: 4px; background: var(--bg-elevated); border: 1px solid var(--border); font-size: 0.74rem;">
            {type}: <strong>{count}</strong>
          </span>
        {/each}
      </div>
    </div>

    <div style="margin-top: auto; border-top: 1px solid var(--border); padding-top: 0.65rem; display: flex; flex-direction: column; gap: 0.45rem;">
      <label style="display: flex; gap: 0.45rem; align-items: flex-start; font-size: 0.8rem; cursor: pointer;">
        <input type="checkbox" bind:checked={previewReviewed} />
        <span>I have reviewed the highlighted preview on the right (provider retention rules still apply to exported text).</span>
      </label>

      <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
        <button type="button" class="primary" disabled={!canExport} onclick={() => void copyOutput()} style="flex: 1;">
          {copyFeedback || 'Copy Output'}
        </button>
        <button
          type="button"
          disabled={!canExport}
          onclick={() =>
            void downloadFile(
              format === 'json' ? 'documents_anon.json' : 'documents.md',
              displayedOutput,
              format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8',
            )}
        >
          Download
        </button>
        <button
          type="button"
          disabled={!canExport}
          onclick={() => void downloadFile('PROMPT.md', bundle.preamble)}
          title="Download standalone PROMPT.md file"
        >
          PROMPT.md
        </button>
      </div>
    </div>
  </aside>

  <div style="background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.9rem; overflow: auto;">
    {#if session.docs.length === 0}
      <p style="color: var(--text-muted);">Load documents first to preview anonymized LLM output.</p>
    {:else}
      <pre style="margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 0.83rem; line-height: 1.5;">{@html highlightedHtml}</pre>
    {/if}
  </div>
</section>
