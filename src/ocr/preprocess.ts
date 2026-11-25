/**
 * Scan preprocessing pipeline for noisy / skewed / low-contrast scanned tax documents (M6):
 * 1. Grayscale luminance conversion
 * 2. Fast projection-profile skew angle estimation (`[-7°, +7°]`) & bilinear deskew rotation
 * 3. Otsu histogram threshold computation & crisp black/white binarization
 *
 * Operates on plain `{ data: Uint8ClampedArray, width, height }` RGBA buffers so it runs identically
 * in Web Workers (`OffscreenCanvas`), main thread, and Node unit tests.
 */

export interface RawRgbaBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface PreprocessScanOptions {
  deskew?: boolean;
  binarize?: boolean;
  maxAbsSkewDegrees?: number;
}

export interface PreprocessScanResult extends RawRgbaBuffer {
  skewAngleDegrees: number;
  otsuThreshold: number;
}

export function toGrayscaleLuminance(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const len = width * height;
  const gray = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const idx = i * 4;
    const alpha = rgba[idx + 3];
    if (alpha < 16) {
      gray[i] = 255;
    } else {
      // ITU-R BT.601 luma
      gray[i] = Math.round(0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2]);
    }
  }
  return gray;
}

export function computeOtsuThreshold(gray: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) {
    hist[gray[i]]++;
  }
  const total = gray.length;
  if (total === 0) return 128;

  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];

  let sumBg = 0;
  let weightBg = 0;
  let maxBetweenVar = -1;
  let bestThreshold = 128;

  for (let t = 0; t < 256; t++) {
    weightBg += hist[t];
    if (weightBg === 0) continue;
    const weightFg = total - weightBg;
    if (weightFg === 0) break;

    sumBg += t * hist[t];
    const meanBg = sumBg / weightBg;
    const meanFg = (sumAll - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const betweenVar = weightBg * weightFg * diff * diff;
    if (betweenVar > maxBetweenVar) {
      maxBetweenVar = betweenVar;
      bestThreshold = t;
    }
  }

  return bestThreshold;
}

/**
 * Estimate document skew angle in degrees (`[-maxDeg, +maxDeg]`) by maximizing the variance
 * of horizontal dark-pixel row projections.
 */
export function estimateSkewAngleDegrees(
  gray: Uint8Array,
  width: number,
  height: number,
  threshold = 160,
  maxDeg = 7,
): number {
  if (width < 16 || height < 16) return 0;

  // Subsample stride for fast execution on large 300-DPI scans
  const stepX = Math.max(1, Math.floor(width / 400));
  const stepY = Math.max(1, Math.floor(height / 400));
  const cx = width / 2;
  const cy = height / 2;

  const scoreAngle = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const sin = Math.sin(rad);
    const cos = Math.cos(rad);
    const rowCounts = new Float64Array(height);

    for (let y = 0; y < height; y += stepY) {
      const dy = y - cy;
      const rowOffset = y * width;
      for (let x = 0; x < width; x += stepX) {
        if (gray[rowOffset + x] <= threshold) {
          const projY = Math.round(cy + (x - cx) * sin + dy * cos);
          if (projY >= 0 && projY < height) {
            rowCounts[projY] += 1;
          }
        }
      }
    }

    let sum = 0;
    let sumSq = 0;
    for (let r = 0; r < height; r++) {
      const v = rowCounts[r];
      sum += v;
      sumSq += v * v;
    }
    const mean = sum / height;
    return sumSq / height - mean * mean;
  };

  // Coarse search (1.0° steps), then fine search (0.2° steps) around peak
  let bestDeg = 0;
  let bestScore = scoreAngle(0);

  for (let deg = -maxDeg; deg <= maxDeg; deg += 1.0) {
    const s = scoreAngle(deg);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = deg;
    }
  }

  const fineStart = Math.max(-maxDeg, bestDeg - 1.0);
  const fineEnd = Math.min(maxDeg, bestDeg + 1.0);
  for (let deg = fineStart; deg <= fineEnd; deg = +(deg + 0.2).toFixed(2)) {
    const s = scoreAngle(deg);
    if (s > bestScore) {
      bestScore = s;
      bestDeg = deg;
    }
  }

  return bestDeg;
}

export function rotateGrayscaleBilinear(
  gray: Uint8Array,
  width: number,
  height: number,
  angleDegrees: number,
): Uint8Array {
  if (Math.abs(angleDegrees) < 0.05) return gray;
  const out = new Uint8Array(width * height);
  out.fill(255);

  const rad = (-angleDegrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = width / 2;
  const cy = height / 2;

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const outRow = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const srcX = cx + dx * cos - dy * sin;
      const srcY = cy + dx * sin + dy * cos;
      const x0 = Math.floor(srcX);
      const y0 = Math.floor(srcY);
      if (x0 < 0 || y0 < 0 || x0 >= width - 1 || y0 >= height - 1) continue;

      const fx = srcX - x0;
      const fy = srcY - y0;
      const i00 = gray[y0 * width + x0];
      const i10 = gray[y0 * width + x0 + 1];
      const i01 = gray[(y0 + 1) * width + x0];
      const i11 = gray[(y0 + 1) * width + x0 + 1];
      const top = i00 + fx * (i10 - i00);
      const bot = i01 + fx * (i11 - i01);
      out[outRow + x] = Math.round(top + fy * (bot - top));
    }
  }

  return out;
}

export function grayscaleToRgba(
  gray: Uint8Array,
  width: number,
  height: number,
  binarizeThreshold?: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < gray.length; i++) {
    const v =
      binarizeThreshold !== undefined ? (gray[i] <= binarizeThreshold ? 0 : 255) : gray[i];
    const idx = i * 4;
    out[idx] = v;
    out[idx + 1] = v;
    out[idx + 2] = v;
    out[idx + 3] = 255;
  }
  return out;
}

export function preprocessScanImageData(
  input: RawRgbaBuffer,
  options: PreprocessScanOptions = {},
): PreprocessScanResult {
  const doDeskew = options.deskew ?? true;
  const doBinarize = options.binarize ?? true;
  const maxDeg = options.maxAbsSkewDegrees ?? 7;

  let gray = toGrayscaleLuminance(input.data, input.width, input.height);
  const otsuThreshold = computeOtsuThreshold(gray);

  let skewAngleDegrees = 0;
  if (doDeskew) {
    const est = estimateSkewAngleDegrees(gray, input.width, input.height, otsuThreshold, maxDeg);
    if (Math.abs(est) >= 0.35) {
      skewAngleDegrees = est;
      gray = rotateGrayscaleBilinear(gray, input.width, input.height, -est);
    }
  }

  const outRgba = grayscaleToRgba(
    gray,
    input.width,
    input.height,
    doBinarize ? otsuThreshold : undefined,
  );

  return {
    width: input.width,
    height: input.height,
    data: outRgba,
    skewAngleDegrees,
    otsuThreshold,
  };
}
