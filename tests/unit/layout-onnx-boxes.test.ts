import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { buildAnonymizedExport } from '../../src/anonymize/exporter';
import { createManualBoxDetection } from '../../src/app/review-ops';
import { buildUnitFromWords, rectsForSpan } from '../../src/core/units';
import { mapOnnxTokenPredictionsToMatches } from '../../src/detect/onnx-ner';

describe('3-Layer Redaction Architecture (2D XY-Cut Layout, ONNX PII Mapper, Custom Box Labels, Sub-Token Rects)', () => {
  it('separates independent 2-column address/payer blocks via 2D XY-cut while keeping key-value and numeric tables row-aligned', () => {
    const unit = buildUnitFromWords('u_xy', 'doc1', 0, [
      // Left recipient column (x=40..140)
      { text: 'Claire', bbox: { x: 40, y: 100, w: 30, h: 10 }, source: 'native' },
      { text: 'Morel', bbox: { x: 74, y: 100, w: 30, h: 10 }, source: 'native' },
      { text: '19', bbox: { x: 40, y: 114, w: 12, h: 10 }, source: 'native' },
      { text: 'rue', bbox: { x: 56, y: 114, w: 18, h: 10 }, source: 'native' },
      { text: 'Legendre', bbox: { x: 78, y: 114, w: 46, h: 10 }, source: 'native' },
      { text: '75017', bbox: { x: 40, y: 128, w: 28, h: 10 }, source: 'native' },
      { text: 'PARIS', bbox: { x: 72, y: 128, w: 32, h: 10 }, source: 'native' },

      // Right payer column (x=360..520) on identical Y coordinates!
      { text: 'Payer:', bbox: { x: 360, y: 100, w: 30, h: 10 }, source: 'native' },
      { text: 'Apex', bbox: { x: 394, y: 100, w: 26, h: 10 }, source: 'native' },
      { text: 'Capital', bbox: { x: 424, y: 100, w: 34, h: 10 }, source: 'native' },
      { text: '100', bbox: { x: 360, y: 114, w: 18, h: 10 }, source: 'native' },
      { text: 'Main', bbox: { x: 382, y: 114, w: 24, h: 10 }, source: 'native' },
      { text: 'Street', bbox: { x: 410, y: 114, w: 30, h: 10 }, source: 'native' },
      { text: 'NEW', bbox: { x: 360, y: 128, w: 22, h: 10 }, source: 'native' },
      { text: 'YORK', bbox: { x: 386, y: 128, w: 26, h: 10 }, source: 'native' },
      { text: 'NY', bbox: { x: 416, y: 128, w: 14, h: 10 }, source: 'native' },
      { text: '10004', bbox: { x: 434, y: 128, w: 28, h: 10 }, source: 'native' },

      // Financial numeric table below (vertical gap > 30pt -> separate band, MUST stay row-aligned!)
      { text: '1d.', bbox: { x: 40, y: 180, w: 16, h: 10 }, source: 'native' },
      { text: 'PROCEEDS', bbox: { x: 60, y: 180, w: 54, h: 10 }, source: 'native' },
      { text: '$43,491.84', bbox: { x: 440, y: 180, w: 55, h: 10 }, source: 'native' },
      { text: '1e.', bbox: { x: 40, y: 194, w: 16, h: 10 }, source: 'native' },
      { text: 'BASIS', bbox: { x: 60, y: 194, w: 34, h: 10 }, source: 'native' },
      { text: '$13,933.92', bbox: { x: 440, y: 194, w: 55, h: 10 }, source: 'native' },
    ]);

    // Left column stays intact without interleaving "Payer:"
    expect(unit.text).toContain('Claire Morel\n19 rue Legendre\n75017 PARIS');
    // Right column stays intact
    expect(unit.text).toContain('Payer: Apex Capital\n100 Main Street\nNEW YORK NY 10004');
    // Financial table stays aligned row-by-row
    expect(unit.text).toContain('1d. PROCEEDS   $43,491.84');
    expect(unit.text).toContain('1e. BASIS   $13,933.92');
  });

  it('slices sub-token spans proportionally in rectsForSpan (e.g. EIN right after colon without space)', () => {
    const unit = buildUnitFromWords('u_sub', 'doc1', 0, [
      { text: 'NUMBER:12-3456789', bbox: { x: 100, y: 50, w: 170, h: 12 }, source: 'native' },
    ]);
    const start = unit.text.indexOf('12-3456789');
    const end = start + '12-3456789'.length;
    const rects = rectsForSpan(unit, start, end);
    expect(rects).toHaveLength(1);
    // "NUMBER:" is 7 of 17 chars -> x should start at 100 + (7/17)*170 = 170, width = 100
    expect(rects[0].x).toBeCloseTo(170, 1);
    expect(rects[0].w).toBeCloseTo(100, 1);
  });

  it('maps multilang-pii-ner ONNX BIO tokens into merged PERSON/ADDRESS spans while strictly protecting numbers & dates', () => {
    const text =
      'Employee: Elena Sofia Valdez\n22 Rue des Martyrs\n75020 Paris\nProceeds $43,491.84 on 02/24/25\nRFR 38509\nCall 0809 401 401';

    const matches = mapOnnxTokenPredictionsToMatches(text, [
      { entity: 'B-GIVENNAME', score: 0.96, word: '▁Elena' },
      { entity: 'B-GIVENNAME', score: 0.94, word: '▁Sofia' },
      { entity: 'B-SURNAME', score: 0.98, word: '▁Valdez' },
      { entity: 'B-BUILDINGNUM', score: 0.92, word: '▁22' },
      { entity: 'B-STREET', score: 0.95, word: '▁Rue' },
      { entity: 'I-STREET', score: 0.94, word: '▁des' },
      { entity: 'I-STREET', score: 0.96, word: '▁Martyrs' },
      { entity: 'B-ZIPCODE', score: 0.95, word: '▁75020' },
      { entity: 'B-CITY', score: 0.97, word: '▁Paris' },
      // False-positive candidates that MUST be blocked:
      { entity: 'B-TAXNUM', score: 0.91, word: '▁$43,491.84' },
      { entity: 'B-DATE', score: 0.99, word: '▁02/24/25' },
      { entity: 'B-ZIPCODE', score: 0.93, word: '▁38509' },
      { entity: 'B-TELEPHONENUM', score: 0.92, word: '▁0809' },
      { entity: 'I-TELEPHONENUM', score: 0.92, word: '▁401' },
      { entity: 'I-TELEPHONENUM', score: 0.92, word: '▁401' },
    ]);

    const mapped = matches.map((m) => ({ type: m.type, text: text.slice(m.start, m.end) }));
    expect(mapped).toEqual([
      { type: 'PERSON', text: 'Elena Sofia Valdez' },
      { type: 'ADDRESS', text: '22 Rue des Martyrs' },
      { type: 'ADDRESS', text: '75020 Paris' },
    ]);
  });

  it('supports custom editable labels on manual boxes in anonymized text export', () => {
    const unit = buildUnitFromWords('u_man', 'doc1', 0, [
      { text: 'Logo', bbox: { x: 20, y: 20, w: 40, h: 12 }, source: 'native' },
      { text: 'SecretCo', bbox: { x: 70, y: 20, w: 60, h: 12 }, source: 'native' },
      { text: '$12,500.00', bbox: { x: 200, y: 20, w: 65, h: 12 }, source: 'native' },
    ]);

    const boxDet = createManualBoxDetection(unit, { x: 68, y: 18, w: 64, h: 16 }, 'ORG', '[[MY_CUSTOM_CO]]');
    expect(boxDet.customLabel).toBe('[[MY_CUSTOM_CO]]');

    const doc = {
      meta: { id: 'doc1', fileName: 'test.pdf', label: 'Doc 1', docType: 'PDF', kind: 'pdf' as const, pageCount: 1, sha256: 'abc' },
      pageSizes: [{ width: 612, height: 792 }],
      units: [unit],
      formFields: [],
      droppedHiddenCount: 0,
      ocrWarnings: [],
    };
    const entities = buildEntitiesFromDetections([boxDet], [unit]);
    const bundle = buildAnonymizedExport([doc], [boxDet], entities, { taxYear: 2025 });
    expect(bundle.markdown).toContain('[[MY_CUSTOM_CO]]');
    expect(bundle.markdown).toContain('$12,500.00');
    expect(bundle.markdown).not.toContain('SecretCo');
  });
});
