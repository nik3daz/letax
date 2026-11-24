import { describe, expect, it } from 'vitest';
import {
  buildDetectionToEntityMap,
  buildEntitiesFromDetections,
  formatDetectionTag,
} from '../../src/anonymize/entities';
import {
  addSearchRedactions,
  assignEntityRole,
  createManualBoxDetection,
  mergeEntities,
  setDetectionStatus,
  splitDetectionOutOfEntity,
} from '../../src/app/review-ops';
import { buildUnitFromWords } from '../../src/core/units';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';

describe('M3 — Cross-document Entity Grouping, Roles, Manual Box, Search Redact, and Review Ops', () => {
  it('groups entities consistently across synthetic US W-2, Form 1040, and FR Avis d’imposition', async () => {
    const packet = await generateSyntheticDemoPacket();
    expect(packet).toHaveLength(3);

    const ingestedDocs = [];
    for (const f of packet) {
      ingestedDocs.push(await ingestPdfBytes(f.bytes, { fileName: f.fileName, runOcr: false }));
    }
    const allUnits = ingestedDocs.flatMap((d) => d.units);
    const dets = runDetectionEnsemble(allUnits);
    const entities = buildEntitiesFromDetections(dets, allUnits);
    const detToEnt = buildDetectionToEntityMap(entities);

    const taxpayer = entities.find((e) => e.role === 'TAXPAYER');
    expect(taxpayer).toBeDefined();
    expect(taxpayer!.tag).toBe('[[TAXPAYER]]');
    expect(taxpayer!.displayName).toContain('Sophia Laurent');

    const spouse = entities.find((e) => e.role === 'SPOUSE');
    expect(spouse).toBeDefined();
    expect(spouse!.tag).toBe('[[SPOUSE]]');
    expect(spouse!.displayName).toContain('Marc Laurent');

    // Sophia's SSN 987-65-4320 across W-2 and 1040 links to [[SSN_TAXPAYER]]
    const ssnDet = dets.find((d) => d.type === 'SSN' && d.text.includes('987-65-4320'));
    expect(ssnDet).toBeDefined();
    expect(formatDetectionTag(ssnDet!, detToEnt.get(ssnDet!.id))).toBe('[[SSN_TAXPAYER]]');

    // Employer EIN links to [[EIN_EMPLOYER_1]]
    const einDet = dets.find((d) => d.type === 'EIN' && d.text === '12-3456789');
    expect(einDet).toBeDefined();
    expect(formatDetectionTag(einDet!, detToEnt.get(einDet!.id))).toBe('[[EIN_EMPLOYER_1]]');

    // French IBAN links to [[IBAN_BANK_1]]
    const ibanDet = dets.find((d) => d.type === 'IBAN');
    expect(ibanDet).toBeDefined();
    expect(formatDetectionTag(ibanDet!, detToEnt.get(ibanDet!.id))).toBe('[[IBAN_BANK_1]]');
  });

  it('supports accept/reject by item, value, and type; manual box drawing; search-redact; and entity merge/split/role', () => {
    const unit = buildUnitFromWords('u1', 'doc1', 0, [
      { text: 'Taxpayer:', bbox: { x: 40, y: 40, w: 50, h: 12 }, source: 'native' },
      { text: 'Alice', bbox: { x: 100, y: 40, w: 30, h: 12 }, source: 'native' },
      { text: 'Wonder', bbox: { x: 135, y: 40, w: 45, h: 12 }, source: 'native' },
      { text: 'Codeword:', bbox: { x: 40, y: 80, w: 55, h: 12 }, source: 'native' },
      { text: 'PROJECT_ORION', bbox: { x: 110, y: 80, w: 90, h: 12 }, source: 'native' },
      { text: 'Alice', bbox: { x: 40, y: 120, w: 30, h: 12 }, source: 'native' },
    ]);

    let dets = runDetectionEnsemble([unit]);
    const firstAlice = dets.find((d) => d.text.includes('Alice'))!;
    expect(firstAlice).toBeDefined();

    // Reject by value -> rejects all "Alice" occurrences
    dets = setDetectionStatus(dets, firstAlice.id, 'rejected', 'value');
    expect(dets.filter((d) => d.text.includes('Alice')).every((d) => d.status === 'rejected')).toBe(true);

    // Re-accept by type
    dets = setDetectionStatus(dets, firstAlice.id, 'accepted', 'type');
    expect(dets.filter((d) => d.type === 'PERSON').every((d) => d.status === 'accepted')).toBe(true);

    // Draw manual box around PROJECT_ORION token
    const manTok = createManualBoxDetection(unit, { x: 105, y: 76, w: 100, h: 20 }, 'DOC_REF');
    expect(manTok.text).toBe('PROJECT_ORION');
    expect(manTok.detector).toBe('manual:box');

    // Draw manual box on empty signature image area
    const manRegion = createManualBoxDetection(unit, { x: 350, y: 500, w: 120, h: 40 }, 'ID_OTHER');
    expect(manRegion.detector).toBe('manual:region');
    expect(manRegion.manualRect).toEqual({ x: 350, y: 500, w: 120, h: 40 });

    // Search -> redact all
    const srch = addSearchRedactions([unit], dets, 'PROJECT_ORION', 'DOC_REF');
    expect(srch.addedCount).toBe(1);
    dets = srch.detections;

    // Entity role reassignment, merge, and split
    let entities = buildEntitiesFromDetections(dets, [unit]);
    expect(entities.length).toBeGreaterThanOrEqual(2);
    const e0 = entities[0];
    const e1 = entities[1];

    entities = assignEntityRole(entities, e1.id, 'TAXPAYER');
    expect(entities.find((e) => e.id === e1.id)!.tag).toBe('[[TAXPAYER]]');
    // Previous TAXPAYER was demoted so [[TAXPAYER]] stays unique
    expect(entities.filter((e) => e.tag === '[[TAXPAYER]]')).toHaveLength(1);

    const beforeCount = entities.length;
    entities = mergeEntities(entities, e1.id, e0.id);
    expect(entities.length).toBe(beforeCount - 1);

    const merged = entities.find((e) => e.id === e1.id)!;
    const splitDetId = merged.detectionIds[merged.detectionIds.length - 1];
    entities = splitDetectionOutOfEntity(entities, merged.id, splitDetId, dets);
    expect(entities.length).toBe(beforeCount);
  });
});
