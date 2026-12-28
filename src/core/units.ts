import { segmentPageIntoReadingBlocks } from './layout';
import type { Rect, TextUnit, Token, TokenSource } from './types';

export interface RawWord {
  text: string;
  bbox: Rect;
  source: TokenSource;
}

/**
 * Group words into reading-order blocks & lines (using 2D XY-cut column segmentation
 * so independent multi-column address/header blocks never interleave, while key-value
 * and financial numeric tables stay aligned row-by-row) and build a TextUnit with a
 * char -> token map.
 */
export function buildUnitFromWords(
  id: string,
  docId: string,
  page: number,
  words: RawWord[],
  kind: TextUnit['kind'] = 'page',
): TextUnit {
  const blocks = segmentPageIntoReadingBlocks(words);
  const lines = blocks.flatMap((block) => block.map((ln) => ln.words));

  const tokens: Token[] = [];
  const parts: string[] = [];
  const map: number[] = [];
  lines.forEach((line, li) => {
    line.forEach((w, wi) => {
      if (wi > 0) {
        // Insert a wider gap marker for big horizontal gaps (column breaks).
        const prev = line[wi - 1];
        const gap = w.bbox.x - (prev.bbox.x + prev.bbox.w);
        const sep = gap > Math.max(prev.bbox.h, w.bbox.h) * 2 ? '   ' : ' ';
        parts.push(sep);
        for (let i = 0; i < sep.length; i++) map.push(-1);
      }
      const idx = tokens.length;
      tokens.push({ idx, text: w.text, bbox: w.bbox, source: w.source, line: li });
      parts.push(w.text);
      for (let i = 0; i < w.text.length; i++) map.push(idx);
    });
    if (li < lines.length - 1) {
      parts.push('\n');
      map.push(-1);
    }
  });

  return { id, docId, kind, page, text: parts.join(''), tokens, charToToken: Int32Array.from(map) };
}

/** Build a single-token unit for a plain string (spreadsheet cell, form field). */
export function buildUnitFromString(
  id: string,
  docId: string,
  text: string,
  extra: Partial<TextUnit> = {},
  source: TokenSource = 'native',
): TextUnit {
  const tokens: Token[] = [{ idx: 0, text, source, line: 0, bbox: extra.tokens?.[0]?.bbox }];
  return {
    id,
    docId,
    kind: extra.kind ?? 'cell',
    page: extra.page,
    cellRef: extra.cellRef,
    context: extra.context,
    text,
    tokens,
    charToToken: new Int32Array(text.length).fill(0),
  };
}

/**
 * Bounding rects (one per token, sliced proportionally when matching a sub-token span,
 * then merged per visual line) covering [start, end) in unit text.
 */
export function rectsForSpan(unit: TextUnit, start: number, end: number): Rect[] {
  const clampedStart = Math.max(0, start);
  const clampedEnd = Math.min(unit.charToToken.length, end);
  if (clampedEnd <= clampedStart) return [];

  // Track exact covered character range [firstChar, lastCharExclusive) per token index
  const tokenRanges = new Map<number, { hitStart: number; hitEnd: number }>();
  for (let i = clampedStart; i < clampedEnd; i++) {
    const t = unit.charToToken[i];
    if (t < 0) continue;
    const prev = tokenRanges.get(t);
    if (!prev) tokenRanges.set(t, { hitStart: i, hitEnd: i + 1 });
    else prev.hitEnd = i + 1;
  }

  const byLine = new Map<number, Rect>();
  for (const [ti, range] of tokenRanges.entries()) {
    const tok = unit.tokens[ti];
    if (!tok?.bbox) continue;

    // Find the token's full character bounds in unit.charToToken to slice partial-token matches accurately
    let tokStart = range.hitStart;
    while (tokStart > 0 && unit.charToToken[tokStart - 1] === ti) tokStart--;
    let tokEnd = range.hitEnd;
    while (tokEnd < unit.charToToken.length && unit.charToToken[tokEnd] === ti) tokEnd++;

    const tokLen = Math.max(1, tokEnd - tokStart);
    let rect: Rect = { ...tok.bbox };
    if (range.hitStart > tokStart || range.hitEnd < tokEnd) {
      const f0 = (range.hitStart - tokStart) / tokLen;
      const f1 = (range.hitEnd - tokStart) / tokLen;
      rect = {
        x: tok.bbox.x + tok.bbox.w * f0,
        y: tok.bbox.y,
        w: Math.max(2, tok.bbox.w * (f1 - f0)),
        h: tok.bbox.h,
      };
    }

    const existing = byLine.get(tok.line);
    byLine.set(tok.line, existing ? union(existing, rect) : rect);
  }
  return [...byLine.values()];
}

export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
