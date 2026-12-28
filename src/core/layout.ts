import type { Rect } from './types';
import type { RawWord } from './units';

/**
 * 2D PDF Document Layout Segmentation (XY-Cut Column/Block Ordering)
 *
 * Prevents adjacent columns in multi-column tax forms (1099-B recipient vs. payer,
 * Swiss/FR payslip employee vs. employer blocks, DGFiP Avis d'impôt 2D-DOC + references
 * vs. address window) from interleaving onto the same reading line, while explicitly
 * preserving aligned key-value tables (`Name   John Doe`, `Account   U98765432`) and
 * financial numeric tables (`1d. PROCEEDS   $43,491.84`) row-by-row.
 */

export interface LayoutLine {
  words: RawWord[];
  bbox: Rect;
}

function cy(r: Rect): number {
  return r.y + r.h / 2;
}

function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

export function sameVisualLine(line: RawWord[], w: RawWord): boolean {
  const ref = line[0].bbox;
  const minH = Math.min(ref.h, w.bbox.h);
  const maxH = Math.max(ref.h, w.bbox.h);
  // Prevent tall non-text glyphs (e.g. 2D-DOC barcode font blocks) from merging multiple adjacent text lines
  if (maxH > minH * 2.5) return false;
  const overlap = Math.min(ref.y + ref.h, w.bbox.y + w.bbox.h) - Math.max(ref.y, w.bbox.y);
  return overlap > minH * 0.5 && Math.abs(cy(ref) - cy(w.bbox)) <= maxH * 0.65;
}

export function groupWordsIntoVisualLines(words: RawWord[]): LayoutLine[] {
  const clean = words.filter((w) => w.text.trim().length > 0);
  if (clean.length === 0) return [];

  const sorted = [...clean].sort((a, b) => cy(a.bbox) - cy(b.bbox) || a.bbox.x - b.bbox.x);
  const rawLines: RawWord[][] = [];
  for (const w of sorted) {
    const last = rawLines[rawLines.length - 1];
    if (last && sameVisualLine(last, w)) last.push(w);
    else rawLines.push([w]);
  }

  return rawLines.map((ws) => {
    ws.sort((a, b) => a.bbox.x - b.bbox.x);
    let box = { ...ws[0].bbox };
    for (let i = 1; i < ws.length; i++) {
      box = unionRect(box, ws[i].bbox);
    }
    return { words: ws, bbox: box };
  });
}

function lineText(words: RawWord[]): string {
  return words.map((w) => w.text).join(' ').trim();
}

function isMostlyNumericOrAmount(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  // Currency, decimals, signed integers, percentages, dashes ("--"), dates, or short calendar codes ("V 01 JT")
  if (/^(?:--|-|[$€£]?\s*-?\d[\d,.\s'/-]*[%$€£CHFUSDEUR-]*)$/i.test(s)) return true;
  const digits = (s.match(/\d/g) ?? []).length;
  const letters = (s.match(/[A-Za-zÀ-ÿ]/g) ?? []).length;
  return digits >= 2 && digits >= letters;
}

const KNOWN_KV_LABEL_RE =
  /^(?:name|account(?:\s+(?:type|number|no\.?|id|#))?|base\s+currency|ssn|tin|ein|itin|wages|tips|box\s*\d+|line\s*\d+|symbol|date|quantity|proceeds|total|subtotal|net\s+pay|gross\s+pay|tax\s+year|filing\s+status|plan\s+number|tax\s+id\s+number|customer\s+type|master\s+name|title|capabilities|date\s+d['’][eé]tablissement|num[eé]ro\s+fiscal|n[°o]\s*fiscal|r[eé]f[eé]rence)$/i;

/**
 * Decides whether a vertical split into `leftWords` and `rightWords` represents two independent
 * visual columns (e.g. recipient address block vs. payer/employer block) rather than a 2-column
 * key-value form or financial numeric table.
 */
function shouldKeepVerticalSplit(leftWords: RawWord[], rightWords: RawWord[]): boolean {
  const leftLines = groupWordsIntoVisualLines(leftWords);
  const rightLines = groupWordsIntoVisualLines(rightWords);
  if (leftLines.length < 2 || rightLines.length < 2) return false;

  const leftTexts = leftLines.map((l) => lineText(l.words));
  const rightTexts = rightLines.map((l) => lineText(l.words));

  // Guard 1: Financial / numeric data tables — if >= 50% of right-side lines are pure amounts/numbers/codes, keep row-by-row!
  const rightNumericCount = rightTexts.filter((t) => isMostlyNumericOrAmount(t)).length;
  if (rightNumericCount / rightTexts.length >= 0.5) return false;

  // Guard 2: Key-value table rows ("SSN:   123-45-6789", "Name   Daniel Mercer", "Account   U98765432")
  const leftEndsWithColon = leftTexts.filter((t) => /[:：]$/.test(t)).length;
  if (leftEndsWithColon / leftTexts.length >= 0.5) return false;

  const leftIsShortKvLabel = leftTexts.filter(
    (t) => KNOWN_KV_LABEL_RE.test(t.replace(/:$/, '').trim()) || (t.length <= 18 && !/\d/.test(t) && t.split(/\s+/).length <= 2),
  ).length;
  const rightHasSelfContainedLabels = rightTexts.some((t) => /:\s*\S/.test(t));
  const leftHasSelfContainedContent = leftTexts.some(
    (t) =>
      /:\s*\S/.test(t) ||
      /\b(?:rue|avenue|boulevard|bd\.?|strasse|straße|platz|street|road|ave|paris|zurich|zürich|clichy|london|new\s+york)\b/i.test(t) ||
      /\b\d{4,5}\b/.test(t),
  );

  // If left is just short 1–2 word field keys without addresses/colons-with-values, and right has no self-contained labels, keep row-by-row!
  if (leftIsShortKvLabel / leftTexts.length >= 0.65 && !leftHasSelfContainedContent && !rightHasSelfContainedLabels) {
    return false;
  }

  return true;
}

/**
 * Find the widest clean vertical whitespace gutter across all words in a band,
 * returning the x-midpoint if a valid column split exists.
 */
function findBestVerticalGutter(words: RawWord[], medianH: number): { left: RawWord[]; right: RawWord[] } | null {
  if (words.length < 4) return null;

  // Project word horizontal intervals [x0, x1] and merge overlapping intervals
  const intervals = words
    .map((w) => ({ x0: w.bbox.x, x1: w.bbox.x + w.bbox.w }))
    .sort((a, b) => a.x0 - b.x0);

  const merged: Array<{ x0: number; x1: number }> = [];
  for (const iv of intervals) {
    const prev = merged[merged.length - 1];
    if (prev && iv.x0 <= prev.x1 + 2) {
      prev.x1 = Math.max(prev.x1, iv.x1);
    } else {
      merged.push({ ...iv });
    }
  }

  if (merged.length < 2) return null;

  const minGutter = Math.max(24, medianH * 2.8);
  let bestSplitX: number | null = null;
  let bestGap = 0;

  for (let i = 0; i < merged.length - 1; i++) {
    const gap = merged[i + 1].x0 - merged[i].x1;
    if (gap >= minGutter && gap > bestGap) {
      const splitX = (merged[i].x1 + merged[i + 1].x0) / 2;
      const left = words.filter((w) => w.bbox.x + w.bbox.w / 2 < splitX);
      const right = words.filter((w) => w.bbox.x + w.bbox.w / 2 >= splitX);
      if (shouldKeepVerticalSplit(left, right)) {
        bestGap = gap;
        bestSplitX = splitX;
      }
    }
  }

  if (bestSplitX === null) return null;
  return {
    left: words.filter((w) => w.bbox.x + w.bbox.w / 2 < bestSplitX!),
    right: words.filter((w) => w.bbox.x + w.bbox.w / 2 >= bestSplitX!),
  };
}

function medianHeight(words: RawWord[]): number {
  if (words.length === 0) return 10;
  const hs = words.map((w) => w.bbox.h).sort((a, b) => a - b);
  return Math.max(6, hs[Math.floor(hs.length / 2)]);
}

/**
 * Partition a vertical stack of lines into contiguous horizontal bands, breaking whenever:
 * - A vertical gap > `1.5 * medianH` separates sections, OR
 * - A full-width spanning line crosses > 72% of the band width (e.g. a section title or legal disclaimer),
 *   so headers/footers don't block 2-column splitting of the address block between them!
 */
function splitIntoHorizontalBands(lines: LayoutLine[], medianH: number): LayoutLine[][] {
  if (lines.length <= 2) return [lines];

  let pageMinX = Infinity;
  let pageMaxX = -Infinity;
  for (const l of lines) {
    pageMinX = Math.min(pageMinX, l.bbox.x);
    pageMaxX = Math.max(pageMaxX, l.bbox.x + l.bbox.w);
  }
  const pageSpan = Math.max(1, pageMaxX - pageMinX);

  const isWideSingleColumnLine = (l: LayoutLine): boolean => {
    if (l.words.length < 5) return false;
    // Check if words span across > 62% of page width WITHOUT a big internal column gutter
    const span = l.bbox.w / pageSpan;
    if (span < 0.62) return false;
    let maxInternalGap = 0;
    for (let i = 1; i < l.words.length; i++) {
      const gap = l.words[i].bbox.x - (l.words[i - 1].bbox.x + l.words[i - 1].bbox.w);
      if (gap > maxInternalGap) maxInternalGap = gap;
    }
    return maxInternalGap < Math.max(24, medianH * 2.8);
  };

  const bands: LayoutLine[][] = [];
  let current: LayoutLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (isWideSingleColumnLine(ln)) {
      if (current.length > 0) {
        bands.push(current);
        current = [];
      }
      bands.push([ln]);
      continue;
    }

    if (current.length > 0) {
      const prev = current[current.length - 1];
      const vGap = ln.bbox.y - (prev.bbox.y + prev.bbox.h);
      if (vGap > Math.max(14, medianH * 1.55)) {
        bands.push(current);
        current = [];
      }
    }
    current.push(ln);
  }

  if (current.length > 0) bands.push(current);
  return bands;
}

function segmentWordsRecursive(words: RawWord[], depth: number, medianH: number): LayoutLine[][] {
  const lines = groupWordsIntoVisualLines(words);
  if (lines.length === 0) return [];
  if (depth >= 3 || lines.length < 2) return [lines];

  const bands = splitIntoHorizontalBands(lines, medianH);
  const blocks: LayoutLine[][] = [];

  for (const band of bands) {
    if (band.length < 2) {
      blocks.push(band);
      continue;
    }
    const bandWords = band.flatMap((l) => l.words);
    const split = findBestVerticalGutter(bandWords, medianH);
    if (split) {
      blocks.push(...segmentWordsRecursive(split.left, depth + 1, medianH));
      blocks.push(...segmentWordsRecursive(split.right, depth + 1, medianH));
    } else {
      blocks.push(band);
    }
  }

  return blocks;
}

/**
 * Order a page's `RawWord[]` into clean reading-order blocks (each block = `LayoutLine[]`),
 * splitting independent multi-column prose/address blocks while preserving key-value & numeric tables.
 */
export function segmentPageIntoReadingBlocks(words: RawWord[]): LayoutLine[][] {
  const clean = words.filter((w) => w.text.trim().length > 0);
  if (clean.length === 0) return [];
  const medH = medianHeight(clean);
  return segmentWordsRecursive(clean, 0, medH);
}
