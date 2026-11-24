import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildUnitFromString, buildUnitFromWords, rectsForSpan } from '../../src/core/units';
import { escapeRegExp, sha256Hex, uid } from '../../src/core/util';
import { getPipelineWorker } from '../../src/workers/client';
import { stripCdnUrls } from '../../scripts/copy-vendor-assets.mjs';
import { scanDistForExternalUrls, validateIndexCsp } from '../../scripts/check-no-external-urls.mjs';

describe('M0 — Core units, utilities, worker RPC, and local-only URL gate', () => {
  it('builds reading-order text units with accurate charToToken mapping and span rects', () => {
    const unit = buildUnitFromWords('u1', 'doc1', 0, [
      { text: '123-45-6789', bbox: { x: 120, y: 50, w: 70, h: 12 }, source: 'native' },
      { text: 'SSN:', bbox: { x: 40, y: 50, w: 30, h: 12 }, source: 'native' },
      { text: 'Wages:', bbox: { x: 40, y: 80, w: 40, h: 12 }, source: 'native' },
      { text: '85,000.00', bbox: { x: 200, y: 80, w: 60, h: 12 }, source: 'native' },
    ]);

    expect(unit.text).toBe('SSN:   123-45-6789\nWages:   85,000.00');
    const ssnStart = unit.text.indexOf('123-45-6789');
    const ssnEnd = ssnStart + '123-45-6789'.length;
    const rects = rectsForSpan(unit, ssnStart, ssnEnd);
    expect(rects).toHaveLength(1);
    expect(rects[0]).toEqual({ x: 120, y: 50, w: 70, h: 12 });
  });

  it('builds string units for cells and form fields', () => {
    const u = buildUnitFromString('cell1', 'xlsx1', 'Jean Dupont', {
      kind: 'cell',
      cellRef: 'Cover!B2',
      context: 'Client Name',
    });
    expect(u.cellRef).toBe('Cover!B2');
    expect(u.charToToken.length).toBe('Jean Dupont'.length);
  });

  it('computes deterministic SHA-256 hex digests and escapes regex metacharacters', async () => {
    const id = uid('doc_');
    expect(id.startsWith('doc_')).toBe(true);
    expect(id.length).toBe(20);

    const digest = await sha256Hex('letax');
    expect(digest).toHaveLength(64);
    expect(await sha256Hex('letax')).toBe(digest);

    const escaped = escapeRegExp('[[TAXPAYER_1]] ($100.00)');
    expect(new RegExp(escaped).test('[[TAXPAYER_1]] ($100.00)')).toBe(true);
  });

  it('connects to pipeline worker API (with Node fallback in tests)', async () => {
    const worker = getPipelineWorker();
    const pong = await worker.ping();
    expect(pong.ok).toBe(true);
    const hash = await worker.hashBuffer(new TextEncoder().encode('letax'));
    expect(hash).toBe(await sha256Hex('letax'));
  });

  it('strips CDN fallback URLs from vendor scripts', () => {
    const sample = `const u = "https://cdn.jsdelivr.net/npm/tesseract.js@v5/dist/worker.min.js"; const t = 'https://tessdata.projectnaptha.com/4.0.0';`;
    const stripped = stripCdnUrls(sample);
    expect(stripped).not.toContain('jsdelivr.net');
    expect(stripped).not.toContain('projectnaptha.com');
  });

  it('validates strict CSP meta tags and rejects external URLs in dist/', () => {
    const goodHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'"></head><body><script src="./assets/index.js"></script></body></html>`;
    expect(validateIndexCsp(goodHtml)).toEqual([]);

    const laxHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self' https://cdn.jsdelivr.net"></head></html>`;
    expect(validateIndexCsp(laxHtml).length).toBeGreaterThan(0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'letax-urlcheck-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), goodHtml);
      fs.writeFileSync(
        path.join(tmpDir, 'app.js'),
        `const svgNs = "http://www.w3.org/2000/svg"; console.log(svgNs);`,
      );
      expect(scanDistForExternalUrls(tmpDir)).toEqual([]);

      // Inject a forbidden CDN URL and ensure the gate catches it
      fs.writeFileSync(
        path.join(tmpDir, 'bad.js'),
        `fetch("https://cdn.jsdelivr.net/npm/evil.js");`,
      );
      const violations = scanDistForExternalUrls(tmpDir);
      expect(violations.some((v) => v.includes('cdn.jsdelivr.net'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
