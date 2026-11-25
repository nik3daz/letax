import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildUnitFromString } from '../../src/core/units';
import { runDetectionEnsemble } from '../../src/detect/ensemble';
import { barcodeRegionsToDetections, detectBarcodesInRgba } from '../../src/ocr/barcode';
import {
  computeOtsuThreshold,
  estimateSkewAngleDegrees,
  preprocessScanImageData,
  rotateGrayscaleBilinear,
  toGrayscaleLuminance,
} from '../../src/ocr/preprocess';

describe('M8 & M6 — US+FR Name Gazetteer, Paranoid Mode, Scan Deskew/Binarize, and ZXing Barcode/2D-Doc', () => {
  it('detects unlabeled US and French person names in free-text prose via the M8 gazetteer without false-flagging form headers', () => {
    const prose = [
      'Internal Revenue Service — Form 1040 Schedule E Explanation',
      'During 2025, Guillaume Moreau and Katherine Alvarez co-owned the property in Paris.',
      'Standard Deduction and Taxable Income figures follow below.',
    ].join('\n');
    const unit = buildUnitFromString('u_letter', 'doc_1', prose, { kind: 'page', page: 0 });
    const dets = runDetectionEnsemble([unit]);

    const personTexts = dets.filter((d) => d.type === 'PERSON').map((d) => d.text);
    expect(personTexts).toContain('Guillaume Moreau');
    expect(personTexts).toContain('Katherine Alvarez');
    expect(personTexts).not.toContain('Standard Deduction');
    expect(personTexts).not.toContain('Internal Revenue');
  });

  it('activates Paranoid Mode to catch uncommon proper-noun phrases and reference codes while keeping amounts and years visible', () => {
    const text =
      'Per engagement ref ZXQ-88412-K, Xylander Quasarvlak received $48,200.00 in Tax Year 2025.';
    const unit = buildUnitFromString('u_p', 'doc_1', text, { kind: 'page', page: 0 });

    const normalDets = runDetectionEnsemble([unit], { paranoidMode: false });
    expect(normalDets.some((d) => d.text.includes('Xylander Quasarvlak'))).toBe(false);

    const paranoidDets = runDetectionEnsemble([unit], { paranoidMode: true });
    expect(paranoidDets.some((d) => d.text === 'Xylander Quasarvlak')).toBe(true);
    expect(paranoidDets.some((d) => d.text === 'ZXQ-88412-K')).toBe(true);
    // Amounts and tax years MUST remain untouched even in Paranoid Mode!
    expect(paranoidDets.some((d) => d.text.includes('48,200') || d.text === '2025')).toBe(false);
  });

  it('computes Otsu threshold and estimates + corrects scan skew angles on synthetic tilted text lines', () => {
    const width = 200;
    const height = 140;
    const baseGray = new Uint8Array(width * height).fill(240);

    // Draw 5 crisp dark horizontal text-like bars
    for (const rowY of [30, 50, 70, 90, 110]) {
      for (let y = rowY; y < rowY + 3; y++) {
        for (let x = 25; x < 175; x++) {
          baseGray[y * width + x] = 20;
        }
      }
    }

    // Skew by +4.0 degrees
    const skewedGray = rotateGrayscaleBilinear(baseGray, width, height, 4.0);
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < skewedGray.length; i++) {
      rgba[i * 4] = skewedGray[i];
      rgba[i * 4 + 1] = skewedGray[i];
      rgba[i * 4 + 2] = skewedGray[i];
      rgba[i * 4 + 3] = 255;
    }

    const thresh = computeOtsuThreshold(toGrayscaleLuminance(rgba, width, height));
    expect(thresh).toBeGreaterThan(60);
    expect(thresh).toBeLessThan(200);

    const est = estimateSkewAngleDegrees(skewedGray, width, height, thresh);
    expect(Math.abs(Math.abs(est) - 4.0)).toBeLessThanOrEqual(0.8);

    const cleaned = preprocessScanImageData({ data: rgba, width, height });
    expect(Math.abs(cleaned.skewAngleDegrees)).toBeGreaterThan(3.0);
    // Output should be strictly binarized (0 or 255)
    expect([0, 255]).toContain(cleaned.data[0]);
  });

  it('loads zxing-wasm locally from node_modules/vendor without network calls and converts barcode regions to DOC_REF boxes', async () => {
    const wasmPath = path.resolve(
      process.cwd(),
      'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm',
    );
    const wasmBuf = fs.readFileSync(wasmPath);
    const wasmAb = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength);

    // Blank image returns [] cleanly offline using local WASM binary
    const blank = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    const emptyRes = await detectBarcodesInRgba({ data: blank, width: 64, height: 64 }, 150, wasmAb);
    expect(emptyRes).toEqual([]);

    // Verify 2D-Doc region -> accepted ManualBoxDetection conversion
    const dets = barcodeRegionsToDetections(
      [
        {
          format: 'DataMatrix',
          isFrench2dDoc: true,
          bboxPt: { x: 420, y: 40, w: 90, h: 90 },
          payloadLength: 148,
        },
      ],
      'doc_fr',
      'doc_fr_p0',
    );
    expect(dets).toHaveLength(1);
    expect(dets[0].detector).toBe('barcode:2d-doc');
    expect(dets[0].text).toBe('[FR_2D_DOC_BARCODE]');
    expect(dets[0].manualRect).toEqual({ x: 420, y: 40, w: 90, h: 90 });
  });
});
