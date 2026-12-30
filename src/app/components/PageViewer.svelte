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
  let peekRedactions = $state<boolean>(false);
  let manualType = $state<PiiType>('ID_OTHER');
  let dragStart = $state<{ x: number; y: number } | null>(null);
  let dragCurrent = $state<{ x: number; y: number } | null>(null);
  let labelInputEl = $state<HTMLInputElement | null>(null);
  let labelBeforeEdit = $state<string>('');

  // Move / resize interaction state for manual boxes
  let activeBoxDrag = $state<{
    detId: string;
    mode: 'move' | 'resize';
    startPt: { x: number; y: number };
    origRect: Rect;
  } | null>(null);

  let renderSeq = 0;

  const activeDoc = $derived(session.selectedDoc);
  const isXlsx = $derived(activeDoc?.ingested.meta.kind === 'xlsx');
  const pageCount = $derived(activeDoc?.ingested.meta.pageCount ?? 0);
  const pageIndex = $derived(Math.min(session.selectedPage, Math.max(0, pageCount - 1)));
  const pageSize = $derived(activeDoc?.ingested.pageSizes[pageIndex] ?? { width: 612, height: 792 });
  const scale = $derived(session.zoom);

  const pageUnit = $derived(
    activeDoc?.ingested.units.find((u) => u.kind === 'page' && u.page === pageIndex),
  );

  const selectedDet = $derived(
    session.detections.find((d) => d.id === session.selectedDetectionId) ?? null,
  );

  const QUICK_LABELS = ['[[REDACTED]]', '[[TAXPAYER]]', '[[SPOUSE]]', '[[COMPANY]]', '[[ADDRESS]]', '[[ACCOUNT]]'];

  // Spreadsheet cell review rows when viewing an .xlsx document in Debug/Advanced Review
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
    label: string;
    isManual: boolean;
  }

  const overlays = $derived.by<OverlayBox[]>(() => {
    const doc = activeDoc;
    if (!doc || doc.ingested.meta.kind === 'xlsx') return [];
    const docUnits = new Map(doc.ingested.units.map((u) => [u.id, u]));
    const boxes: OverlayBox[] = [];
    for (const det of session.detections) {
      if (det.docId !== doc.ingested.meta.id) continue;
      // In simple mode, hide rejected boxes unless currently focused from a safety-check jump
      const isFocusedRejected =
        det.id === session.selectedDetectionId || det.id === session.highlightedIssue?.detectionId;
      if (!session.debugMode && det.status === 'rejected' && !isFocusedRejected) continue;
      const unit = docUnits.get(det.unitId);
      if (!unit || unit.page !== pageIndex) continue;
      const color = colorForPiiType(det.type);
      const label = session.tagForDetection(det);
      const isManual = det.detector.startsWith('manual:');
      if (det.manualRect) {
        boxes.push({ det, rect: det.manualRect, color, label, isManual });
      } else if (unit.kind === 'form' && unit.tokens[0]?.bbox) {
        boxes.push({ det, rect: unit.tokens[0].bbox, color, label, isManual });
      } else {
        for (const r of rectsForSpan(unit, det.start, det.end)) {
          boxes.push({ det, rect: r, color, label, isManual });
        }
      }
    }
    return boxes;
  });

  const activeIssueHighlight = $derived(
    session.highlightedIssue &&
      activeDoc &&
      session.highlightedIssue.docId === activeDoc.ingested.meta.id &&
      session.highlightedIssue.pageIndex === pageIndex
      ? session.highlightedIssue
      : null,
  );

  // Scroll smoothly to jumped safety-check issue once rendered
  $effect(() => {
    const seq = session.highlightedIssue?.seq;
    const targetDetId = session.highlightedIssue?.detectionId;
    if (!seq) return;
    const timer = setTimeout(() => {
      const target =
        document.querySelector('[data-issue-highlight="true"]') ??
        (targetDetId ? document.querySelector(`[data-redaction-box="${CSS.escape(targetDetId)}"]`) : null);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
    }, 60);
    return () => clearTimeout(timer);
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
      const seq = ++renderSeq;
      void renderPdfPageToCanvas(doc.rawBytes, idx, canvas, sc, doc.password).catch(() => {
        if (seq !== renderSeq) return;
      });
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
      x: Math.max(0, Math.min(pageSize.width, (e.clientX - bounds.left) / scale)),
      y: Math.max(0, Math.min(pageSize.height, (e.clientY - bounds.top) / scale)),
    };
  }

  function handleMouseDown(e: MouseEvent) {
    if (activeBoxDrag) return;
    if (!drawMode) {
      // Clicking bare page canvas deselects current box and clears jump highlight
      session.selectedDetectionId = null;
      session.highlightedIssue = null;
      return;
    }
    const container = e.currentTarget as HTMLElement;
    const pt = clientToPageCoords(e, container);
    dragStart = pt;
    dragCurrent = pt;
  }

  function handleMouseMove(e: MouseEvent) {
    const container = e.currentTarget as HTMLElement;
    if (activeBoxDrag) {
      const pt = clientToPageCoords(e, container);
      const dx = pt.x - activeBoxDrag.startPt.x;
      const dy = pt.y - activeBoxDrag.startPt.y;
      const orig = activeBoxDrag.origRect;
      if (activeBoxDrag.mode === 'move') {
        const nextX = Math.max(0, Math.min(pageSize.width - orig.w, orig.x + dx));
        const nextY = Math.max(0, Math.min(pageSize.height - orig.h, orig.y + dy));
        session.updateManualBoxRect(activeBoxDrag.detId, { x: nextX, y: nextY, w: orig.w, h: orig.h });
      } else {
        const nextW = Math.max(14, Math.min(pageSize.width - orig.x, orig.w + dx));
        const nextH = Math.max(10, Math.min(pageSize.height - orig.y, orig.h + dy));
        session.updateManualBoxRect(activeBoxDrag.detId, { x: orig.x, y: orig.y, w: nextW, h: nextH });
      }
      return;
    }

    if (!drawMode || !dragStart) return;
    dragCurrent = clientToPageCoords(e, container);
  }

  function handleMouseUp() {
    if (activeBoxDrag) {
      const finished = activeBoxDrag;
      activeBoxDrag = null;
      const updated = session.detections.find((d) => d.id === finished.detId);
      if (updated?.manualRect) {
        session.logManualBoxAdjustment(finished.detId, finished.mode, finished.origRect, updated.manualRect);
      }
      return;
    }
    if (!drawMode || !dragStart || !dragCurrent) return;
    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);
    dragStart = null;
    dragCurrent = null;
    if (w >= 8 && h >= 8) {
      const created = session.drawManualBox(pageIndex, { x, y, w, h }, manualType, '[[REDACTED]]');
      if (created) {
        // Exit draw mode so user can immediately type a label or move/resize if they want
        drawMode = false;
        setTimeout(() => labelInputEl?.focus(), 0);
      }
    }
  }

  function startBoxDrag(e: MouseEvent, ov: OverlayBox, mode: 'move' | 'resize') {
    if (!ov.isManual || drawMode) return;
    e.stopPropagation();
    const container = (e.currentTarget as HTMLElement).closest('[data-page-canvas="true"]') as HTMLElement | null;
    if (!container) return;
    session.selectedDetectionId = ov.det.id;
    activeBoxDrag = {
      detId: ov.det.id,
      mode,
      startPt: clientToPageCoords(e, container),
      origRect: { ...ov.rect },
    };
  }
</script>

<section style="display: flex; flex-direction: column; height: 100%; background: #0b1120; border: 1px solid var(--border); border-radius: 10px; overflow: hidden;">
  <div style="display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; justify-content: space-between; padding: 0.55rem 0.8rem; background: var(--bg-panel); border-bottom: 1px solid var(--border); font-size: 0.84rem;">
    <div style="display: flex; gap: 0.45rem; align-items: center; flex-wrap: wrap;">
      {#if session.docs.length > 1 || session.debugMode}
        <select
          id="doc-select"
          aria-label="Choose document"
          value={activeDoc?.ingested.meta.id ?? ''}
          onchange={(e) => {
            session.selectedDocId = (e.currentTarget as HTMLSelectElement).value;
            session.selectedPage = 0;
          }}
        >
          {#each session.docs as d}
            <option value={d.ingested.meta.id}>
              {d.ingested.meta.fileName}
            </option>
          {/each}
        </select>
      {:else if activeDoc}
        <strong style="font-size: 0.86rem;">{activeDoc.ingested.meta.fileName}</strong>
      {/if}

      {#if !isXlsx && pageCount > 1}
        <div style="display: inline-flex; align-items: center; gap: 0.3rem;">
          <button type="button" onclick={() => (session.selectedPage = Math.max(0, pageIndex - 1))} disabled={pageIndex <= 0} aria-label="Previous page">◀</button>
          <span style="font-size: 0.82rem; color: var(--text-muted);">Page {pageIndex + 1} of {pageCount}</span>
          <button type="button" onclick={() => (session.selectedPage = Math.min(pageCount - 1, pageIndex + 1))} disabled={pageIndex >= pageCount - 1} aria-label="Next page">▶</button>
        </div>
      {/if}
    </div>

    {#if !isXlsx && activeDoc}
      <div style="display: flex; gap: 0.45rem; align-items: center; flex-wrap: wrap;">
        <button
          type="button"
          class={drawMode ? 'primary' : ''}
          onclick={() => (drawMode = !drawMode)}
          style="font-weight: 600;"
          title="Drag a box anywhere on the page to black out text, signatures, or logos"
        >
          {drawMode ? '✓ Drag on Page to Cover (Cancel)' : '+ Draw Redaction Box'}
        </button>

        {#if drawMode && session.debugMode}
          <select value={manualType} onchange={(e) => (manualType = (e.currentTarget as HTMLSelectElement).value as PiiType)}>
            {#each PII_TYPES as t}
              <option value={t}>{t}</option>
            {/each}
          </select>
        {/if}

        <div style="display: inline-flex; align-items: center; gap: 0.25rem; margin-left: 0.25rem;">
          <button type="button" onclick={() => (session.zoom = Math.max(0.6, +(session.zoom - 0.15).toFixed(2)))} aria-label="Zoom out">−</button>
          <span style="font-size: 0.8rem; min-width: 42px; text-align: center; color: var(--text-muted);">{Math.round(scale * 100)}%</span>
          <button type="button" onclick={() => (session.zoom = Math.min(2.5, +(session.zoom + 0.15).toFixed(2)))} aria-label="Zoom in">+</button>
        </div>

        {#if session.debugMode}
          <label style="display: flex; align-items: center; gap: 0.25rem; cursor: pointer; color: var(--text-muted); font-size: 0.78rem;">
            <input
              type="checkbox"
              checked={session.showDebugTokens}
              onchange={(e) => (session.showDebugTokens = (e.currentTarget as HTMLInputElement).checked)}
            />
            Tokens
          </label>
        {/if}
      </div>
    {/if}
  </div>

  {#if drawMode}
    <div style="padding: 0.4rem 0.85rem; background: rgba(2, 132, 199, 0.18); border-bottom: 1px solid var(--accent); font-size: 0.8rem; color: #e0f2fe; display: flex; justify-content: space-between; align-items: center;">
      <span>Click and drag anywhere on the page to draw a dark redaction box over anything you want hidden.</span>
      <button type="button" onclick={() => (drawMode = false)} style="padding: 0.15rem 0.5rem; font-size: 0.75rem;">Done</button>
    </div>
  {:else if selectedDet && selectedDet.docId === activeDoc?.ingested.meta.id && !isXlsx}
    <div style="padding: 0.48rem 0.85rem; background: var(--bg-elevated); border-bottom: 1px solid var(--accent); font-size: 0.8rem; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem;">
      <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
        <span style="color: var(--text-muted);">Box text:</span>
        <input
          bind:this={labelInputEl}
          type="text"
          aria-label="Text written on redaction box"
          placeholder="[[REDACTED]]"
          value={selectedDet.customLabel ?? session.tagForDetection(selectedDet)}
          onfocus={(e) => {
            labelBeforeEdit = (e.currentTarget as HTMLInputElement).value;
          }}
          oninput={(e) => session.updateDetectionCustomLabel(selectedDet.id, (e.currentTarget as HTMLInputElement).value)}
          onblur={(e) => {
            session.commitDetectionCustomLabel(selectedDet.id, labelBeforeEdit, (e.currentTarget as HTMLInputElement).value);
          }}
          style="width: 170px; padding: 0.24rem 0.5rem; font-size: 0.8rem;"
        />
        <div style="display: inline-flex; gap: 0.22rem; flex-wrap: wrap;">
          {#each QUICK_LABELS as preset}
            <button
              type="button"
              onclick={() => {
                const prev = selectedDet.customLabel ?? session.tagForDetection(selectedDet);
                session.updateDetectionCustomLabel(selectedDet.id, preset);
                session.commitDetectionCustomLabel(selectedDet.id, prev, preset);
              }}
              style="padding: 0.14rem 0.4rem; font-size: 0.72rem; background: var(--bg-panel);"
            >
              {preset}
            </button>
          {/each}
        </div>
      </div>

      <div style="display: flex; align-items: center; gap: 0.35rem;">
        {#if selectedDet.status === 'rejected'}
          <button
            type="button"
            class="primary"
            onclick={() => session.rehideDetectionAndCoLocatedTwins(selectedDet.id)}
            style="padding: 0.2rem 0.55rem; font-size: 0.76rem;"
          >
            Re-hide Box
          </button>
          <button
            type="button"
            onclick={() => {
              session.updateStatus(selectedDet.id, 'accepted', 'value');
              session.highlightedIssue = null;
            }}
            style="padding: 0.2rem 0.5rem; font-size: 0.75rem;"
            title="Re-hide every occurrence of this value across all pages"
          >
            Re-hide All Matches
          </button>
        {:else}
          <button
            type="button"
            class="danger"
            onclick={() => session.removeDetection(selectedDet.id)}
            style="padding: 0.2rem 0.55rem; font-size: 0.76rem;"
          >
            {selectedDet.detector.startsWith('manual:') ? 'Delete Box' : 'Un-redact This'}
          </button>
          {#if !selectedDet.detector.startsWith('manual:')}
            <button
              type="button"
              onclick={() => session.updateStatus(selectedDet.id, 'rejected', 'value')}
              style="padding: 0.2rem 0.5rem; font-size: 0.75rem;"
              title="Un-redact every copy of this exact word/phrase across all pages"
            >
              Un-redact All Matches
            </button>
          {/if}
        {/if}
      </div>
    </div>
  {:else if activeIssueHighlight && !selectedDet && !isXlsx}
    <div style="padding: 0.45rem 0.85rem; background: rgba(245, 158, 11, 0.14); border-bottom: 1px solid var(--warn); font-size: 0.8rem; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem;">
      <span>
        <strong style="color: var(--warn);">Unhidden item:</strong>
        <code style="margin-left: 0.3rem;">{activeIssueHighlight.text}</code>
      </span>
      <div style="display: inline-flex; gap: 0.35rem;">
        <button
          type="button"
          class="primary"
          onclick={() => {
            session.searchAndRedactAll(activeIssueHighlight.text, activeIssueHighlight.type ?? 'ID_OTHER');
            session.highlightedIssue = null;
          }}
          style="padding: 0.18rem 0.55rem; font-size: 0.75rem;"
        >
          Hide All Matches
        </button>
        <button
          type="button"
          onclick={() => (session.highlightedIssue = null)}
          style="padding: 0.18rem 0.45rem; font-size: 0.75rem;"
        >
          Dismiss
        </button>
      </div>
    </div>
  {/if}

  <div style="position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column;">
    <div style="flex: 1; overflow: auto; padding: 1.15rem 1.15rem 3.5rem 1.15rem; display: flex; justify-content: center; align-items: flex-start;">
    {#if activeDoc && isXlsx}
      <div style="width: 100%; max-width: 980px;" class="md-rendered">
        <h3 style="margin-top: 0;">Spreadsheet Detections — <code>{activeDoc.ingested.meta.fileName}</code></h3>
        {#if xlsxCellRows.length === 0}
          <p style="color: var(--text-muted);">No cell-level PII detected in this workbook.</p>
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
                      {row.det.status === 'rejected' ? 'Hide' : 'Un-redact'}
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
        data-page-canvas="true"
        aria-label="Document page canvas"
        onmousedown={handleMouseDown}
        onmousemove={handleMouseMove}
        onmouseup={handleMouseUp}
        onmouseleave={handleMouseUp}
        style="position: relative; width: {pageSize.width * scale}px; height: {pageSize.height * scale}px; background: #fff; box-shadow: 0 10px 30px rgba(0,0,0,0.45); user-select: none; cursor: {drawMode ? 'crosshair' : 'default'}; flex-shrink: 0;"
      >
        {#if activeDoc.ingested.meta.kind === 'pdf'}
          <canvas
            bind:this={canvasEl}
            style="display: block; width: {pageSize.width * scale}px; height: {pageSize.height * scale}px;"
          ></canvas>
        {:else if imageUrl}
          <img
            src={imageUrl}
            alt="Scanned document page"
            style="display: block; width: {pageSize.width * scale}px; height: {pageSize.height * scale}px; object-fit: contain;"
          />
        {/if}

        {#if session.debugMode && session.showDebugTokens && pageUnit}
          {#each pageUnit.tokens as tok}
            {#if tok.bbox}
              <div
                title="{tok.source}: {tok.text}"
                style="position: absolute; left: {tok.bbox.x * scale}px; top: {tok.bbox.y * scale}px; width: {tok.bbox.w * scale}px; height: {tok.bbox.h * scale}px; border: 1px dashed rgba(56, 189, 248, 0.55); pointer-events: none;"
              ></div>
            {/if}
          {/each}
        {/if}

        {#each overlays as ov (ov.det.id + '_' + Math.round(ov.rect.x) + '_' + Math.round(ov.rect.y))}
          {@const isSelected = session.selectedDetectionId === ov.det.id}
          {@const isRejected = ov.det.status === 'rejected'}
          {@const boxW = Math.max(8, (ov.rect.w + 4) * scale)}
          {@const boxH = Math.max(8, (ov.rect.h + 2) * scale)}
          {@const fontSize = Math.min(11, Math.max(7, boxH * 0.58))}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            data-redaction-box={ov.det.id}
            title={isRejected ? `Un-redacted (${ov.det.text}) — click to re-hide` : `${ov.label} — click to edit label or un-redact`}
            onmousedown={(e) => {
              if (ov.isManual && !drawMode) {
                startBoxDrag(e, ov, 'move');
              } else {
                e.stopPropagation();
              }
            }}
            onclick={(e) => {
              e.stopPropagation();
              session.selectedDetectionId = ov.det.id;
            }}
            style="position: absolute; left: {Math.max(0, (ov.rect.x - 2) * scale)}px; top: {Math.max(0, (ov.rect.y - 1) * scale)}px; width: {boxW}px; height: {boxH}px; background: {isRejected ? (peekRedactions ? 'transparent' : 'rgba(100,116,139,0.12)') : peekRedactions ? 'transparent' : '#0f172a'}; border: {isSelected ? '2px solid var(--accent)' : isRejected ? '1.5px dashed ' + ov.color : peekRedactions ? '1.5px solid ' + ov.color : '1px solid rgba(148,163,184,0.45)'}; border-radius: 2px; display: flex; align-items: center; padding: 0 3px; overflow: hidden; cursor: {drawMode ? 'crosshair' : ov.isManual ? 'move' : 'pointer'}; box-sizing: border-box; box-shadow: {isSelected ? '0 0 0 2px rgba(56,189,248,0.35)' : 'none'};"
          >
            {#if !isRejected && !peekRedactions && boxW >= 24 && boxH >= 8}
              <span style="color: #f8fafc; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; font-size: {fontSize}px; line-height: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none;">
                {ov.label}
              </span>
            {/if}

            {#if ov.isManual && isSelected && !drawMode}
              <div
                title="Drag to resize box"
                onmousedown={(e) => startBoxDrag(e, ov, 'resize')}
                style="position: absolute; right: 0; bottom: 0; width: 10px; height: 10px; background: var(--accent); cursor: nwse-resize; border-top-left-radius: 2px;"
              ></div>
            {/if}
          </div>
        {/each}

        {#if activeIssueHighlight?.rect}
          {@const hr = activeIssueHighlight.rect}
          <div
            data-issue-highlight="true"
            style="position: absolute; left: {Math.max(0, (hr.x - 4) * scale)}px; top: {Math.max(0, (hr.y - 3) * scale)}px; width: {Math.max(14, (hr.w + 8) * scale)}px; height: {Math.max(12, (hr.h + 6) * scale)}px; border: 2.5px solid var(--warn); background: rgba(245, 158, 11, 0.16); border-radius: 3px; box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.32); pointer-events: none; z-index: 15;"
          ></div>
        {/if}

        {#if dragStart && dragCurrent}
          <div
            style="position: absolute; left: {Math.min(dragStart.x, dragCurrent.x) * scale}px; top: {Math.min(dragStart.y, dragCurrent.y) * scale}px; width: {Math.abs(dragCurrent.x - dragStart.x) * scale}px; height: {Math.abs(dragCurrent.y - dragStart.y) * scale}px; border: 2px solid var(--accent); background: rgba(15, 23, 42, 0.72); pointer-events: none; border-radius: 2px;"
          ></div>
        {/if}
      </div>
    {:else}
      <div style="margin: auto; text-align: center; color: var(--text-muted); max-width: 420px; padding: 2rem;">
        <p style="font-size: 1.05rem; color: var(--text); margin-bottom: 0.5rem;">No files added yet</p>
        <p style="font-size: 0.88rem;">
          Go to <strong>1. Add Files</strong> or drop a PDF or scan anywhere on this window to get started.
        </p>
        <button type="button" class="primary" onclick={() => (session.activeTab = 'intake')} style="margin-top: 0.65rem;">
          Go to 1. Add Files
        </button>
      </div>
    {/if}
    </div>

    {#if activeDoc && !isXlsx}
      <label
        data-peek-redactions-toggle="true"
        title="Hide redaction fills (keep outlines) to inspect text underneath"
        style="position: absolute; right: 1rem; bottom: 1rem; z-index: 20; display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.36rem 0.65rem; border-radius: 999px; background: {peekRedactions ? 'rgba(2, 132, 199, 0.92)' : 'rgba(15, 23, 42, 0.88)'}; color: {peekRedactions ? '#f8fafc' : '#e2e8f0'}; border: 1px solid {peekRedactions ? 'var(--accent)' : 'rgba(148, 163, 184, 0.45)'}; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45); backdrop-filter: blur(6px); cursor: pointer; font-size: 0.76rem; font-weight: 500; user-select: none;"
      >
        <input
          type="checkbox"
          bind:checked={peekRedactions}
          aria-label="Hide redaction fills to inspect text underneath"
          style="margin: 0; cursor: pointer; accent-color: var(--accent);"
        />
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          style="flex-shrink: 0;"
        >
          {#if peekRedactions}
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
          {:else}
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
            <line x1="3" y1="3" x2="21" y2="21" />
          {/if}
        </svg>
        <span>{peekRedactions ? 'Peeking' : 'Peek'}</span>
      </label>
    {/if}
  </div>
</section>
