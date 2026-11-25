import { describe, expect, it } from 'vitest';
import { buildDetectionToEntityMap, buildEntitiesFromDetections, formatDetectionTag } from '../../src/anonymize/entities';
import { buildRedactedPdf, normalizeRedactionBox } from '../../src/anonymize/redacted-pdf';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { runWindowedContextualNer, splitTextIntoOverlappingWindows } from '../../src/detect/ner';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';
import { verifyRedactedPdf } from '../../src/verify/pdf-gate';
import { nerWorkerImpl } from '../../src/workers/ner.worker';

describe('M7 & M9 — Windowed Contextual NER Worker and Visual Redacted PDF + 4-Stage Gate', () => {
  it('splits long text into overlapping windows, extracts EN/FR contextual entities, and reports Lite tier offline', async () => {
    const longPad = 'Tax calculation commentary without identifiers. '.repeat(40);
    const docText = `${longPad}This affidavit was signed by Maître Élodie Chevalier on behalf of Horizon Bio SAS, residing at 18 rue de la Paix, 75002 Paris.`;

    const windows = splitTextIntoOverlappingWindows(docText, 600, 150);
    expect(windows.length).toBeGreaterThanOrEqual(3);

    const matches = runWindowedContextualNer(docText);
    const extracted = matches.map((m) => `${m.type}:${docText.slice(m.start, m.end)}`);
    expect(extracted.some((s) => s.includes('PERSON:') && s.includes('Élodie Chevalier'))).toBe(true);
    expect(extracted.some((s) => s.includes('ORG:') && s.includes('Horizon Bio SAS'))).toBe(true);
    expect(extracted.some((s) => s.includes('ADDRESS:') && s.includes('18 rue de la Paix'))).toBe(true);

    const status = await nerWorkerImpl.getStatus();
    expect(status.activeTier).toBe('lite');
  });

  it('normalizes PERSON box widths to 60pt buckets, builds a metadata-free redacted PDF, and passes the 4-stage PDF verification gate', async () => {
    const normShort = normalizeRedactionBox({ x: 50, y: 50, w: 28, h: 12 }, 'PERSON', { width: 612, height: 792 });
    const normMed = normalizeRedactionBox({ x: 50, y: 50, w: 46, h: 12 }, 'PERSON', { width: 612, height: 792 });
    // Both 28pt and 46pt names quantize to the exact same 60pt width bucket so name length cannot leak!
    expect(normShort.w).toBe(60);
    expect(normMed.w).toBe(60);

    // Run full redaction + 4-stage gate on synthetic fillable Form 1040 (which has AcroForm fields + SSNs + names!)
    const packet = await generateSyntheticDemoPacket();
    const form1040Bytes = packet[1].bytes;
    const ingested = await ingestPdfBytes(form1040Bytes, { fileName: packet[1].fileName, runOcr: false });
    const dets = runDetectionEnsemble(ingested.units);
    const ents = buildEntitiesFromDetections(dets, ingested.units);
    const detToEnt = buildDetectionToEntityMap(ents);

    const redacted = await buildRedactedPdf({
      rawBytes: form1040Bytes,
      ingested,
      detections: dets,
      tagForDetection: (d) => formatDetectionTag(d, detToEnt.get(d.id)),
      options: {
        dpi: 96,
        burnLabels: true,
        normalizeNameBoxWidths: true,
      },
    });

    expect(redacted.burnedBoxes.length).toBeGreaterThan(5);

    const gate = await verifyRedactedPdf({
      redactedPdfBytes: redacted.pdfBytes,
      acceptedDetections: dets,
      burnedBoxes: redacted.burnedBoxes,
      pageBitmaps: redacted.pageBitmaps,
      dpi: 96,
      extraForbiddenStrings: ['Sophia Laurent', 'Marc Laurent', '987-65-4320'],
    });

    expect(gate).toEqual({
      passed: true,
      structuralErrors: [],
      extractedTextLeaks: [],
      byteScanLeaks: [],
      pixelBurnFailures: [],
    });
  });
});
