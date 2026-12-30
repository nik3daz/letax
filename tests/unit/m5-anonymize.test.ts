import { describe, expect, it } from 'vitest';
import { buildEntitiesFromDetections } from '../../src/anonymize/entities';
import { buildAnonymizedExport } from '../../src/anonymize/exporter';
import {
  generalizeAddress,
  generalizeDob,
  generalizeIban,
  roundAmountsToNearest100,
  stripAdjacentCivilities,
} from '../../src/anonymize/generalizers';
import { reidentifyText } from '../../src/anonymize/reidentify';
import { renderMarkdownPreviewHtml } from '../../src/app/markdown';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { ingestPdfBytes } from '../../src/ingest/pdf';
import { generateSyntheticDemoPacket } from '../../src/ingest/synthetic-demo';
import { verifyAnonymizedText } from '../../src/verify/text-gate';

describe('M5 — Generalizers, Anonymized Markdown/JSON Export, Verification Gate, and Fuzzy Re-identification', () => {
  it('generalizes DOB to year-end age, addresses to US state / FR département, IBAN country, civilities, and rounded amounts', () => {
    expect(generalizeDob('06/18/1984', 2025, '[[DOB_TAXPAYER]]')).toEqual({
      display: '[[DOB_TAXPAYER]] [age at 31 Dec 2025: 41]',
      age: 41,
      birthYear: 1984,
    });
    expect(generalizeDob('14 mars 1958', 2025, '[[DOB_TAXPAYER]]').age).toBe(67);

    expect(generalizeAddress('742 Evergreen Terrace, Cambridge, MA 02138', '[[ADDRESS_TAXPAYER]]')).toEqual({
      display: '[[ADDRESS_TAXPAYER]] [state: MA]',
      state: 'MA',
    });
    expect(generalizeAddress('14 rue de Rivoli, 75004 PARIS', '[[ADDRESS_TAXPAYER]]')).toEqual({
      display: '[[ADDRESS_TAXPAYER]] [département: 75]',
      departement: '75',
    });
    expect(generalizeAddress('10 rue Leconte, 97400 SAINT-DENIS', '[[ADDRESS_TAXPAYER]]').departement).toBe('974');

    expect(generalizeIban('FR76 3000 6000 0112 3456 7890 189', '[[IBAN_BANK_1]]')).toBe(
      '[[IBAN_BANK_1]] [country: FR]',
    );

    expect(stripAdjacentCivilities('Mme [[TAXPAYER]] et M. [[SPOUSE]], née le [[DOB_TAXPAYER]]')).toBe(
      '[[TAXPAYER]] et [[SPOUSE]], DOB: [[DOB_TAXPAYER]]',
    );

    expect(roundAmountsToNearest100('Wages: $128,437.52 · Salaire: 52 438,20 €')).toBe(
      'Wages: $128,400 · Salaire: 52 400 €',
    );
  });

  it('exports US + FR tax packet to Markdown & JSON with 0 leaks under the verification gate', async () => {
    const packet = await generateSyntheticDemoPacket();
    const ingested = [];
    for (const f of packet) {
      ingested.push(await ingestPdfBytes(f.bytes, { fileName: f.fileName, runOcr: false }));
    }
    const allUnits = ingested.flatMap((d) => d.units);
    const dets = runDetectionEnsemble(allUnits);
    const entities = buildEntitiesFromDetections(dets, allUnits);

    const bundle = buildAnonymizedExport(ingested, dets, entities, {
      taxYear: 2025,
      includePreamble: true,
      generalizeDobs: true,
      generalizeAddresses: true,
      roundAmounts: false,
    });

    expect(bundle.markdown).toContain('# Anonymized Tax Packet — Instructions');
    expect(bundle.markdown).toContain('## Packet Index');
    expect(bundle.markdown).toContain('| [DOC-1] | Document 1 | US Form W-2 |');
    expect(bundle.markdown).toContain('| Box / Code | Field Description | Value |');
    expect(bundle.markdown).toContain('## Document 1 — US Form W-2');
    expect(bundle.markdown).toContain('## Document 2 — US Form 1040');
    expect(bundle.markdown).toContain("## Document 3 — FR Avis d'imposition");
    expect(bundle.markdown).toContain('[[TAXPAYER]]');
    expect(bundle.markdown).toContain('[[SPOUSE]]');
    expect(bundle.markdown).toContain('[[SSN_TAXPAYER]]');
    expect(bundle.markdown).toContain('[age at 31 Dec 2025: 41]');
    expect(bundle.markdown).toContain('[state: MA]');
    expect(bundle.markdown).toContain('[département: 75]');
    expect(bundle.markdown).toContain('[country: FR]');
    expect(bundle.docCitationMap.get('[DOC-1]')).toBe(packet[0].fileName);

    // Safe GFM preview renders HTML tables + badge highlights while escaping raw HTML/external images
    const previewHtml = renderMarkdownPreviewHtml(
      bundle.markdown + '\n\n<script>alert(1)</script>\n\n![ext](https://evil.example/pixel.png)',
    );
    expect(previewHtml).toContain('<table>');
    expect(previewHtml).toContain('<mark class="md-tag">[[TAXPAYER]]</mark>');
    expect(previewHtml).toContain('<span class="md-doc-ref">[DOC-1]</span>');
    expect(previewHtml).not.toContain('<script>');
    expect(previewHtml).toContain('&lt;script&gt;');
    expect(previewHtml).not.toContain('<img');

    // Exact monetary figures remain visible
    expect(bundle.markdown).toContain('$128,400.00');
    expect(bundle.markdown).toContain('52 400,00 EUR');

    // Outbound verification gate MUST pass on both Markdown and JSON
    const mdGate = verifyAnonymizedText(bundle.markdown, dets);
    expect(mdGate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });

    const jsonGate = verifyAnonymizedText(bundle.json, dets);
    expect(jsonGate).toEqual({ passed: true, leakedValues: [], residualDetections: [] });
    const parsedJson = JSON.parse(bundle.json);
    expect(parsedJson.documents).toHaveLength(3);
  });

  it('blocks export in the verification gate when a PII string or unredacted ID leaks', () => {
    const fakeExport = 'Summary for [[TAXPAYER]]: wages $100,000. Unredacted SSN 123-45-6789 and leaked surname Laurent.';
    const gate = verifyAnonymizedText(fakeExport, [], ['Sophia Laurent', 'Laurent']);
    expect(gate.passed).toBe(false);
    expect(gate.leakedValues).toContain('Laurent');
    expect(gate.residualDetections.some((r) => r.type === 'SSN' && r.text === '123-45-6789')).toBe(true);
  });

  it('flags un-redacted PERSON names and unhidden AcroForm name fields in the safety check', () => {
    const mdWithUnhiddenNames = [
      '| Box / Code | Field Description | Value |',
      '| --- | --- | --- |',
      '| AcroForm | Your first name and middle initial | Nikhil S |',
      '| AcroForm | Last name | Kowalski |',
      '| AcroForm | Home address | [[ADDRESS_1]] |',
      '',
      'Dependent: Zara Kowalski',
    ].join('\n');

    const rejectedPersonDet = {
      id: 'det_rej_1',
      unitId: 'u_page_0',
      docId: 'doc_1',
      start: 11,
      end: 24,
      text: 'Zara Kowalski',
      type: 'PERSON' as const,
      score: 0.9,
      detector: 'context:form-box',
      detectors: ['context:form-box'],
      status: 'rejected' as const,
    };

    const gate = verifyAnonymizedText(mdWithUnhiddenNames, [rejectedPersonDet]);
    expect(gate.passed).toBe(false);
    expect(gate.residualDetections.some((r) => r.type === 'PERSON' && r.text === 'Nikhil S')).toBe(true);
    expect(gate.residualDetections.some((r) => r.type === 'PERSON' && r.text === 'Kowalski')).toBe(true);
    expect(gate.residualDetections.some((r) => r.type === 'PERSON' && r.text === 'Zara Kowalski')).toBe(true);
  });

  it('re-identifies LLM responses locally with fuzzy tag matching and flags unknown invented tags', () => {
    const tagMap = new Map<string, string>([
      ['[[TAXPAYER]]', 'Sophia Laurent'],
      ['[[SPOUSE]]', 'Marc Laurent'],
      ['[[SSN_TAXPAYER]]', '987-65-4320'],
      ['[[EMPLOYER_1]]', 'Northstar Robotics Inc'],
      ['[[IBAN_BANK_1]]', 'FR76 3000 6000 0112 3456 7890 189'],
      ['[[DOB_TAXPAYER]]', '06/18/1984'],
    ]);

    const llmReply = [
      '1. Taxpayer: [[TAXPAYER]] (SSN: [[SSN TAXPAYER]], DOB cell: [[DOB_TAXPAYER]])',
      '2. Joint filer: [[spouse]] employed at [Employer 1]',
      '3. Refund IBAN: IBAN_BANK_1',
      '4. Missing child TIN: [[DEPENDENT_SSN_9]] (please verify [state: MA] rules).',
    ].join('\n');

    const res = reidentifyText(llmReply, tagMap);
    expect(res.restoredText).toContain('1. Taxpayer: Sophia Laurent (SSN: 987-65-4320, DOB cell: 06/18/1984)');
    expect(res.restoredText).toContain('2. Joint filer: Marc Laurent employed at Northstar Robotics Inc');
    expect(res.restoredText).toContain('3. Refund IBAN: FR76 3000 6000 0112 3456 7890 189');
    expect(res.restoredText).toContain('[[DEPENDENT_SSN_9]]');
    expect(res.restoredText).toContain('[state: MA]');
    expect(res.unknownTags).toEqual(['[[DEPENDENT_SSN_9]]']);
    expect(res.restoredCount).toBe(6);
  });
});
