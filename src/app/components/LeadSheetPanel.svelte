<script lang="ts">
  import { buildLlmBundle } from '../../bundle/builder';
  import { sha256Hex } from '../../core/util';
  import { anonymizeLeadSheetXlsx, type AnonymizedLeadSheetResult } from '../../xlsx/leadsheet';
  import {
    reidentifyLeadSheetMergeMode,
    reidentifyLeadSheetPatchMode,
    type ReidentifyLeadSheetResult,
  } from '../../xlsx/reidentify-xlsx';
  import { generateSyntheticLeadSheetXlsx } from '../../xlsx/synthetic-leadsheet';
  import { session } from '../state.svelte';
  import MarkdownPreview from './MarkdownPreview.svelte';

  let originalXlsxBytes = $state<Uint8Array | null>(null);
  let originalFileName = $state<string>('');
  let allowStripMacros = $state<boolean>(false);
  let anonResult = $state<AnonymizedLeadSheetResult | null>(null);

  let returnMode = $state<'patch' | 'merge'>('patch');
  let pastedTable = $state<string>('');
  let reidentResult = $state<ReidentifyLeadSheetResult | null>(null);
  let errorMsg = $state<string>('');

  let leadInputEl = $state<HTMLInputElement | null>(null);
  let filledInputEl = $state<HTMLInputElement | null>(null);

  const mergedLookup = $derived.by(() => {
    const m = new Map<string, string>(session.combinedTagMap);
    if (anonResult) {
      for (const [k, v] of anonResult.tagMap.entries()) {
        m.set(k, v);
      }
    }
    return m;
  });

  async function processOriginalXlsx(bytes: Uint8Array, name: string) {
    errorMsg = '';
    reidentResult = null;
    try {
      originalXlsxBytes = bytes;
      originalFileName = name;
      anonResult = await anonymizeLeadSheetXlsx(bytes, {
        taxYear: session.taxYear,
        allowStripMacros,
        seeds: session.vaultSeeds,
        vaultTagMap: session.vaultTagMap,
        existingEntities: session.entities,
        existingTagMap: session.combinedTagMap,
      });
    } catch (err) {
      anonResult = null;
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  async function loadSampleLeadSheet() {
    const bytes = await generateSyntheticLeadSheetXlsx();
    await processOriginalXlsx(bytes, 'sample_leadsheet_2025.xlsx');
  }

  function downloadBytes(name: string, bytes: Uint8Array, mime: string) {
    const blob = new Blob([bytes as BlobPart], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function downloadBundleZip() {
    if (!anonResult || !anonResult.verification.passed) return;
    const bundle = await buildLlmBundle({ docExport: session.exportBundle, leadSheet: anonResult });
    if (session.onExportAuditHook) {
      const h = await sha256Hex(bundle.zipBytes);
      await session.onExportAuditHook([{ name: 'letax_bundle.zip', sha256: h }], [...mergedLookup.keys()]);
    }
    downloadBytes('letax_bundle.zip', bundle.zipBytes, 'application/zip');
  }

  async function downloadBundleMd() {
    if (!anonResult || !anonResult.verification.passed) return;
    const bundle = await buildLlmBundle({ docExport: session.exportBundle, leadSheet: anonResult });
    downloadBytes('bundle.md', new TextEncoder().encode(bundle.bundleMd), 'text/markdown;charset=utf-8');
  }

  async function handleFilledUpload(files: FileList | null) {
    if (!files || files.length === 0) return;
    errorMsg = '';
    try {
      const f = files[0];
      const lower = f.name.toLowerCase();
      if (lower.endsWith('.csv')) {
        if (!originalXlsxBytes) throw new Error('Load the original .xlsx lead sheet first to merge CSV values.');
        const txt = await f.text();
        reidentResult = await reidentifyLeadSheetMergeMode(
          { kind: 'csv', text: txt },
          mergedLookup,
          originalXlsxBytes,
        );
      } else {
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (returnMode === 'merge' && originalXlsxBytes) {
          reidentResult = await reidentifyLeadSheetMergeMode(
            { kind: 'xlsx', bytes },
            mergedLookup,
            originalXlsxBytes,
          );
        } else {
          reidentResult = await reidentifyLeadSheetPatchMode(
            bytes,
            mergedLookup,
            originalXlsxBytes ?? undefined,
          );
        }
      }
      if (reidentResult && session.onReidentAuditHook) {
        const outHash = await sha256Hex(reidentResult.outputXlsxBytes);
        await session.onReidentAuditHook('xlsx_return', outHash, reidentResult.diff.unknownTags);
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleMergeMarkdownTable() {
    if (!originalXlsxBytes || !pastedTable.trim()) return;
    errorMsg = '';
    try {
      reidentResult = await reidentifyLeadSheetMergeMode(
        { kind: 'markdown', text: pastedTable },
        mergedLookup,
        originalXlsxBytes,
      );
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }
</script>

<section style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.85rem; height: 100%; overflow: hidden;">
  <div style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.7rem;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <h2 style="margin: 0; font-size: 1rem;">Step 1 — Anonymize Outbound Lead Sheet (.xlsx)</h2>
      <div style="display: flex; gap: 0.4rem;">
        <input
          bind:this={leadInputEl}
          type="file"
          accept=".xlsx,.xlsm"
          style="display: none;"
          onchange={async (e) => {
            const f = (e.currentTarget as HTMLInputElement).files?.[0];
            if (f) await processOriginalXlsx(new Uint8Array(await f.arrayBuffer()), f.name);
          }}
        />
        <button type="button" onclick={() => leadInputEl?.click()}>Load .xlsx</button>
        <button type="button" onclick={() => void loadSampleLeadSheet()}>Sample Lead Sheet</button>
      </div>
    </div>

    <label style="display: flex; gap: 0.45rem; align-items: center; font-size: 0.8rem; color: var(--text-muted); cursor: pointer;">
      <input type="checkbox" bind:checked={allowStripMacros} />
      Strip VBA macros (<code>vbaProject.bin</code>) if a <code>.xlsm</code> is loaded (rejected by default)
    </label>

    {#if errorMsg}
      <div style="padding: 0.5rem 0.7rem; border-radius: 6px; border: 1px solid var(--danger); background: rgba(239,68,68,0.14); font-size: 0.82rem;">
        {errorMsg}
      </div>
    {/if}

    {#if anonResult}
      <div style="padding: 0.6rem 0.75rem; border-radius: 6px; border: 1px solid {anonResult.verification.passed ? 'var(--ok)' : 'var(--danger)'}; background: {anonResult.verification.passed ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.15)'}; font-size: 0.82rem;">
        <strong style="color: {anonResult.verification.passed ? 'var(--ok)' : 'var(--danger)'};">
          XLSX Verification Gate {anonResult.verification.passed ? 'PASSED' : 'BLOCKED'}
        </strong>
        <div style="color: var(--text-muted); margin-top: 0.2rem;">
          Source: <code>{originalFileName}</code> → <code>leadsheet_anon.xlsx</code> ·
          {anonResult.detections.length} PII cell span(s) scrubbed · docProps blanked
        </div>
        {#if !anonResult.verification.passed}
          <div style="margin-top: 0.35rem; font-size: 0.78rem; color: #fecaca;">
            {#if anonResult.verification.structuralErrors.length > 0}
              <div>Structural: {anonResult.verification.structuralErrors.join('; ')}</div>
            {/if}
            {#if anonResult.verification.leakedParts.length > 0}
              <div>
                Remaining matches ({anonResult.verification.leakedParts.length}):
                {anonResult.verification.leakedParts.slice(0, 6).map((l) => `${l.part} ("${l.match}")`).join(', ')}
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <div style="display: flex; gap: 0.45rem; flex-wrap: wrap;">
        <button
          type="button"
          class="primary"
          disabled={!anonResult.verification.passed}
          onclick={() =>
            downloadBytes(
              'leadsheet_anon.xlsx',
              anonResult!.anonXlsxBytes,
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            )}
        >
          Download leadsheet_anon.xlsx
        </button>
        <button
          type="button"
          disabled={!anonResult.verification.passed}
          onclick={() => void downloadBundleZip()}
          title="ZIP with leadsheet_anon.xlsx + documents.md + PROMPT.md"
        >
          Download Bundle .ZIP
        </button>
        <button
          type="button"
          disabled={!anonResult.verification.passed}
          onclick={() => void downloadBundleMd()}
          title="Single-file Markdown fallback for text-only LLMs"
        >
          Download bundle.md
        </button>
      </div>

      <div style="flex: 1; min-height: 220px; display: flex; flex-direction: column;">
        <MarkdownPreview
          markdown={anonResult.markdownTables}
          title="Anonymized Lead Sheet Grid Preview"
        />
      </div>
    {:else}
      <p style="color: var(--text-muted); font-size: 0.85rem;">
        Load a client Excel lead sheet to strip author/company metadata, external links, and cell PII while keeping formulas and styles intact.
      </p>
    {/if}
  </div>

  <div style="padding: 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.7rem;">
    <h2 style="margin: 0; font-size: 1rem;">Step 2 — Re-identify Filled Lead Sheet</h2>

    <div style="display: flex; gap: 0.75rem; align-items: center; font-size: 0.82rem;">
      <label style="display: flex; gap: 0.35rem; align-items: center; cursor: pointer;">
        <input type="radio" name="reidmode" value="patch" bind:group={returnMode} />
        Patch returned .xlsx in place
      </label>
      <label style="display: flex; gap: 0.35rem; align-items: center; cursor: pointer;">
        <input type="radio" name="reidmode" value="merge" bind:group={returnMode} />
        Merge values into original .xlsx (protects formulas &amp; styles)
      </label>
    </div>

    <div style="display: flex; gap: 0.45rem; align-items: center;">
      <input
        bind:this={filledInputEl}
        type="file"
        accept=".xlsx,.csv"
        style="display: none;"
        onchange={(e) => void handleFilledUpload((e.currentTarget as HTMLInputElement).files)}
      />
      <button type="button" class="primary" onclick={() => filledInputEl?.click()}>
        Upload Filled .xlsx or .csv
      </button>
      <span style="font-size: 0.78rem; color: var(--text-muted);">
        ({mergedLookup.size} tag mappings ready)
      </span>
    </div>

    <div style="display: flex; gap: 0.4rem; align-items: flex-start;">
      <textarea
        rows="3"
        placeholder="Or paste a Markdown table returned by Gemini/ChatGPT to merge into original .xlsx..."
        bind:value={pastedTable}
        style="flex: 1; font-size: 0.78rem;"
      ></textarea>
      <button
        type="button"
        disabled={!originalXlsxBytes || !pastedTable.trim()}
        onclick={() => void handleMergeMarkdownTable()}
      >
        Merge Table
      </button>
    </div>

    {#if reidentResult}
      <div style="padding: 0.65rem 0.75rem; border-radius: 6px; background: var(--bg-elevated); border: 1px solid var(--border); font-size: 0.81rem; display: flex; flex-direction: column; gap: 0.35rem;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <strong>
            Restored {reidentResult.diff.restoredCount} tag(s) ·
            {reidentResult.diff.filledCells.length} filled ·
            {reidentResult.diff.modifiedCells.length} modified
          </strong>
          <button
            type="button"
            class="primary"
            onclick={() =>
              downloadBytes(
                'leadsheet_final.xlsx',
                reidentResult!.outputXlsxBytes,
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              )}
          >
            Download leadsheet_final.xlsx
          </button>
        </div>

        {#if reidentResult.diff.formulaOverwrites.length > 0}
          <div style="color: var(--warn);">
            Formula overwrite alert ({reidentResult.diff.formulaOverwrites.length}):
            {reidentResult.diff.formulaOverwrites.map((f) => `${f.sheet}!${f.cellRef} (=${f.formula})`).join(', ')}
          </div>
        {/if}

        {#if reidentResult.diff.unknownTags.length > 0}
          <div style="color: var(--warn);">
            Unknown tags left untouched: <code>{reidentResult.diff.unknownTags.join(', ')}</code>
          </div>
        {/if}

        <div style="max-height: 220px; overflow-y: auto; margin-top: 0.3rem; font-size: 0.76rem; color: var(--text-muted);">
          {#each reidentResult.diff.filledCells as c}
            <div>+ <strong>{c.sheet}!{c.cellRef}</strong> = <code>{c.after}</code></div>
          {/each}
          {#each reidentResult.diff.modifiedCells as c}
            <div>Δ <strong>{c.sheet}!{c.cellRef}</strong>: <code>{c.before}</code> → <code>{c.after}</code></div>
          {/each}
        </div>
      </div>
    {/if}
  </div>
</section>
