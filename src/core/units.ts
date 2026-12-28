import type { Rect, TextUnit, Token, TokenSource } from './types';

export interface RawWord {
  text: string;
  bbox: Rect;
  source: TokenSource;
}

/**
 * Group words into lines (by vertical overlap), sort in reading order and
 * build a TextUnit with a char → token map.
 */
export function buildUnitFromWords(
  id: string,
  docId: string,
  page: number,
  words: RawWord[],
  kind: TextUnit['kind'] = 'page',
): TextUnit {
  const clean = words.filter((w) => w.text.trim().length > 0);
  // Sort by vertical center then x.
  const sorted = [...clean].sort((a, b) => cy(a.bbox) - cy(b.bbox) || a.bbox.x - b.bbox.x);

  const lines: RawWord[][] = [];
  for (const w of sorted) {
    const last = lines[lines.length - 1];
    if (last && sameLine(last, w)) last.push(w);
    else lines.push([w]);
  }
  for (const l of lines) l.sort((a, b) => a.bbox.x - b.bbox.x);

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

/** Bounding rects (one per token, merged per line) covering [start, end) in unit text. */
export function rectsForSpan(unit: TextUnit, start: number, end: number): Rect[] {
  const seen = new Set<number>();
  for (let i = start; i < end && i < unit.charToToken.length; i++) {
    const t = unit.charToToken[i];
    if (t >= 0) seen.add(t);
  }
  const byLine = new Map<number, Rect>();
  for (const ti of seen) {
    const tok = unit.tokens[ti];
    if (!tok?.bbox) continue;
    const r = byLine.get(tok.line);
    byLine.set(tok.line, r ? union(r, tok.bbox) : { ...tok.bbox });
  }
  return [...byLine.values()];
}

function cy(r: Rect) {
  return r.y + r.h / 2;
}

function sameLine(line: RawWord[], w: RawWord): boolean {
  const ref = line[0].bbox;
  const minH = Math.min(ref.h, w.bbox.h);
  const maxH = Math.max(ref.h, w.bbox.h);
  // Prevent tall non-text glyphs (e.g. 2D-DOC barcode font blocks) from merging multiple adjacent text lines
  if (maxH > minH * 2.5) return false;
  const overlap = Math.min(ref.y + ref.h, w.bbox.y + w.bbox.h) - Math.max(ref.y, w.bbox.y);
  return overlap > minH * 0.5 && Math.abs(cy(ref) - cy(w.bbox)) <= maxH * 0.65;
}

export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
