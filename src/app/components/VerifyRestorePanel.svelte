<script lang="ts">
  import JSZip from 'jszip';
  import { sha256Hex } from '../../core/util';
  import {
    reidentifyLeadSheetMergeMode,
    reidentifyLeadSheetPatchMode,
    type ReidentifyLeadSheetResult,
    type ReturnedSheetSource,
    upsertWorksheetCellXml,
    upsertWorksheetFormulaCellXml,
  } from '../../xlsx/reidentify-xlsx';
  import { verifyReturnedLeadSheet, type Step4VerificationReport } from '../../xlsx/step4-verify';
  import {
    buildMergedFinalWorkbook,
    compareTwoModelOutputs,
    type CompareBucket,
    type ResolutionChoice,
    type TwoModelCompareReport,
  } from '../../xlsx/two-model-compare';
  import { session } from '../state.svelte';

  let verifyMode = $state<'single' | 'compare'>('compare');
  let singleReturnMode = $state<'merge' | 'patch'>('merge');
  let pastedTable = $state<string>('');
  let errorMsg = $state<string>('');

  // Single-model state
  let singleResult = $state<ReidentifyLeadSheetResult | null>(null);
  let singleAudit = $state<Step4VerificationReport | null>(null);

  // Dual-model compare state (ChatGPT vs Gemini)
  let sourceA = $state<ReturnedSheetSource | null>(null);
  let fileAName = $state<string>('');
  let sourceB = $state<ReturnedSheetSource | null>(null);
  let fileBName = $state<string>('');
  let compareReport = $state<TwoModelCompareReport | null>(null);
  let bucketFilter = $state<'exceptions' | CompareBucket | 'all'>('exceptions');
  let decisions = $state<Record<string, { choice: ResolutionChoice; customText?: string }>>({});
  let showNotesDrawer = $state<boolean>(false);

  let singleFileInput = $state<HTMLInputElement | null>(null);
  let fileAInput = $state<HTMLInputElement | null>(null);
  let fileBInput = $state<HTMLInputElement | null>(null);

  const origBytes = $derived(session.leadSheetDoc?.rawBytes ?? null);

  function downloadXlsx(name: string, bytes: Uint8Array) {
    const blob = new Blob([bytes as BlobPart], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function fileToReturnedSource(f: File): Promise<ReturnedSheetSource> {
    if (f.name.toLowerCase().endsWith('.csv')) {
      return { kind: 'csv', text: await f.text() };
    }
    return { kind: 'xlsx', bytes: new Uint8Array(await f.arrayBuffer()) };
  }

  async function handleSingleUpload(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    errorMsg = '';
    try {
      const src = await fileToReturnedSource(f);
      if (src.kind !== 'xlsx' || singleReturnMode === 'merge') {
        if (!origBytes) throw new Error('Load the original .xlsx lead sheet in Step 1 first to use Merge Mode.');
        singleResult = await reidentifyLeadSheetMergeMode(src, session.combinedTagMap, origBytes, {
          docCitationMap: session.exportBundle.docCitationMap,
        });
      } else {
        singleResult = await reidentifyLeadSheetPatchMode(
          src.bytes,
          session.combinedTagMap,
          origBytes ?? undefined,
          { docCitationMap: session.exportBundle.docCitationMap },
        );
      }

      if (origBytes) {
        singleAudit = await verifyReturnedLeadSheet({
          originalXlsxBytes: origBytes,
          returnedSource: src,
          exportBundle: session.exportBundle,
          expectedTaxYear: session.taxYear,
          extraTagMap: session.combinedTagMap,
        });
      }

      if (singleResult && session.onReidentAuditHook) {
        const outHash = await sha256Hex(singleResult.outputXlsxBytes);
        await session.onReidentAuditHook(f.name, outHash, singleResult.diff.unknownTags);
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  async function handlePasteMarkdownMerge() {
    if (!origBytes || !pastedTable.trim()) return;
    errorMsg = '';
    try {
      const src: ReturnedSheetSource = { kind: 'markdown', text: pastedTable };
      singleResult = await reidentifyLeadSheetMergeMode(src, session.combinedTagMap, origBytes, {
        docCitationMap: session.exportBundle.docCitationMap,
      });
      singleAudit = await verifyReturnedLeadSheet({
        originalXlsxBytes: origBytes,
        returnedSource: src,
        exportBundle: session.exportBundle,
        expectedTaxYear: session.taxYear,
        extraTagMap: session.combinedTagMap,
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  async function runDualComparison() {
    if (!origBytes || !sourceA || !sourceB) return;
    errorMsg = '';
    try {
      const rep = await compareTwoModelOutputs({
        originalXlsxBytes: origBytes,
        modelA: { label: fileAName || 'ChatGPT', source: sourceA },
        modelB: { label: fileBName || 'Gemini', source: sourceB },
        exportBundle: session.exportBundle,
        expectedTaxYear: session.taxYear,
        extraTagMap: session.combinedTagMap,
      });
      compareReport = rep;
      const initDecs: Record<string, { choice: ResolutionChoice; customText?: string }> = {};
      for (const item of rep.items) {
        if (item.defaultChoice) {
          initDecs[item.key] = { choice: item.defaultChoice };
        }
      }
      decisions = initDecs;
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  async function simulateDemoComparison() {
    if (!session.leadSheetAnon || !origBytes) return;
    const baseAnon = session.leadSheetAnon.anonXlsxBytes;

    // Simulate ChatGPT output on synthetic lead sheet (rows 6, 7, and 9; row 8 has locked SUM(B6:B7)!)
    const zipA = await JSZip.loadAsync(baseAnon);
    let sXmlA = await zipA.file('xl/worksheets/sheet1.xml')!.async('string');
    sXmlA = upsertWorksheetFormulaCellXml(sXmlA, 'B6', '=128400+0');
    sXmlA = upsertWorksheetCellXml(sXmlA, 'C6', '[DOC-1, Box 1]', true);
    sXmlA = upsertWorksheetCellXml(sXmlA, 'B7', '1350');
    sXmlA = upsertWorksheetCellXml(sXmlA, 'C7', '[DOC-2, Line 2b]', true);
    sXmlA = upsertWorksheetCellXml(sXmlA, 'B9', '52400');
    sXmlA = upsertWorksheetCellXml(sXmlA, 'C9', '[DOC-3, 1AJ]', true);
    zipA.file('xl/worksheets/sheet1.xml', sXmlA);
    sourceA = { kind: 'xlsx', bytes: await zipA.generateAsync({ type: 'uint8array' }) };
    fileAName = 'chatgpt_filled_anon.xlsx';

    // Simulate Gemini output (agrees on B6=128400, conflicts on B9=51900, leaves B7 one-sided blank!)
    const zipB = await JSZip.loadAsync(baseAnon);
    let sXmlB = await zipB.file('xl/worksheets/sheet1.xml')!.async('string');
    sXmlB = upsertWorksheetCellXml(sXmlB, 'B6', '128400');
    sXmlB = upsertWorksheetCellXml(sXmlB, 'C6', '[DOC-1, Box 1]', true);
    sXmlB = upsertWorksheetCellXml(sXmlB, 'B9', '51900');
    sXmlB = upsertWorksheetCellXml(sXmlB, 'C9', '[DOC-3, 1AJ]', true);
    zipB.file('xl/worksheets/sheet1.xml', sXmlB);
    sourceB = { kind: 'xlsx', bytes: await zipB.generateAsync({ type: 'uint8array' }) };
    fileBName = 'gemini_filled_anon.xlsx';

    await runDualComparison();
  }

  const unresolvedConflicts = $derived.by(() => {
    if (!compareReport) return 0;
    return compareReport.items.filter((i) => i.bucket === 'conflict' && !decisions[i.key]).length;
  });

  const filteredCompareItems = $derived.by(() => {
    if (!compareReport) return [];
    return compareReport.items.filter((i) => {
      if (bucketFilter === 'all') return true;
      if (bucketFilter === 'exceptions') return i.bucket !== 'agreed';
      return i.bucket === bucketFilter;
    });
  });

  async function downloadMergedComparisonXlsx() {
    if (!origBytes || !sourceA || !compareReport) return;
    const decMap = new Map(Object.entries(decisions));
    const merged = await buildMergedFinalWorkbook({
      originalXlsxBytes: origBytes,
      baseSource: sourceA,
      compareReport,
      decisions: decMap,
      tagMap: session.combinedTagMap,
      docCitationMap: session.exportBundle.docCitationMap,
    });
    if (session.onReidentAuditHook) {
      const h = await sha256Hex(merged.outputXlsxBytes);
      await session.onReidentAuditHook('dual_model_merge', h, merged.diff.unknownTags);
    }
    downloadXlsx('leadsheet_final.xlsx', merged.outputXlsxBytes);
  }
</script>

<section style="display: flex; flex-direction: column; gap: 0.75rem; height: 100%; overflow: hidden;">
  <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.65rem 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px;">
    <div style="display: flex; gap: 0.45rem; align-items: center;">
      <strong style="font-size: 0.96rem;">Step 4 — Verify, Compare &amp; Restore Final Lead Sheet</strong>
      <div style="display: inline-flex; gap: 0.25rem; margin-left: 0.6rem;">
        <button
          type="button"
          class={verifyMode === 'compare' ? 'primary' : ''}
          onclick={() => (verifyMode = 'compare')}
          style="font-size: 0.78rem; padding: 0.26rem 0.6rem;"
        >
          Two-Model Compare (ChatGPT vs. Gemini)
        </button>
        <button
          type="button"
          class={verifyMode === 'single' ? 'primary' : ''}
          onclick={() => (verifyMode = 'single')}
          style="font-size: 0.78rem; padding: 0.26rem 0.6rem;"
        >
          Single-Model Audit &amp; Restore
        </button>
      </div>
    </div>

    <span style="font-size: 0.78rem; color: var(--text-muted);">
      {session.combinedTagMap.size} PII tag(s) · {session.exportBundle.docCitationMap.size} <code>[DOC-n]</code> filename(s) ready
    </span>
  </div>

  {#if errorMsg}
    <div style="padding: 0.5rem 0.8rem; border-radius: 6px; border: 1px solid var(--danger); background: rgba(239,68,68,0.15); font-size: 0.82rem;">
      {errorMsg}
    </div>
  {/if}

  {#if !origBytes}
    <div style="padding: 1.5rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; text-align: center; color: var(--text-muted);">
      <p style="margin: 0 0 0.6rem; color: var(--text);">No original <code>.xlsx</code> lead sheet loaded in this session yet.</p>
      <button type="button" class="primary" onclick={() => (session.activeTab = 'intake')}>
        Go to Step 1 to Load Lead Sheet (.xlsx)
      </button>
    </div>
  {:else if verifyMode === 'compare'}
    <div style="display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; justify-content: space-between; padding: 0.7rem 0.9rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; font-size: 0.82rem;">
      <div style="display: flex; gap: 0.6rem; align-items: center; flex-wrap: wrap;">
        <input
          bind:this={fileAInput}
          type="file"
          accept=".xlsx,.csv"
          style="display: none;"
          onchange={async (e) => {
            const f = (e.currentTarget as HTMLInputElement).files?.[0];
            if (f) {
              fileAName = f.name;
              sourceA = await fileToReturnedSource(f);
              if (sourceB) await runDualComparison();
            }
          }}
        />
        <button type="button" onclick={() => fileAInput?.click()}>
          {fileAName ? `Model A: ${fileAName}` : '+ Upload Model A (ChatGPT .xlsx/.csv)'}
        </button>

        <input
          bind:this={fileBInput}
          type="file"
          accept=".xlsx,.csv"
          style="display: none;"
          onchange={async (e) => {
            const f = (e.currentTarget as HTMLInputElement).files?.[0];
            if (f) {
              fileBName = f.name;
              sourceB = await fileToReturnedSource(f);
              if (sourceA) await runDualComparison();
            }
          }}
        />
        <button type="button" onclick={() => fileBInput?.click()}>
          {fileBName ? `Model B: ${fileBName}` : '+ Upload Model B (Gemini .xlsx/.csv)'}
        </button>

        {#if session.leadSheetDoc?.ingested.meta.fileName === 'sample_leadsheet_2025.xlsx'}
          <button type="button" onclick={() => void simulateDemoComparison()} style="font-size: 0.76rem;">
            Simulate ChatGPT vs. Gemini Demo
          </button>
        {/if}
      </div>

      {#if compareReport}
        <div style="display: flex; gap: 0.45rem; align-items: center;">
          <button type="button" onclick={() => (showNotesDrawer = !showNotesDrawer)} style="font-size: 0.76rem;">
            {showNotesDrawer ? 'Hide LLM Notes' : `LLM Notes (${compareReport.auditA.llmNotes.length + compareReport.auditB.llmNotes.length})`}
          </button>
          <button
            type="button"
            class="primary"
            disabled={unresolvedConflicts > 0}
            onclick={() => void downloadMergedComparisonXlsx()}
          >
            {unresolvedConflicts > 0
              ? `Resolve ${unresolvedConflicts} Conflict(s) to Export`
              : 'Download Merged leadsheet_final.xlsx'}
          </button>
        </div>
      {/if}
    </div>

    {#if compareReport}
      <div style="flex: 1; min-height: 0; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 0.8rem; display: flex; flex-direction: column; gap: 0.65rem; overflow: hidden;">
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.4rem; font-size: 0.8rem;">
          <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
            <button type="button" class={bucketFilter === 'exceptions' ? 'primary' : ''} onclick={() => (bucketFilter = 'exceptions')} style="font-size: 0.76rem; padding: 0.22rem 0.55rem;">
              Exceptions First ({compareReport.conflictCount + compareReport.oneSidedCount})
            </button>
            <button type="button" class={bucketFilter === 'conflict' ? 'primary' : ''} onclick={() => (bucketFilter = 'conflict')} style="font-size: 0.76rem; padding: 0.22rem 0.55rem;">
              Conflicts ({compareReport.conflictCount})
            </button>
            <button type="button" class={bucketFilter === 'one_sided' ? 'primary' : ''} onclick={() => (bucketFilter = 'one_sided')} style="font-size: 0.76rem; padding: 0.22rem 0.55rem;">
              One-Sided ({compareReport.oneSidedCount})
            </button>
            <button type="button" class={bucketFilter === 'agreed' ? 'primary' : ''} onclick={() => (bucketFilter = 'agreed')} style="font-size: 0.76rem; padding: 0.22rem 0.55rem;">
              Agreed ({compareReport.agreedCount})
            </button>
            <button type="button" class={bucketFilter === 'all' ? 'primary' : ''} onclick={() => (bucketFilter = 'all')} style="font-size: 0.76rem; padding: 0.22rem 0.55rem;">
              All ({compareReport.items.length})
            </button>
          </div>

          <span style="color: var(--text-muted); font-size: 0.76rem;">
            Audit alerts — A: {compareReport.auditA.alerts.length} · B: {compareReport.auditB.alerts.length}
          </span>
        </div>

        {#if showNotesDrawer}
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; padding: 0.6rem; background: var(--bg-input); border: 1px solid var(--border); border-radius: 6px; font-size: 0.76rem; max-height: 130px; overflow-y: auto;">
            <div>
              <strong>{compareReport.modelALabel} Notes &amp; Alerts</strong>
              {#each [...compareReport.auditA.llmNotes, ...compareReport.auditA.alerts.map((a) => `${a.location}: ${a.message}`)] as n}
                <div style="margin-top: 0.2rem; color: var(--text-muted);">• {n}</div>
              {/each}
            </div>
            <div>
              <strong>{compareReport.modelBLabel} Notes &amp; Alerts</strong>
              {#each [...compareReport.auditB.llmNotes, ...compareReport.auditB.alerts.map((a) => `${a.location}: ${a.message}`)] as n}
                <div style="margin-top: 0.2rem; color: var(--text-muted);">• {n}</div>
              {/each}
            </div>
          </div>
        {/if}

        <div style="flex: 1; overflow: auto;" class="md-rendered">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Cell &amp; Line Context</th>
                <th>{compareReport.modelALabel}</th>
                <th>{compareReport.modelBLabel}</th>
                <th>Resolution</th>
              </tr>
            </thead>
            <tbody>
              {#each filteredCompareItems as item (item.key)}
                {@const curDec = decisions[item.key]}
                <tr>
                  <td>
                    {#if item.bucket === 'conflict'}
                      <span style="color: var(--danger); font-weight: 700;">CONFLICT</span>
                    {:else if item.bucket === 'one_sided'}
                      <span style="color: var(--warn); font-weight: 700;">ONE-SIDED</span>
                    {:else}
                      <span style="color: var(--ok); font-weight: 700;">AGREED</span>
                    {/if}
                  </td>
                  <td>
                    <div><code>{item.key}</code></div>
                    <div style="font-size: 0.75rem; color: var(--text-muted);">
                      {[item.rowLabel, item.colLabel].filter(Boolean).join(' · ')}
                    </div>
                  </td>
                  <td>
                    {#if item.modelA.present}
                      <div><code>{item.modelA.displayExpr}</code></div>
                      {#if item.modelA.formula}
                        <div style="font-size: 0.74rem; color: var(--accent);">= {item.modelA.evaluatedDisplay}</div>
                      {/if}
                      {#if item.modelA.citedFiles.length > 0}
                        <div style="font-size: 0.72rem; color: var(--text-muted);">Ref: {item.modelA.citedFiles.join(', ')}</div>
                      {/if}
                      {#each item.modelA.alerts as al}
                        <div style="font-size: 0.72rem; color: var(--warn);">⚠ {al.message}</div>
                      {/each}
                    {:else}
                      <span style="color: var(--text-muted);">— (blank)</span>
                    {/if}
                  </td>
                  <td>
                    {#if item.modelB.present}
                      <div><code>{item.modelB.displayExpr}</code></div>
                      {#if item.modelB.formula}
                        <div style="font-size: 0.74rem; color: var(--accent);">= {item.modelB.evaluatedDisplay}</div>
                      {/if}
                      {#if item.modelB.citedFiles.length > 0}
                        <div style="font-size: 0.72rem; color: var(--text-muted);">Ref: {item.modelB.citedFiles.join(', ')}</div>
                      {/if}
                      {#each item.modelB.alerts as al}
                        <div style="font-size: 0.72rem; color: var(--warn);">⚠ {al.message}</div>
                      {/each}
                    {:else}
                      <span style="color: var(--text-muted);">— (blank)</span>
                    {/if}
                  </td>
                  <td style="min-width: 210px;">
                    <div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">
                      <button
                        type="button"
                        class={curDec?.choice === 'A' ? 'primary' : ''}
                        onclick={() => (decisions[item.key] = { choice: 'A' })}
                        style="padding: 0.16rem 0.45rem; font-size: 0.73rem;"
                      >
                        Use A
                      </button>
                      <button
                        type="button"
                        class={curDec?.choice === 'B' ? 'primary' : ''}
                        onclick={() => (decisions[item.key] = { choice: 'B' })}
                        style="padding: 0.16rem 0.45rem; font-size: 0.73rem;"
                      >
                        Use B
                      </button>
                      <button
                        type="button"
                        class={curDec?.choice === 'custom' ? 'primary' : ''}
                        onclick={() =>
                          (decisions[item.key] = {
                            choice: 'custom',
                            customText: curDec?.customText ?? item.modelA.displayExpr ?? item.modelB.displayExpr,
                          })}
                        style="padding: 0.16rem 0.45rem; font-size: 0.73rem;"
                      >
                        Edit
                      </button>
                    </div>
                    {#if curDec?.choice === 'custom'}
                      <input
                        type="text"
                        value={curDec.customText ?? ''}
                        oninput={(e) =>
                          (decisions[item.key] = {
                            choice: 'custom',
                            customText: (e.currentTarget as HTMLInputElement).value,
                          })}
                        placeholder="Value or =formula"
                        style="width: 100%; margin-top: 0.3rem; font-size: 0.74rem;"
                      />
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {:else}
      <div style="padding: 1.5rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; color: var(--text-muted); font-size: 0.85rem;">
        Upload both Model A (e.g. ChatGPT) and Model B (e.g. Gemini) filled sheets above to normalize formulas, audit source-document grounding &amp; FX rules, and reconcile exceptions before downloading <code>leadsheet_final.xlsx</code>.
      </div>
    {/if}
  {:else}
    <!-- Single-Model Audit & Restore View -->
    <div style="display: grid; grid-template-columns: 380px 1fr; gap: 0.8rem; flex: 1; min-height: 0;">
      <aside style="padding: 0.85rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; gap: 0.65rem; overflow-y: auto; font-size: 0.82rem;">
        <strong>Inbound Re-identification Mode</strong>
        <label style="display: flex; gap: 0.4rem; align-items: center; cursor: pointer;">
          <input type="radio" name="sreid" value="merge" bind:group={singleReturnMode} />
          Formula-Capable Merge into Original (Recommended)
        </label>
        <label style="display: flex; gap: 0.4rem; align-items: center; cursor: pointer;">
          <input type="radio" name="sreid" value="patch" bind:group={singleReturnMode} />
          Surgical Patch Returned .xlsx in Place
        </label>

        <input
          bind:this={singleFileInput}
          type="file"
          accept=".xlsx,.csv"
          style="display: none;"
          onchange={(e) => void handleSingleUpload((e.currentTarget as HTMLInputElement).files)}
        />
        <button type="button" class="primary" onclick={() => singleFileInput?.click()}>
          Upload Filled .xlsx or .csv
        </button>

        <div style="border-top: 1px solid var(--border); padding-top: 0.55rem; display: flex; flex-direction: column; gap: 0.4rem;">
          <span style="font-size: 0.78rem; color: var(--text-muted);">Or paste a Markdown table returned by an LLM:</span>
          <textarea rows="4" bind:value={pastedTable} placeholder="| Line Item | Value | Reference |..." style="font-size: 0.76rem;"></textarea>
          <button type="button" disabled={!pastedTable.trim()} onclick={() => void handlePasteMarkdownMerge()}>
            Merge Pasted Table into Original .xlsx
          </button>
        </div>

        {#if singleResult}
          <div style="margin-top: auto; border-top: 1px solid var(--border); padding-top: 0.65rem; display: flex; flex-direction: column; gap: 0.45rem;">
            <div style="font-size: 0.78rem; color: var(--text-muted);">
              Restored <strong>{singleResult.diff.restoredCount}</strong> PII tag(s) &amp;
              <strong>{singleResult.diff.restoredDocRefs}</strong> <code>[DOC-n]</code> filename(s) ·
              {singleResult.diff.filledCells.length} cell(s) filled.
            </div>
            <button
              type="button"
              class="primary"
              onclick={() => downloadXlsx('leadsheet_final.xlsx', singleResult!.outputXlsxBytes)}
            >
              Download leadsheet_final.xlsx
            </button>
          </div>
        {/if}
      </aside>

      <div style="padding: 0.85rem; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.65rem;">
        {#if !singleResult}
          <p style="color: var(--text-muted); font-size: 0.85rem;">Upload a filled workbook or paste a Markdown table on the left to inspect Step 4 grounding, FX/year checks, and cell diffs.</p>
        {:else}
          {#if singleResult.diff.formulaOverwrites.length > 0}
            <div style="padding: 0.5rem 0.7rem; border-radius: 6px; border: 1px solid var(--warn); background: rgba(245,158,11,0.12); font-size: 0.79rem;">
              <strong>Protected Template Formula Overwrites Blocked ({singleResult.diff.formulaOverwrites.length}):</strong>
              {singleResult.diff.formulaOverwrites.map((f) => `${f.sheet}!${f.cellRef} (=${f.formula})`).join(', ')}
            </div>
          {/if}
          {#if singleResult.diff.blockedUnsafeFormulas.length > 0}
            <div style="padding: 0.5rem 0.7rem; border-radius: 6px; border: 1px solid var(--danger); background: rgba(239,68,68,0.14); font-size: 0.79rem;">
              <strong>Blocked Unsafe LLM Formulas ({singleResult.diff.blockedUnsafeFormulas.length}):</strong>
              {singleResult.diff.blockedUnsafeFormulas.map((f) => `${f.sheet}!${f.cellRef}: ${f.reason}`).join('; ')}
            </div>
          {/if}

          {#if singleAudit}
            <div style="display: flex; gap: 0.6rem; flex-wrap: wrap; font-size: 0.8rem;">
              <span style="padding: 0.2rem 0.55rem; border-radius: 4px; background: var(--bg-elevated);">
                Grounded figures: <strong style="color: var(--ok);">{singleAudit.groundedCount}</strong>
              </span>
              <span style="padding: 0.2rem 0.55rem; border-radius: 4px; background: var(--bg-elevated);">
                Unverified figures: <strong style="color: {singleAudit.unverifiedCount > 0 ? 'var(--warn)' : 'var(--text)'};">{singleAudit.unverifiedCount}</strong>
              </span>
              <span style="padding: 0.2rem 0.55rem; border-radius: 4px; background: var(--bg-elevated);">
                Audit alerts: <strong style="color: {singleAudit.errorCount > 0 ? 'var(--danger)' : 'var(--text)'};">{singleAudit.alerts.length}</strong>
              </span>
            </div>

            {#if singleAudit.alerts.length > 0}
              <div style="padding: 0.55rem 0.75rem; border-radius: 6px; background: var(--bg-input); border: 1px solid var(--border); font-size: 0.78rem;">
                {#each singleAudit.alerts as al}
                  <div style="color: {al.severity === 'error' ? '#fca5a5' : '#fcd34d'}; margin-bottom: 0.2rem;">
                    • <strong>{al.location}</strong>: {al.message}
                  </div>
                {/each}
              </div>
            {/if}
          {/if}

          <div class="md-rendered">
            <table>
              <thead>
                <tr>
                  <th>Change</th>
                  <th>Sheet!Cell</th>
                  <th>Final Restored Value / Formula</th>
                </tr>
              </thead>
              <tbody>
                {#each singleResult.diff.filledCells as c}
                  <tr>
                    <td><span style="color: var(--ok);">+ Filled</span></td>
                    <td><code>{c.sheet}!{c.cellRef}</code></td>
                    <td><code>{c.after}</code></td>
                  </tr>
                {/each}
                {#each singleResult.diff.modifiedCells as c}
                  <tr>
                    <td><span style="color: var(--accent);">Δ Updated</span></td>
                    <td><code>{c.sheet}!{c.cellRef}</code></td>
                    <td><code>{c.before}</code> → <code>{c.after}</code></td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</section>
