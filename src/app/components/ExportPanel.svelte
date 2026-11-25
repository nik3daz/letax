<script lang="ts">
  import { buildRedactedPdf } from '../../anonymize/redacted-pdf';
  import { buildLlmBundle } from '../../bundle/builder';
  import { sha256Hex } from '../../core/util';
  import { verifyRedactedPdf, type PdfVerificationReport } from '../../verify/pdf-gate';
  import { renderRawMarkdownHighlightedHtml } from '../markdown';
  import { session } from '../state.svelte';
  import MarkdownPreview from './MarkdownPreview.svelte';

  type OutputFormat = 'markdown' | 'json' | 'plain';

  let format = $state<OutputFormat>('markdown');
  let previewTarget = $state<'docs' | 'xlsx'>('docs');
  let showPromptEditor = $state<boolean>(false);
  let previewReviewed = $state<boolean>(false);
  let copyFeedback = $state<string>('');

  // Secondary M9 visual redacted PDF state
  let redactingPdf = $state<boolean>(false);
  let selectedRedactDocId = $state<string>('');
  let pdfGateStatus = $state<PdfVerificationReport | null>(null);

  const bundle = $derived(session.exportBundle);
  const gate = $derived(session.verificationReport);
  const xlsxAnon = $derived(session.leadSheetAnon);

  const xlsxGatePassed = $derived(!xlsxAnon || xlsxAnon.verification.passed);
  const allGatesPassed = $derived(gate.passed && xlsxGatePassed);

  const displayedOutput = $derived(
    format === 'markdown' ? bundle.markdown : format === 'json' ? bundle.json : bundle.plainText,
  );

  const canExport = $derived(
    (session.sourceDocs.length > 0 || Boolean(xlsxAnon)) && allGatesPassed && previewReviewed,
  );

  const highlightedNonMarkdownHtml = $derived(renderRawMarkdownHighlightedHtml(displayedOutput, true));

  async function recordAudit(fileName: string, data: string | Uint8Array) {
    if (session.onExportAuditHook) {
      const hash = await sha256Hex(data);
      await session.onExportAuditHook([{ name: fileName, sha256: hash }], [...session.combinedTagMap.keys()]);
    }
  }

  function triggerDownload(name: string, blob: Blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function copyOutput() {
    if (!canExport) return;
    await navigator.clipboard.writeText(displayedOutput);
    await recordAudit(`clipboard.${format}`, displayedOutput);
    copyFeedback = 'Copied!';
    setTimeout(() => (copyFeedback = ''), 2200);
  }

  async function downloadTextFile(name: string, content: string, mime = 'text/markdown;charset=utf-8') {
    if (!canExport) return;
    await recordAudit(name, content);
    triggerDownload(name, new Blob([content], { type: mime }));
  }

  async function downloadLeadSheetAnon() {
    if (!canExport || !xlsxAnon) return;
    await recordAudit('leadsheet_anon.xlsx', xlsxAnon.anonXlsxBytes);
    triggerDownload(
      'leadsheet_anon.xlsx',
      new Blob([xlsxAnon.anonXlsxBytes as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    );
  }

  async function downloadZipBundle() {
    if (!canExport) return;
    const built = await buildLlmBundle({ docExport: bundle, leadSheet: xlsxAnon ?? undefined });
    await recordAudit('letax_bundle.zip', built.zipBytes);
    triggerDownload('letax_bundle.zip', new Blob([built.zipBytes as BlobPart], { type: 'application/zip' }));
  }

  async function exportRedactedPdfForActiveDoc() {
    const targetDoc =
      session.sourceDocs.find((d) => d.ingested.meta.id === selectedRedactDocId) ??
      session.sourceDocs[0];
    if (!targetDoc) return;
    redactingPdf = true;
    pdfGateStatus = null;
    try {
      const docDets = session.detections.filter((d) => d.docId === targetDoc.ingested.meta.id);
      const res = await buildRedactedPdf({
        rawBytes: targetDoc.rawBytes,
        ingested: targetDoc.ingested,
        detections: docDets,
        tagForDetection: (d) => session.tagForDetection(d),
        options: {
          dpi: 144,
          burnLabels: true,
          normalizeNameBoxWidths: true,
          password: targetDoc.password,
        },
      });

      const report = await verifyRedactedPdf({
        redactedPdfBytes: res.pdfBytes,
        acceptedDetections: docDets,
        burnedBoxes: res.burnedBoxes,
        pageBitmaps: res.pageBitmaps,
        dpi: 144,
        extraForbiddenStrings: session.vaultSeeds.map((s) => s.value),
      });
      pdfGateStatus = report;
      if (report.passed) {
        const safeOutName = `${targetDoc.ingested.meta.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_redacted.pdf`;
        await recordAudit(safeOutName, res.pdfBytes);
        triggerDownload(safeOutName, new Blob([res.pdfBytes as BlobPart], { type: 'application/pdf' }));
      }
    } finally {
      redactingPdf = false;
    }
  }
</script>

<section style="display: grid; grid-template-columns: 360px 1fr; gap: 0.85rem; height: 100%; overflow: hidden;">
  <aside style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.7rem; overflow-y: auto;">
    <h2 style="margin: 0; font-size: 1rem;">Step 3 — Export LLM Bundle &amp; Gates</h2>

    <div style="padding: 0.6rem 0.75rem; border-radius: 6px; border: 1px solid {gate.passed ? 'var(--ok)' : 'var(--danger)'}; background: {gate.passed ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.15)'}; font-size: 0.8rem;">
      {#if gate.passed}
        <strong style="color: var(--ok);">Verification Gate PASSED</strong>
        <div style="color: var(--text-muted); margin-top: 0.15rem;">
          Text Gate: 0 leaks · {bundle.totalReplacements} span(s) replaced across {session.sourceDocs.length} doc(s).
        </div>
      {:else}
        <strong style="color: var(--danger);">Verification Gate BLOCKED</strong>
        {#if gate.leakedValues.length > 0}
          <div style="margin-top: 0.2rem;">Leaked strings: {gate.leakedValues.join(', ')}</div>
        {/if}
        {#if gate.residualDetections.length > 0}
          <div style="margin-top: 0.2rem;">
            Unredacted hits: {gate.residualDetections.map((r) => `${r.type}(${r.text})`).join(', ')}
          </div>
        {/if}
      {/if}
    </div>

    {#if xlsxAnon}
      <div style="padding: 0.55rem 0.75rem; border-radius: 6px; border: 1px solid {xlsxAnon.verification.passed ? 'var(--ok)' : 'var(--danger)'}; background: {xlsxAnon.verification.passed ? 'rgba(34,197,94,0.10)' : 'rgba(239,68,68,0.15)'}; font-size: 0.79rem;">
        <strong style="color: {xlsxAnon.verification.passed ? 'var(--ok)' : 'var(--danger)'};">
          XLSX Verification Gate {xlsxAnon.verification.passed ? 'PASSED' : 'BLOCKED'}
        </strong>
        <div style="color: var(--text-muted); margin-top: 0.15rem;">
          <code>leadsheet_anon.xlsx</code> · {xlsxAnon.detections.filter((d) => d.status !== 'rejected').length} cell span(s) scrubbed · docProps blanked
        </div>
      </div>
    {/if}

    <div style="display: flex; flex-direction: column; gap: 0.42rem; font-size: 0.82rem;">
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

      {#if session.salyReport?.promptCarryoverMarkdown}
        <label style="display: flex; gap: 0.45rem; align-items: center; cursor: pointer;">
          <input type="checkbox" bind:checked={session.includeSalyInPrompt} />
          Include SALY prior-year checklist in <code>PROMPT.md</code>
        </label>
      {/if}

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

    <button type="button" onclick={() => (showPromptEditor = !showPromptEditor)} style="font-size: 0.78rem;">
      {showPromptEditor ? 'Hide Prompt Wrapper Editor' : 'Customize PROMPT.md Wrapper…'}
    </button>

    {#if showPromptEditor}
      <textarea
        rows="6"
        placeholder={bundle.preamble}
        bind:value={session.customPreamble}
        style="width: 100%; font-size: 0.75rem; font-family: monospace;"
      ></textarea>
    {/if}

    <div style="border-top: 1px solid var(--border); padding-top: 0.55rem; font-size: 0.78rem; display: flex; flex-direction: column; gap: 0.35rem;">
      <strong>Secondary Visual Redacted PDF (M9)</strong>
      {#if session.sourceDocs.length > 1}
        <select bind:value={selectedRedactDocId} aria-label="Document for redacted PDF export" style="font-size: 0.75rem;">
          {#each session.sourceDocs as sd, idx}
            <option value={sd.ingested.meta.id}>[DOC-{idx + 1}] {sd.ingested.meta.fileName}</option>
          {/each}
        </select>
      {/if}
      <div style="display: flex; gap: 0.4rem; align-items: center;">
        <button
          type="button"
          disabled={session.sourceDocs.length === 0 || redactingPdf}
          onclick={() => void exportRedactedPdfForActiveDoc()}
          style="font-size: 0.76rem;"
        >
          {redactingPdf ? 'Burning & Verifying…' : 'Export Redacted PDF (4-Stage Gate)'}
        </button>
        {#if pdfGateStatus}
          <span style="color: {pdfGateStatus.passed ? 'var(--ok)' : 'var(--danger)'}; font-size: 0.74rem; font-weight: 600;">
            {pdfGateStatus.passed ? 'PDF Gate OK' : 'PDF Blocked'}
          </span>
        {/if}
      </div>
    </div>

    <div style="margin-top: auto; border-top: 1px solid var(--border); padding-top: 0.6rem; display: flex; flex-direction: column; gap: 0.45rem;">
      <label style="display: flex; gap: 0.45rem; align-items: flex-start; font-size: 0.78rem; cursor: pointer;">
        <input type="checkbox" bind:checked={previewReviewed} />
        <span>I reviewed the anonymized preview on the right before exporting to an external LLM.</span>
      </label>

      {#if xlsxAnon}
        <button type="button" class="primary" disabled={!canExport} onclick={() => void downloadLeadSheetAnon()}>
          1. Download leadsheet_anon.xlsx
        </button>
      {/if}

      <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
        <button
          type="button"
          class={xlsxAnon ? '' : 'primary'}
          disabled={!canExport}
          onclick={() =>
            void downloadTextFile(
              format === 'json' ? 'documents_anon.json' : 'documents.md',
              format === 'markdown' ? bundle.documentsOnlyMarkdown || displayedOutput : displayedOutput,
              format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8',
            )}
          style="flex: 1;"
        >
          {xlsxAnon ? '2. documents.md' : 'Download documents.md'}
        </button>
        <button
          type="button"
          disabled={!canExport}
          onclick={() => void downloadTextFile('PROMPT.md', bundle.preamble)}
        >
          {xlsxAnon ? '3. PROMPT.md' : 'PROMPT.md'}
        </button>
      </div>

      <div style="display: flex; gap: 0.35rem;">
        <button type="button" disabled={!canExport} onclick={() => void copyOutput()} style="flex: 1; font-size: 0.78rem;">
          {copyFeedback || 'Copy Combined Output'}
        </button>
        <button type="button" disabled={!canExport} onclick={() => void downloadZipBundle()} style="font-size: 0.78rem;">
          Bundle .ZIP
        </button>
      </div>
    </div>
  </aside>

  <div style="background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.65rem; overflow: hidden; display: flex; flex-direction: column; gap: 0.5rem;">
    {#if xlsxAnon}
      <div style="display: flex; gap: 0.35rem; align-items: center; font-size: 0.78rem;">
        <button
          type="button"
          class={previewTarget === 'docs' ? 'primary' : ''}
          onclick={() => (previewTarget = 'docs')}
          style="padding: 0.25rem 0.6rem;"
        >
          Source Packet (documents.md + PROMPT.md)
        </button>
        <button
          type="button"
          class={previewTarget === 'xlsx' ? 'primary' : ''}
          onclick={() => (previewTarget = 'xlsx')}
          style="padding: 0.25rem 0.6rem;"
        >
          Lead Sheet Grid (leadsheet_anon.xlsx)
        </button>
      </div>
    {/if}

    {#if session.sourceDocs.length === 0 && !xlsxAnon}
      <p style="margin: 0.4rem; color: var(--text-muted);">Load documents or a lead sheet in Step 1 first to preview anonymized LLM artifacts.</p>
    {:else if previewTarget === 'xlsx' && xlsxAnon}
      <div style="flex: 1; min-height: 0;">
        <MarkdownPreview markdown={xlsxAnon.markdownTables} title="Anonymized Lead Sheet Grid Preview" />
      </div>
    {:else if format === 'markdown'}
      <div style="flex: 1; min-height: 0;">
        <MarkdownPreview markdown={displayedOutput} title="Anonymized Packet Preview (documents.md + PROMPT.md)" />
      </div>
    {:else}
      <div style="flex: 1; overflow: auto; padding: 0.5rem;">
        <pre style="margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 0.83rem; line-height: 1.5;">{@html highlightedNonMarkdownHtml}</pre>
      </div>
    {/if}
  </div>
</section>
