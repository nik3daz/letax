import { describe, expect, it } from 'vitest';
import { buildUnitFromWords } from '../../src/core/units';
import {
  buildExportedEditLogPayload,
  buildSanitizedContextSnippet,
  editLogStore,
  isSafeToLogAsFalsePositive,
  normalizeBoxToPagePct,
  toCharShape,
} from '../../src/telemetry/edit-log';

describe('Privacy-Safe Manual Edit Log Telemetry', () => {
  it('converts sensitive values to structural character shapes without retaining real characters', () => {
    expect(toCharShape('Claire Morel')).toBe('Aaaaaa Aaaaa');
    expect(toCharShape('U98765432')).toBe('A99999999');
    expect(toCharShape('FR76 3000 6000 0112\n3456 7890 189')).toBe('AA99 9999 9999 9999 ↵ 9999 9999 999');
    expect(toCharShape('75017 PARIS')).toBe('99999 AAAAA');
  });

  it('allows benign un-redacted false positives raw while blocking accidental hard-ID leaks', () => {
    expect(isSafeToLogAsFalsePositive('State tax')).toBe(true);
    expect(isSafeToLogAsFalsePositive('INFORMATIONS JOURNALIERES')).toBe(true);
    expect(isSafeToLogAsFalsePositive('AMAZON COM INC')).toBe(true);
    expect(isSafeToLogAsFalsePositive('24701 V 22 JT')).toBe(true);

    // Safety belt: never log raw email, valid SSN, valid NIR, or valid IBAN even if un-redacted
    expect(isSafeToLogAsFalsePositive('jane.doe@example.com')).toBe(false);
    expect(isSafeToLogAsFalsePositive('987-65-4320')).toBe(false);
    expect(isSafeToLogAsFalsePositive('285057510123432')).toBe(false);
    expect(isSafeToLogAsFalsePositive('FR76 3000 6000 0112 3456 7890 189')).toBe(false);
  });

  it('sanitizes surrounding context by replacing neighboring PII with [[TAGS]] and target span with shape marker', () => {
    const unit = buildUnitFromWords('u1', 'doc1', 0, [
      { text: 'Taxpayer:', bbox: { x: 10, y: 10, w: 40, h: 10 }, source: 'native' },
      { text: 'Claire', bbox: { x: 55, y: 10, w: 30, h: 10 }, source: 'native' },
      { text: 'Morel', bbox: { x: 88, y: 10, w: 30, h: 10 }, source: 'native' },
      { text: 'Employee', bbox: { x: 10, y: 30, w: 45, h: 10 }, source: 'native' },
      { text: 'ID:', bbox: { x: 58, y: 30, w: 15, h: 10 }, source: 'native' },
      { text: 'EK991234', bbox: { x: 78, y: 30, w: 45, h: 10 }, source: 'native' },
    ]);

    const nameStart = unit.text.indexOf('Claire Morel');
    const nameEnd = nameStart + 'Claire Morel'.length;
    const missedStart = unit.text.indexOf('EK991234');
    const missedEnd = missedStart + 'EK991234'.length;

    const snippet = buildSanitizedContextSnippet(
      unit,
      missedStart,
      missedEnd,
      [
        {
          id: 'd1',
          unitId: 'u1',
          docId: 'doc1',
          start: nameStart,
          end: nameEnd,
          text: 'Claire Morel',
          type: 'PERSON',
          score: 0.95,
          detector: 'context:labels',
          detectors: ['context:labels'],
          status: 'accepted',
        },
      ],
      () => '[[TAXPAYER]]',
      `<MISSED shape="${toCharShape('EK991234')}" len=8>`,
    );

    expect(snippet).toBeDefined();
    expect(snippet).toContain('[[TAXPAYER]]');
    expect(snippet).toContain('Employee ID: <MISSED shape="AA999999" len=8>');
    expect(snippet).not.toContain('Claire');
    expect(snippet).not.toContain('Morel');
    expect(snippet).not.toContain('EK991234');
  });

  it('persists events, computes normalized box percentages, and builds an aggregated summary payload', async () => {
    await editLogStore.clear();
    expect(await editLogStore.count()).toBe(0);

    const pct = normalizeBoxToPagePct({ x: 60, y: 100, w: 120, h: 20 }, { width: 600, height: 800 });
    expect(pct).toEqual({ xPct: 10, yPct: 12.5, wPct: 20, hPct: 2.5 });

    await editLogStore.append({
      sessionId: 'sess_1',
      action: 'unredact_one',
      docFormType: 'US Form 1099',
      piiType: 'PERSON',
      detectors: ['context:labels'],
      score: 0.89,
      shape: 'Aaaaa aaa',
      rawFalsePositive: 'State tax',
      hitCount: 1,
    });

    await editLogStore.append({
      sessionId: 'sess_1',
      action: 'manual_box_draw',
      docFormType: 'FR Bulletin de paie',
      piiType: 'ID_OTHER',
      detectors: ['manual:box'],
      shape: 'AA999999',
      sanitizedContext: 'No de salarie: <MISSED shape="AA999999" len=8>',
      boxPct: pct,
      hitCount: 1,
    });

    await editLogStore.append({
      sessionId: 'sess_1',
      action: 'manual_box_resize',
      docFormType: 'FR Bulletin de paie',
      piiType: 'ID_OTHER',
      boxPct: pct,
    });

    const payload = buildExportedEditLogPayload(await editLogStore.listAll());
    expect(payload.schemaVersion).toBe(1);
    expect(payload.summary.totalEvents).toBe(3);
    expect(payload.summary.falsePositiveCount).toBe(1);
    expect(payload.summary.missedPiiCount).toBe(1);
    expect(payload.summary.boxAdjustmentCount).toBe(1);
    expect(payload.summary.falsePositivesByDetector['context:labels']).toBe(1);
    expect(payload.summary.topFalsePositives[0].text).toBe('State tax');
    expect(payload.summary.missedPiiByFormType['FR Bulletin de paie']).toBe(1);

    await editLogStore.clear();
    expect(await editLogStore.count()).toBe(0);
  });
});
