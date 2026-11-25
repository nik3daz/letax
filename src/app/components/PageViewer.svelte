<script lang="ts">
  import { PII_TYPES, type PiiType, type Rect } from '../../core/types';
  import { rectsForSpan } from '../../core/units';
  import { renderPdfPageToCanvas } from '../../ingest/pdf';
  import { colorForPiiType } from '../pii-colors';
  import type { ManualBoxDetection } from '../review-ops';
  import { session } from '../state.svelte';

  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let imageUrl = $state<string | null>(null);
  let drawMode = $state<boolean>(false);
  let manualType = $state<PiiType>('PERSON');
  let dragStart = $state<{ x: number; y: number } | null>(null);
  let dragCurrent = $state<{ x: number; y: number } | null>(null);

  const activeDoc = $derived(session.selectedDoc);
  const isXlsx = $derived(activeDoc?.ingested.meta.kind === 'xlsx');
  const pageCount = $derived(activeDoc?.ingested.meta.pageCount ?? 0);
  const pageIndex = $derived(Math.min(session.selectedPage, Math.max(0, pageCount - 1)));
  const pageSize = $derived(activeDoc?.ingested.pageSizes[pageIndex] ?? { width: 612, height: 792 });
  const scale = $derived(session.zoom);

  const pageUnit = $derived(
    activeDoc?.ingested.units.find((u) => u.kind === 'page' && u.page === pageIndex),
  );

  // Spreadsheet cell review rows when viewing an .xlsx document in unified Step 2 Review
  const xlsxCellRows = $derived.by(() => {
    const doc = activeDoc;
    if (!doc || doc.ingested.meta.kind !== 'xlsx') return [];
    const unitMap = new Map(doc.ingested.units.map((u) => [u.id, u]));
    return session.detections
      .filter((d) => d.docId === doc.ingested.meta.id)
      .map((det) => {
        const unit = unitMap.get(det.unitId);
        return {
          det,
          cellRef: unit?.cellRef ?? 'Cell',
          context: unit?.context ?? '',
          fullCellText: unit?.text ?? det.text,
          tag: session.tagForDetection(det),
          color: colorForPiiType(det.type),
        };
      });
  });

  interface OverlayBox {
    det: ManualBoxDetection;
    rect: Rect;
    color: string;
    tag: string;
  }

  const overlays = $derived.by<OverlayBox[]>(() => {
    const doc = activeDoc;
    if (!doc || doc.ingested.meta.kind === 'xlsx') return [];
    const docUnits = new Map(doc.ingested.units.map((u) => [u.id, u]));
    const boxes: OverlayBox[] = [];
    for (const det of session.detections) {
      if (det.docId !== doc.ingested.meta.id) continue;
      const unit = docUnits.get(det.unitId);
      if (!unit || unit.page !== pageIndex) continue;
      const color = colorForPiiType(det.type);
      const tag = session.tagForDetection(det);
      if (det.manualRect) {
        boxes.push({ det, rect: det.manualRect, color, tag });
      } else if (unit.kind === 'form' && unit.tokens[0]?.bbox) {
        boxes.push({ det, rect: unit.tokens[0].bbox, color, tag });
      } else {
        for (const r of rectsForSpan(unit, det.start, det.end)) {
          boxes.push({ det, rect: r, color, tag });
        }
      }
    }
    return boxes;
  });

  $effect(() => {
    const doc = activeDoc;
    const idx = pageIndex;
    const sc = scale;
    const canvas = canvasEl;
    if (!doc || doc.ingested.meta.kind === 'xlsx') {
      if (imageUrl) {
        URL.revokeObjectURL(imageUrl);
        imageUrl = null;
      }
      return;
    }

    if (doc.ingested.meta.kind === 'pdf' && canvas) {
      void renderPdfPageToCanvas(doc.rawBytes, idx, canvas, sc, doc.password);
    } else if (doc.ingested.meta.kind === 'image') {
      const blob = new Blob([doc.rawBytes as BlobPart]);
      const nextUrl = URL.createObjectURL(blob);
      imageUrl = nextUrl;
      return () => URL.revokeObjectURL(nextUrl);
    }
  });

  function clientToPageCoords(e: MouseEvent, container: HTMLElement): { x: number; y: number } {
    const bounds = container.getBoundingClientRect();
    return {
      x: Math.max(0, (e.clientX - bounds.left) / scale),
      y: Math.max(0, (e.clientY - bounds.top) / scale),
    };
  }

  function handleMouseDown(e: MouseEvent) {
    if (!drawMode) return;
    const container = e.currentTarget as HTMLElement;
    const pt = clientToPageCoords(e, container);
    dragStart = pt;
    dragCurrent = pt;
  }

  function handleMouseMove(e: MouseEvent) {
    if (!drawMode || !dragStart) return;
    const container = e.currentTarget as HTMLElement;
    dragCurrent = clientToPageCoords(e, container);
  }

  function handleMouseUp() {
    if (!drawMode || !dragStart || !dragCurrent) return;
    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);
    dragStart = null;
    dragCurrent = null;
    if (w >= 6 && h >= 6) {
      session.drawManualBox(pageIndex, { x, y, w, h }, manualType);
    }
  }
</script>

<section style="display: flex; flex-direction: column; height: 100%; background: #0b1120; border: 1px solid var(--border); border-radius: 8px; overflow: hidden;">
  <div style="display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; justify-content: space-between; padding: 0.55rem 0.75rem; background: var(--bg-panel); border-bottom: 1px solid var(--border); font-size: 0.84rem;">
    <div style="display: flex; gap: 0.4rem; align-items: center;">
      <label for="doc-select" style="color: var(--text-muted);">File:</label>
      <select
        id="doc-select"
        value={activeDoc?.ingested.meta.id ?? ''}
        onchange={(e) => {
          session.selectedDocId = (e.currentTarget as HTMLSelectElement).value;
          session.selectedPage = 0;
        }}
      >
        {#each session.docs as d}
          <option value={d.ingested.meta.id}>
            {d.ingested.meta.kind === 'xlsx' ? '[Lead Sheet]' : d.ingested.meta.label} — {d.ingested.meta.fileName}
          </option>
        {/each}
      </select>

      {#if !isXlsx && pageCount > 1}
        <button onclick={() => (session.selectedPage = Math.max(0, pageIndex - 1))} disabled={pageIndex <= 0}>◀</button>
        <span>Page {pageIndex + 1} / {pageCount}</span>
        <button onclick={() => (session.selectedPage = Math.min(pageCount - 1, pageIndex + 1))} disabled={pageIndex >= pageCount - 1}>▶</button>
      {/if}
    </div>

    {#if !isXlsx}
      <div style="display: flex; gap: 0.45rem; align-items: center;">
        <button onclick={() => (session.zoom = Math.max(0.6, +(session.zoom - 0.15).toFixed(2)))}>−</button>
        <span>{Math.round(scale * 100)}%</span>
        <button onclick={() => (session.zoom = Math.min(2.5, +(session.zoom + 0.15).toFixed(2)))}>+</button>

        <button
          class={drawMode ? 'primary' : ''}
          onclick={() => (drawMode = !drawMode)}
          title="Drag on the page to draw a manual PII redaction box"
        >
          {drawMode ? 'Drawing Box…' : '+ Draw Box'}
        </button>
        {#if drawMode}
          <select value={manualType} onchange={(e) => (manualType = (e.currentTarget as HTMLSelectElement).value as PiiType)}>
            {#each PII_TYPES as t}
              <option value={t}>{t}</option>
            {/each}
          </select>
        {/if}

        <label style="display: flex; align-items: center; gap: 0.25rem; cursor: pointer; color: var(--text-muted);">
          <input
            type="checkbox"
            checked={session.showDebugTokens}
            onchange={(e) => (session.showDebugTokens = (e.currentTarget as HTMLInputElement).checked)}
          />
          Tokens
        </label>
      </div>
    {:else}
      <span style="font-size: 0.78rem; color: var(--text-muted);">
        Spreadsheet PII cells share entity tags with all session PDFs
      </span>
    {/if}
  </div>

  <div style="flex: 1; overflow: auto; padding: 1rem; display: flex; justify-content: center; align-items: flex-start;">
    {#if activeDoc && isXlsx}
      <div style="width: 100%; max-width: 980px;" class="md-rendered">
        <h3 style="margin-top: 0;">Lead Sheet PII Detections — <code>{activeDoc.ingested.meta.fileName}</code></h3>
        <p style="font-size: 0.82rem; color: var(--text-muted);">
          Accept or ignore individual spreadsheet PII spans below. Author/company <code>docProps</code>, external links, and phonetic runs are scrubbed automatically.
        </p>
        {#if xlsxCellRows.length === 0}
          <p style="color: var(--text-muted);">No cell-level PII detected in this workbook (blank template).</p>
        {:else}
          <table>
            <thead>
              <tr>
                <th>Sheet!Cell</th>
                <th>Header Context</th>
                <th>Detected PII</th>
                <th>Type</th>
                <th>Placeholder Tag</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {#each xlsxCellRows as row (row.det.id)}
                <tr style="opacity: {row.det.status === 'rejected' ? 0.55 : 1};">
                  <td><code>{row.cellRef}</code></td>
                  <td style="color: var(--text-muted);">{row.context}</td>
                  <td><strong>{row.det.text}</strong></td>
                  <td><span style="color: {row.color}; font-weight: 600;">{row.det.type}</span></td>
                  <td><span class="md-tag">{row.tag}</span></td>
                  <td>
                    <button
                      type="button"
                      onclick={() =>
                        session.updateStatus(
                          row.det.id,
                          row.det.status === 'rejected' ? 'accepted' : 'rejected',
                          'one',
                        )}
                      style="padding: 0.15rem 0.45rem; font-size: 0.74rem;"
                    >
                      {row.det.status === 'rejected' ? 'Accept' : 'Ignore'}
                    </button>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
      </div>
    {:else if activeDoc}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        role="region"
        aria-label="Document page canvas"
        onmousedown={handleMouseDown}
        onmousemove={handleMouseMove}
        onmouseup={handleMouseUp}
        style="position: relative; width: {pageSize.width * scale}px; height: {pageSize.height * scale}px; background: #fff; box-shadow: 0 8px 28px rgba(0,0,0,0.45); user-select: none; cursor: {drawMode ? 'crosshair' : 'default'};"
      >
        {#if activeDoc.ingested.meta.kind === 'pdf'}
          <canvas bind:this={canvasEl} style="display: block; width: 100%; height: 100%;"></canvas>
        {:else if imageUrl}
          <img src={imageUrl} alt="Scanned document page" style="display: block; width: 100%; height: 100%; object-fit: contain;" />
        {/if}

        {#if session.showDebugTokens && pageUnit}
          {#each pageUnit.tokens as tok}
            {#if tok.bbox}
              <div
                title="{tok.source}: {tok.text}"
                style="position: absolute; left: {tok.bbox.x * scale}px; top: {tok.bbox.y * scale}px; width: {tok.bbox.w * scale}px; height: {tok.bbox.h * scale}px; border: 1px dashed rgba(56, 189, 248, 0.55); pointer-events: none;"
              ></div>
            {/if}
          {/each}
        {/if}

        {#each overlays as ov (ov.det.id + '_' + ov.rect.x + '_' + ov.rect.y)}
          <button
            type="button"
            title="{ov.det.type} → {ov.tag} ({ov.det.status}) — click to toggle accept/reject"
            onclick={(e) => {
              e.stopPropagation();
              session.selectedDetectionId = ov.det.id;
              session.updateStatus(ov.det.id, ov.det.status === 'rejected' ? 'accepted' : 'rejected', 'one');
            }}
            style="position: absolute; padding: 0; left: {(ov.rect.x - 1) * scale}px; top: {(ov.rect.y - 1) * scale}px; width: {(ov.rect.w + 2) * scale}px; height: {(ov.rect.h + 2) * scale}px; border: 2px {ov.det.status === 'rejected' ? 'dashed' : 'solid'} {ov.color}; background: {ov.det.status === 'rejected' ? 'rgba(100,116,139,0.10)' : ov.color + '30'}; outline: {session.selectedDetectionId === ov.det.id ? '2px solid #fff' : 'none'}; border-radius: 3px;"
          ></button>
        {/each}

        {#if dragStart && dragCurrent}
          <div
            style="position: absolute; left: {Math.min(dragStart.x, dragCurrent.x) * scale}px; top: {Math.min(dragStart.y, dragCurrent.y) * scale}px; width: {Math.abs(dragCurrent.x - dragStart.x) * scale}px; height: {Math.abs(dragCurrent.y - dragStart.y) * scale}px; border: 2px dashed var(--accent); background: rgba(56, 189, 248, 0.22); pointer-events: none;"
          ></div>
        {/if}
      </div>
    {:else}
      <div style="margin: auto; text-align: center; color: var(--text-muted); max-width: 420px; padding: 2rem;">
        <p style="font-size: 1.05rem; color: var(--text); margin-bottom: 0.5rem;">No documents in memory</p>
        <p style="font-size: 0.88rem;">
          Drop US or French tax PDFs, scans, and your <code>.xlsx</code> lead sheet anywhere on the window, or load the built-in synthetic case.
        </p>
        <button class="primary" onclick={() => void session.loadSyntheticDemo(true)} style="margin-top: 0.75rem;">
          Load Synthetic Demo Case (US W-2 + 1040 + FR Avis + XLSX)
        </button>
      </div>
    {/if}
  </div>
</section>
