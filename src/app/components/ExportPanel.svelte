<script lang="ts">
  import { buildRedactedPdf } from '../../anonymize/redacted-pdf';
  import { buildLlmBundle } from '../../bundle/builder';
  import type { PiiType } from '../../core/types';
  import { sha256Hex } from '../../core/util';
  import { verifyRedactedPdf, type PdfVerificationReport } from '../../verify/pdf-gate';
  import { renderRawMarkdownHighlightedHtml } from '../markdown';
  import { session, type WarningIssueLocation } from '../state.svelte';
  import MarkdownPreview from './MarkdownPreview.svelte';

  type OutputFormat = 'markdown' | 'json' | 'plain';

  let format = $state<OutputFormat>('markdown');
  let previewTarget = $state<'docs' | 'xlsx'>('docs');
  let showPromptEditor = $state<boolean>(false);
  let previewReviewed = $state<boolean>(false);
  let copyFeedback = $state<string>('');
  let pdfDownloadMessage = $state<string>('');

  // Visual redacted PDF state
  let redactingPdf = $state<boolean>(false);
  let selectedRedactDocId = $state<string>('');
  let pdfGateStatus = $state<PdfVerificationReport | null>(null);

  const bundle = $derived(session.exportBundle);
  const gate = $derived(session.verificationReport);
  const xlsxAnon = $derived(session.leadSheetAnon);

  interface AdvisoryWarningItem {
    label: string;
    type?: PiiType;
    text: string;
    location: WarningIssueLocation | null;
  }

  function friendlyWarningLabel(type: PiiType): string {
    switch (type) {
      case 'PERSON':
        return 'Name';
      case 'ORG':
        return 'Company';
      case 'ADDRESS':
      case 'ZIP':
        return 'Address';
      case 'EMAIL':
        return 'Email';
      case 'PHONE':
        return 'Phone';
      case 'DOB':
        return 'Birth Date';
      default:
        return type;
    }
  }

  const advisoryWarnings = $derived.by<AdvisoryWarningItem[]>(() => {
    const items: AdvisoryWarningItem[] = [];
    const seen = new Set<string>();
    for (const v of gate.leakedValues) {
      const key = `leak:${v.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ label: 'Still visible', text: v, location: session.locateIssueInDocs(v) });
    }
    for (const r of gate.residualDetections) {
      const key = `${r.type}:${r.text.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        label: session.debugMode ? r.type : friendlyWarningLabel(r.type),
        type: r.type,
        text: r.text,
        location: session.locateIssueInDocs(r.text, r.type),
      });
    }
    return items;
  });

  const displayedOutput = $derived(
    format === 'markdown' ? bundle.markdown : format === 'json' ? bundle.json : bundle.plainText,
  );

  // Safety check is advisory only — always allow downloading/copying whenever files are loaded
  const canExport = $derived(
    (session.sourceDocs.length > 0 || Boolean(xlsxAnon)) &&
      (!session.debugMode || previewReviewed),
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

  async function copyOutput(textToCopy = displayedOutput) {
    if (!canExport) return;
    await navigator.clipboard.writeText(textToCopy);
    await recordAudit(`clipboard.${format}`, textToCopy);
    session.logExportAction('export_text', session.sourceDocs.length);
    copyFeedback = '✓ Copied to clipboard!';
    setTimeout(() => (copyFeedback = ''), 2400);
  }

  async function downloadEditLog() {
    const json = await session.exportEditLogJson();
    const dateStamp = new Date().toISOString().slice(0, 10);
    triggerDownload(`letax-edit-log-${dateStamp}.json`, new Blob([json], { type: 'application/json;charset=utf-8' }));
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

  async function exportRedactedPdfForDocs(onlySelected: boolean) {
    const targets = onlySelected
      ? [
          session.sourceDocs.find((d) => d.ingested.meta.id === selectedRedactDocId) ??
            session.sourceDocs[0],
        ].filter(Boolean)
      : session.sourceDocs;
    if (targets.length === 0) return;

    redactingPdf = true;
    pdfGateStatus = null;
    pdfDownloadMessage = '';

    try {
      for (let i = 0; i < targets.length; i++) {
        const targetDoc = targets[i];
        pdfDownloadMessage =
          targets.length > 1
            ? `Creating redacted PDF ${i + 1} of ${targets.length}…`
            : 'Creating redacted PDF…';

        const docDets = session.detections.filter((d) => d.docId === targetDoc.ingested.meta.id);
        const res = await buildRedactedPdf({
          rawBytes: targetDoc.rawBytes,
          ingested: targetDoc.ingested,
          detections: docDets,
          tagForDetection: (d) => session.tagForDetection(d),
          options: {
            dpi: 150,
            burnLabels: true,
            normalizeNameBoxWidths: false,
            password: targetDoc.password,
          },
        });

        const report = await verifyRedactedPdf({
          redactedPdfBytes: res.pdfBytes,
          acceptedDetections: docDets,
          burnedBoxes: res.burnedBoxes,
          pageBitmaps: res.pageBitmaps,
          dpi: 150,
          extraForbiddenStrings: session.allSeeds.map((s) => s.value),
        });
        pdfGateStatus = report;

        // Always allow downloading the redacted PDF; surface any safety-check findings as advisory warnings
        const base = targetDoc.ingested.meta.fileName.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
        const safeOutName = `${base || `document_${i + 1}`}_redacted.pdf`;
        await recordAudit(safeOutName, res.pdfBytes);
        triggerDownload(safeOutName, new Blob([res.pdfBytes as BlobPart], { type: 'application/pdf' }));
      }
      session.logExportAction('export_pdf', targets.length);
      pdfDownloadMessage =
        pdfGateStatus && !pdfGateStatus.passed
          ? `Downloaded ${targets.length > 1 ? `${targets.length} redacted PDFs` : 'redacted PDF'} (check warnings above).`
          : targets.length > 1
            ? `✓ Downloaded ${targets.length} redacted PDFs!`
            : '✓ Redacted PDF downloaded!';
      setTimeout(() => (pdfDownloadMessage = ''), 4500);
    } finally {
      redactingPdf = false;
    }
  }
</script>

{#if !session.debugMode}
  <!-- SIMPLE MODE: Calm, obvious 2-card Download PDF + Copy Text screen -->
  <section style="height: 100%; overflow-y: auto; padding: 0.5rem;">
    <div style="max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 0.9rem; height: 100%;">
      {#if session.sourceDocs.length === 0}
        <div style="padding: 2rem; text-align: center; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 10px; color: var(--text-muted);">
          <p style="margin: 0 0 0.75rem;">No files added yet. Add a PDF or scan in Step 1 first.</p>
          <button type="button" class="primary" onclick={() => (session.activeTab = 'intake')}>Go to 1. Add Files</button>
        </div>
      {:else}
        <div style="padding: 0.75rem 1rem; border-radius: 10px; border: 1px solid {gate.passed ? 'var(--ok)' : 'var(--warn)'}; background: {gate.passed ? 'rgba(34,197,94,0.12)' : 'rgba(245,158,11,0.12)'}; display: flex; justify-content: space-between; align-items: flex-start; gap: 0.75rem; flex-wrap: wrap;">
          {#if gate.passed}
            <div>
              <strong style="color: var(--ok); font-size: 0.95rem;">✓ Ready to share</strong>
              <span style="font-size: 0.84rem; color: var(--text-muted); margin-left: 0.5rem;">
                {bundle.totalReplacements} sensitive item{bundle.totalReplacements === 1 ? '' : 's'} hidden across {session.sourceDocs.length} file{session.sourceDocs.length === 1 ? '' : 's'}.
              </span>
            </div>
          {:else}
            <div style="flex: 1; min-width: 240px;">
              <strong style="color: var(--warn); font-size: 0.95rem;">
                Heads up — safety check spotted {advisoryWarnings.length} possible unhidden item{advisoryWarnings.length === 1 ? '' : 's'}
              </strong>
              <div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 0.15rem;">
                Click any item below to jump straight to it on the page, or download/copy anyway.
              </div>
              {#if advisoryWarnings.length > 0}
                <div style="margin-top: 0.45rem; display: flex; flex-direction: column; gap: 0.28rem; max-height: 150px; overflow-y: auto; padding-right: 0.2rem;">
                  {#each advisoryWarnings as item}
                    <button
                      type="button"
                      data-warning-item="true"
                      onclick={() => session.jumpToWarningIssue(item.text, item.type)}
                      title="Jump to this item on the document page"
                      style="display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; text-align: left; padding: 0.3rem 0.55rem; border-radius: 6px; background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(245, 158, 11, 0.35); color: var(--text); font-size: 0.81rem; cursor: pointer;"
                    >
                      <span style="display: inline-flex; align-items: center; gap: 0.4rem; min-width: 0;">
                        <span style="font-size: 0.72rem; font-weight: 700; color: var(--warn); white-space: nowrap;">{item.label}</span>
                        <code style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{item.text}</code>
                      </span>
                      <span style="font-size: 0.73rem; color: var(--accent); white-space: nowrap;">
                        {#if item.location}
                          {session.sourceDocs.length > 1 ? `${item.location.docName} · ` : ''}Page {item.location.pageIndex + 1} →
                        {:else}
                          Inspect →
                        {/if}
                      </span>
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
            <button type="button" onclick={() => (session.activeTab = 'review')}>
              ← Back to Review
            </button>
          {/if}
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.9rem;">
          <!-- Card 1: Download Redacted PDF(s) -->
          <div style="padding: 1.1rem; border-radius: 10px; background: var(--bg-panel); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.55rem;">
            <strong style="font-size: 1rem;">Download Redacted PDF{session.sourceDocs.length > 1 ? 's' : ''}</strong>
            <p style="margin: 0; font-size: 0.83rem; color: var(--text-muted);">
              Permanently covers every dark box on the pages (nothing hidden underneath). Great for uploading directly to ChatGPT or Gemini.
            </p>
            <div style="margin-top: auto; padding-top: 0.45rem; display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
              <button
                type="button"
                class="primary"
                disabled={redactingPdf || session.sourceDocs.length === 0}
                onclick={() => void exportRedactedPdfForDocs(false)}
                style="padding: 0.55rem 1.05rem; font-size: 0.88rem;"
              >
                {redactingPdf
                  ? 'Creating PDF…'
                  : session.sourceDocs.length > 1
                    ? `Download All ${session.sourceDocs.length} Redacted PDFs`
                    : 'Download Redacted PDF'}
              </button>
              {#if pdfDownloadMessage}
                <span style="font-size: 0.8rem; color: var(--ok); font-weight: 600;">{pdfDownloadMessage}</span>
              {/if}
            </div>
          </div>

          <!-- Card 2: Copy Anonymized Text -->
          <div style="padding: 1.1rem; border-radius: 10px; background: var(--bg-panel); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.55rem;">
            <strong style="font-size: 1rem;">Copy Anonymized Text</strong>
            <p style="margin: 0; font-size: 0.83rem; color: var(--text-muted);">
              Clean text with names and IDs replaced by labels like <code>[[TAXPAYER]]</code> and all financial numbers kept intact.
            </p>
            <div style="margin-top: auto; padding-top: 0.45rem; display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
              <button
                type="button"
                class="primary"
                disabled={!canExport}
                onclick={() => void copyOutput(bundle.documentsOnlyMarkdown || bundle.markdown)}
                style="padding: 0.55rem 1.05rem; font-size: 0.88rem;"
              >
                {copyFeedback || 'Copy Text for ChatGPT / Gemini'}
              </button>
              <button
                type="button"
                disabled={!canExport}
                onclick={() => void downloadTextFile('redacted_documents.md', bundle.documentsOnlyMarkdown || bundle.markdown)}
                style="padding: 0.55rem 0.85rem; font-size: 0.84rem;"
              >
                Save .md
              </button>
            </div>
          </div>
        </div>

        <div style="flex: 1; min-height: 260px; display: flex; flex-direction: column;">
          <MarkdownPreview
            markdown={bundle.documentsOnlyMarkdown || bundle.markdown}
            title="Preview of Anonymized Text"
            showModeToggle={false}
          />
        </div>

        {#if session.editLogCount > 0}
          <div style="display: flex; justify-content: flex-end; align-items: center; gap: 0.5rem; font-size: 0.76rem; color: var(--text-muted);">
            <span>Want to help improve auto-redaction?</span>
            <button
              type="button"
              onclick={() => void downloadEditLog()}
              style="padding: 0.2rem 0.55rem; font-size: 0.75rem; background: transparent;"
              title="Downloads a privacy-safe log of your manual edits (no filenames or missed client PII included)"
            >
              Download Edit Log ({session.editLogCount})
            </button>
          </div>
        {/if}
      {/if}
    </div>
  </section>
{:else}
  <!-- DEBUG / ADVANCED MODE: Full Export Bundle, Settings, PROMPT.md, XLSX, & 4-Stage Gates -->
  <section style="display: grid; grid-template-columns: 360px 1fr; gap: 0.85rem; height: 100%; overflow: hidden;">
    <aside style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.7rem; overflow-y: auto;">
      <h2 style="margin: 0; font-size: 1rem;">Step 3 — Export LLM Bundle &amp; Gates</h2>

      <div style="padding: 0.6rem 0.75rem; border-radius: 6px; border: 1px solid {gate.passed ? 'var(--ok)' : 'var(--warn)'}; background: {gate.passed ? 'rgba(34,197,94,0.12)' : 'rgba(245,158,11,0.14)'}; font-size: 0.8rem;">
        {#if gate.passed}
          <strong style="color: var(--ok);">Verification Gate PASSED</strong>
          <div style="color: var(--text-muted); margin-top: 0.15rem;">
            Text Gate: 0 leaks · {bundle.totalReplacements} span(s) replaced across {session.sourceDocs.length} doc(s).
          </div>
        {:else}
          <strong style="color: var(--warn);">Verification Gate WARNING (advisory)</strong>
          {#if advisoryWarnings.length > 0}
            <div style="margin-top: 0.35rem; display: flex; flex-direction: column; gap: 0.24rem; max-height: 140px; overflow-y: auto;">
              {#each advisoryWarnings as item}
                <button
                  type="button"
                  data-warning-item="true"
                  onclick={() => session.jumpToWarningIssue(item.text, item.type)}
                  style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; text-align: left; padding: 0.22rem 0.45rem; border-radius: 5px; background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(245, 158, 11, 0.35); color: var(--text); font-size: 0.75rem; cursor: pointer;"
                >
                  <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                    <strong style="color: var(--warn);">{item.label}</strong> <code>{item.text}</code>
                  </span>
                  <span style="color: var(--accent); white-space: nowrap;">
                    {item.location ? `p.${item.location.pageIndex + 1} →` : 'Go →'}
                  </span>
                </button>
              {/each}
            </div>
          {/if}
          <div style="color: var(--text-muted); margin-top: 0.25rem; font-size: 0.74rem;">
            Click any item to jump to it on the page. Export and copy remain enabled below.
          </div>
        {/if}
      </div>

      {#if xlsxAnon}
        <div style="padding: 0.55rem 0.75rem; border-radius: 6px; border: 1px solid {xlsxAnon.verification.passed ? 'var(--ok)' : 'var(--warn)'}; background: {xlsxAnon.verification.passed ? 'rgba(34,197,94,0.10)' : 'rgba(245,158,11,0.14)'}; font-size: 0.79rem;">
          <strong style="color: {xlsxAnon.verification.passed ? 'var(--ok)' : 'var(--warn)'};">
            XLSX Verification Gate {xlsxAnon.verification.passed ? 'PASSED' : 'WARNING'}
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
        <strong>Visual Redacted PDF</strong>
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
            onclick={() => void exportRedactedPdfForDocs(true)}
            style="font-size: 0.76rem;"
          >
            {redactingPdf ? 'Burning & Verifying…' : 'Export Redacted PDF (4-Stage Gate)'}
          </button>
          {#if pdfGateStatus}
            <span style="color: {pdfGateStatus.passed ? 'var(--ok)' : 'var(--warn)'}; font-size: 0.74rem; font-weight: 600;">
              {pdfGateStatus.passed ? 'PDF Gate OK' : 'PDF Warnings (downloaded)'}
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
{/if}
