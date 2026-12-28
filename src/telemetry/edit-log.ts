import Dexie, { type Table } from 'dexie';
import type { Detection, PiiType, Rect, TextUnit } from '../core/types';
import { ibanValid, nirValid, ssnValid } from '../detect/rules/checksums';
import type { PageSize } from '../ingest/types';

export type EditLogAction =
  | 'unredact_one'
  | 'unredact_all_value'
  | 'unredact_all_type'
  | 'rehide_one'
  | 'manual_box_draw'
  | 'manual_box_move'
  | 'manual_box_resize'
  | 'delete_manual_box'
  | 'relabel_box'
  | 'search_redact_all'
  | 'client_seed_applied'
  | 'export_pdf'
  | 'export_text';

export interface NormalizedBoxPct {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

export interface EditLogEvent {
  id?: number;
  timestamp: string;
  sessionId: string;
  action: EditLogAction;
  docAnonId?: string;
  docFormType?: string;
  pageIndex?: number;
  pageCount?: number;
  aiModelTier?: string;
  piiType?: PiiType;
  detectors?: string[];
  score?: number;
  /** Structural shape only (never raw PII for missed/sensitive items), e.g. "Aaaaaaaa Aaaaaaa" or "A99999999". */
  shape?: string;
  charLen?: number;
  wordCount?: number;
  /** Raw text ONLY for un-redacted false positives (auto-masked if it passes SSN/IBAN/NIR checksum safety belt). */
  rawFalsePositive?: string;
  /** Surrounding ±55 chars with all other PII replaced by [[TAGS]] and target span replaced by <MISSED ...> / <UNREDACTED>. */
  sanitizedContext?: string;
  /** Multiple sanitized context samples for bulk actions like Hide All (`search_redact_all`). */
  sanitizedContexts?: string[];
  boxPct?: NormalizedBoxPct;
  prevBoxPct?: NormalizedBoxPct;
  prevLabel?: string;
  newLabel?: string;
  hitCount?: number;
  notes?: string;
}

export interface ExportedEditLogPayload {
  schemaVersion: 1;
  exportedAt: string;
  privacyNote: string;
  summary: {
    totalEvents: number;
    falsePositiveCount: number;
    missedPiiCount: number;
    boxAdjustmentCount: number;
    relabelCount: number;
    falsePositivesByDetector: Record<string, number>;
    topFalsePositives: Array<{ text: string; piiType: string; detectors: string; count: number }>;
    missedPiiByFormType: Record<string, number>;
    missedPiiByPiiType: Record<string, number>;
  };
  events: EditLogEvent[];
}

const MAX_STORED_EVENTS = 2000;

/**
 * Convert sensitive text into a structural character shape while stripping every real character:
 * - Uppercase letters -> `A`
 * - Lowercase letters -> `a`
 * - Digits -> `9`
 * - Preserves structural delimiters (spaces, hyphens, slashes, colons, punctuation, currency symbols)
 */
export function toCharShape(raw: string, maxLen = 96): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let out = '';
  for (const ch of trimmed) {
    if (out.length >= maxLen) {
      out += '…';
      break;
    }
    if (/[A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸÄÖÜ]/.test(ch)) out += 'A';
    else if (/[a-zàâçéèêëîïôùûüÿäöüß]/.test(ch)) out += 'a';
    else if (/[0-9]/.test(ch)) out += '9';
    else if (ch === '\n' || ch === '\r') out += ' ↵ ';
    else out += ch;
  }
  return out;
}

/**
 * Safety belt: even when a user clicks "Un-redact", never store raw text if it looks like a valid
 * hard checksum ID (SSN, IBAN, NIR, or email) — fall back to shape-only so accidental clicks can't leak.
 */
export function isSafeToLogAsFalsePositive(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 80) return false;
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s)) return false;
  const digitsOnly = s.replace(/[\s.-]/g, '');
  if (/^\d{9}$/.test(digitsOnly) && ssnValid(digitsOnly)) return false;
  if (/^[123478]\d{12,14}$/.test(digitsOnly) && nirValid(digitsOnly)) return false;
  const alnum = s.replace(/[\s-]/g, '').toUpperCase();
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(alnum) && ibanValid(alnum)) return false;
  return true;
}

export function normalizeBoxToPagePct(rect: Rect | undefined, pageSize: PageSize | undefined): NormalizedBoxPct | undefined {
  if (!rect || !pageSize || pageSize.width <= 0 || pageSize.height <= 0) return undefined;
  const pct = (v: number, denom: number) => Math.round((v / denom) * 1000) / 10;
  return {
    xPct: pct(rect.x, pageSize.width),
    yPct: pct(rect.y, pageSize.height),
    wPct: pct(rect.w, pageSize.width),
    hPct: pct(rect.h, pageSize.height),
  };
}

/**
 * Build a sanitized ±55-char context snippet around `[spanStart, spanEnd)` inside `unit.text`,
 * replacing all OTHER active PII spans in the window with their `[[TAG]]` placeholders and replacing
 * the target span itself with `marker` (e.g. `<MISSED shape="A99999999" len=9>`).
 */
export function buildSanitizedContextSnippet(
  unit: TextUnit | undefined,
  spanStart: number,
  spanEnd: number,
  unitDetections: Detection[],
  tagForDetection: (det: Detection) => string,
  marker: string,
  windowRadius = 55,
): string | undefined {
  if (!unit || !unit.text) return undefined;
  const text = unit.text;
  const safeStart = Math.max(0, Math.min(text.length, spanStart));
  const safeEnd = Math.max(safeStart, Math.min(text.length, spanEnd));
  const winStart = Math.max(0, safeStart - windowRadius);
  const winEnd = Math.min(text.length, safeEnd + windowRadius);

  // Collect non-overlapping replacements within [winStart, winEnd)
  type Rep = { start: number; end: number; text: string };
  const reps: Rep[] = [{ start: safeStart, end: safeEnd, text: marker }];

  const others = unitDetections
    .filter(
      (d) =>
        d.status !== 'rejected' &&
        d.end > d.start &&
        d.end > winStart &&
        d.start < winEnd &&
        (d.end <= safeStart || d.start >= safeEnd),
    )
    .sort((a, b) => a.start - b.start || b.end - a.end);

  for (const d of others) {
    const s = Math.max(winStart, d.start);
    const e = Math.min(winEnd, d.end);
    const overlapsExisting = reps.some((r) => Math.max(r.start, s) < Math.min(r.end, e));
    if (!overlapsExisting) {
      reps.push({ start: s, end: e, text: tagForDetection(d) });
    }
  }

  reps.sort((a, b) => a.start - b.start);

  let out = '';
  let pos = winStart;
  for (const r of reps) {
    if (r.start > pos) {
      out += text.slice(pos, r.start);
    }
    out += r.text;
    pos = Math.max(pos, r.end);
  }
  if (pos < winEnd) {
    out += text.slice(pos, winEnd);
  }

  return out.replace(/\r?\n/g, ' ↵ ').replace(/\s{2,}/g, '   ').trim();
}

export function buildExportedEditLogPayload(events: EditLogEvent[]): ExportedEditLogPayload {
  const falsePositivesByDetector: Record<string, number> = {};
  const fpKeyCounts = new Map<string, { text: string; piiType: string; detectors: string; count: number }>();
  const missedPiiByFormType: Record<string, number> = {};
  const missedPiiByPiiType: Record<string, number> = {};

  let falsePositiveCount = 0;
  let missedPiiCount = 0;
  let boxAdjustmentCount = 0;
  let relabelCount = 0;

  for (const ev of events) {
    if (ev.action === 'unredact_one' || ev.action === 'unredact_all_value' || ev.action === 'unredact_all_type') {
      falsePositiveCount += ev.hitCount ?? 1;
      for (const det of ev.detectors ?? ['unknown']) {
        falsePositivesByDetector[det] = (falsePositivesByDetector[det] ?? 0) + (ev.hitCount ?? 1);
      }
      const displayKey = ev.rawFalsePositive ?? `[shape:${ev.shape ?? 'unknown'}]`;
      const detStr = (ev.detectors ?? []).join(',') || 'unknown';
      const k = `${ev.piiType ?? 'OTHER'}|${detStr}|${displayKey}`;
      const existing = fpKeyCounts.get(k);
      if (existing) {
        existing.count += ev.hitCount ?? 1;
      } else {
        fpKeyCounts.set(k, {
          text: displayKey,
          piiType: ev.piiType ?? 'OTHER',
          detectors: detStr,
          count: ev.hitCount ?? 1,
        });
      }
    } else if (ev.action === 'manual_box_draw' || ev.action === 'search_redact_all') {
      const n = ev.hitCount ?? 1;
      missedPiiCount += n;
      const ft = ev.docFormType ?? 'Unknown';
      missedPiiByFormType[ft] = (missedPiiByFormType[ft] ?? 0) + n;
      const pt = ev.piiType ?? 'ID_OTHER';
      missedPiiByPiiType[pt] = (missedPiiByPiiType[pt] ?? 0) + n;
    } else if (ev.action === 'manual_box_move' || ev.action === 'manual_box_resize') {
      boxAdjustmentCount++;
    } else if (ev.action === 'relabel_box') {
      relabelCount++;
    }
  }

  const topFalsePositives = [...fpKeyCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 30);

  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    privacyNote:
      'Sanitized manual-edit telemetry. Original filenames and missed PII values are never logged — only structural character shapes (A/a/9), PII categories, detector names, and [[TAG]]-masked context windows. Un-redacted false positives include raw text unless blocked by the hard-ID safety check.',
    summary: {
      totalEvents: events.length,
      falsePositiveCount,
      missedPiiCount,
      boxAdjustmentCount,
      relabelCount,
      falsePositivesByDetector,
      topFalsePositives,
      missedPiiByFormType,
      missedPiiByPiiType,
    },
    events,
  };
}

class LetaxEditLogDb extends Dexie {
  events!: Table<EditLogEvent, number>;

  constructor() {
    super('letax_feedback_log_v1');
    this.version(1).stores({
      events: '++id, timestamp, sessionId, action',
    });
  }
}

class EditLogStore {
  private db: LetaxEditLogDb | null = null;
  private memoryFallback: EditLogEvent[] = [];

  private getDb(): LetaxEditLogDb | null {
    if (typeof indexedDB === 'undefined') return null;
    if (!this.db) {
      this.db = new LetaxEditLogDb();
    }
    return this.db;
  }

  async append(event: Omit<EditLogEvent, 'id' | 'timestamp'> & { timestamp?: string }): Promise<EditLogEvent> {
    const row: EditLogEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    const db = this.getDb();
    if (!db) {
      row.id = this.memoryFallback.length + 1;
      this.memoryFallback.push(row);
      if (this.memoryFallback.length > MAX_STORED_EVENTS) {
        this.memoryFallback = this.memoryFallback.slice(-MAX_STORED_EVENTS);
      }
      return row;
    }

    try {
      const id = await db.events.add(row);
      row.id = id;
      const total = await db.events.count();
      if (total > MAX_STORED_EVENTS) {
        const overflow = total - MAX_STORED_EVENTS;
        const oldest = await db.events.orderBy('id').limit(overflow).primaryKeys();
        await db.events.bulkDelete(oldest);
      }
    } catch {
      this.memoryFallback.push(row);
    }
    return row;
  }

  async listAll(): Promise<EditLogEvent[]> {
    const db = this.getDb();
    if (!db) return [...this.memoryFallback];
    try {
      return await db.events.orderBy('id').toArray();
    } catch {
      return [...this.memoryFallback];
    }
  }

  async count(): Promise<number> {
    const db = this.getDb();
    if (!db) return this.memoryFallback.length;
    try {
      return await db.events.count();
    } catch {
      return this.memoryFallback.length;
    }
  }

  async clear(): Promise<void> {
    this.memoryFallback = [];
    const db = this.getDb();
    if (!db) return;
    try {
      await db.events.clear();
    } catch {
      // Ignore cleanup failures
    }
  }

  async exportPayload(): Promise<ExportedEditLogPayload> {
    const events = await this.listAll();
    return buildExportedEditLogPayload(events);
  }
}

export const editLogStore = new EditLogStore();
