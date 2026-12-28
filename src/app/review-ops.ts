import {
  canonicalEntityValueKey,
  recomputeEntityTags,
  type SessionEntity,
} from '../anonymize/entities';
import type { Detection, DetectionStatus, PiiType, Rect, Role, TextUnit } from '../core/types';
import { escapeRegExp, uid } from '../core/util';
import { iou, minAreaOverlap } from '../ocr/reconcile';

export type StatusScope = 'one' | 'value' | 'type';

export interface ManualBoxDetection extends Detection {
  manualRect?: Rect;
  /** Optional user-typed override written over the dark box and used in exported text (e.g. `[[REDACTED]]`, `[[TAXPAYER]]`, or custom text). */
  customLabel?: string;
}

export function setDetectionStatus(
  detections: Detection[],
  targetId: string,
  status: DetectionStatus,
  scope: StatusScope = 'one',
): Detection[] {
  const target = detections.find((d) => d.id === targetId);
  if (!target) return detections;

  const targetValKey = canonicalEntityValueKey(target.text, target.type);
  const targetTokens = new Set(targetValKey.split('|').filter(Boolean));

  return detections.map((d) => {
    if (scope === 'one') {
      return d.id === targetId ? { ...d, status } : d;
    }
    if (scope === 'type') {
      return d.type === target.type ? { ...d, status } : d;
    }
    // scope === 'value'
    const dKey = canonicalEntityValueKey(d.text, d.type);
    const dTokens = dKey.split('|').filter(Boolean);
    const personSubset =
      d.type === 'PERSON' &&
      target.type === 'PERSON' &&
      dTokens.length > 0 &&
      dTokens.every((tok) => targetTokens.has(tok));
    const sameVal =
      d.text.trim().toLowerCase() === target.text.trim().toLowerCase() ||
      (d.type === target.type && dKey === targetValKey) ||
      personSubset;
    return sameVal ? { ...d, status } : d;
  });
}

/**
 * Create a manual Detection from a user-drawn rectangle on a page:
 * - If tokens intersect the drawn rectangle, wraps their exact text span `[start, end)`.
 * - If drawn over an image/signature area with no text tokens, stores a region-level detection.
 */
export function createManualBoxDetection(
  unit: TextUnit,
  box: Rect,
  type: PiiType = 'ID_OTHER',
  customLabel?: string,
): ManualBoxDetection {
  const hitTokenIndices = new Set<number>();
  for (const tok of unit.tokens) {
    if (!tok.bbox) continue;
    if (iou(tok.bbox, box) > 0.05 || minAreaOverlap(tok.bbox, box) > 0.25) {
      hitTokenIndices.add(tok.idx);
    }
  }

  if (hitTokenIndices.size > 0) {
    let start = unit.charToToken.length;
    let end = 0;
    for (let i = 0; i < unit.charToToken.length; i++) {
      if (hitTokenIndices.has(unit.charToToken[i])) {
        if (i < start) start = i;
        if (i + 1 > end) end = i + 1;
      }
    }
    if (end > start) {
      return {
        id: uid('det_man_'),
        unitId: unit.id,
        docId: unit.docId,
        start,
        end,
        text: unit.text.slice(start, end),
        type,
        score: 1,
        detector: 'manual:box',
        detectors: ['manual:box'],
        status: 'accepted',
        manualRect: box,
        customLabel: customLabel ?? '[[REDACTED]]',
      };
    }
  }

  return {
    id: uid('det_man_'),
    unitId: unit.id,
    docId: unit.docId,
    start: 0,
    end: 0,
    text: '[MANUAL_REGION]',
    type,
    score: 1,
    detector: 'manual:region',
    detectors: ['manual:region'],
    status: 'accepted',
    manualRect: box,
    customLabel: customLabel ?? '[[REDACTED]]',
  };
}

/** Search across all TextUnits for `query` and add accepted Detections for every match not already covered. */
export function addSearchRedactions(
  units: TextUnit[],
  existing: Detection[],
  query: string,
  type: PiiType = 'PERSON',
): { detections: Detection[]; addedCount: number } {
  const trimmed = query.trim();
  if (trimmed.length < 2) return { detections: existing, addedCount: 0 };

  const re = new RegExp(escapeRegExp(trimmed), 'gi');
  const next = [...existing];
  let addedCount = 0;

  for (const unit of units) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(unit.text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const alreadyCovered = next.some(
        (d) => d.unitId === unit.id && d.status !== 'rejected' && d.start <= start && d.end >= end,
      );
      if (alreadyCovered) continue;
      next.push({
        id: uid('det_srch_'),
        unitId: unit.id,
        docId: unit.docId,
        start,
        end,
        text: m[0],
        type,
        score: 1,
        detector: 'manual:search',
        detectors: ['manual:search'],
        status: 'accepted',
      });
      addedCount++;
    }
  }

  return { detections: next, addedCount };
}

export function assignEntityRole(
  entities: SessionEntity[],
  entityId: string,
  newRole: Role,
): SessionEntity[] {
  const updated = entities.map((e) => {
    if (e.id === entityId) {
      return { ...e, role: newRole, lockedTag: undefined };
    }
    // If reassigning a singleton role (TAXPAYER, SPOUSE, PREPARER), demote previous holder to OTHER
    if (
      (newRole === 'TAXPAYER' || newRole === 'SPOUSE' || newRole === 'PREPARER') &&
      e.role === newRole
    ) {
      return { ...e, role: 'OTHER' as Role, lockedTag: undefined };
    }
    return e;
  });
  return recomputeEntityTags(updated);
}

export function mergeEntities(
  entities: SessionEntity[],
  targetId: string,
  sourceId: string,
): SessionEntity[] {
  if (targetId === sourceId) return entities;
  const target = entities.find((e) => e.id === targetId);
  const source = entities.find((e) => e.id === sourceId);
  if (!target || !source) return entities;

  const mergedIds = [...new Set([...target.detectionIds, ...source.detectionIds])];
  const filtered = entities
    .filter((e) => e.id !== sourceId)
    .map((e) => (e.id === targetId ? { ...e, detectionIds: mergedIds } : e));

  return recomputeEntityTags(filtered);
}

export function splitDetectionOutOfEntity(
  entities: SessionEntity[],
  entityId: string,
  detectionId: string,
  detections: Detection[],
): SessionEntity[] {
  const ent = entities.find((e) => e.id === entityId);
  const det = detections.find((d) => d.id === detectionId);
  if (!ent || !det || !ent.detectionIds.includes(detectionId) || ent.detectionIds.length <= 1) {
    return entities;
  }

  const nextEntities: SessionEntity[] = [];
  for (const e of entities) {
    if (e.id !== entityId) {
      nextEntities.push(e);
      continue;
    }
    nextEntities.push({
      ...e,
      detectionIds: e.detectionIds.filter((id) => id !== detectionId),
    });
    nextEntities.push({
      id: uid('ent_'),
      role: 'OTHER',
      tag: '',
      displayName: det.text.trim(),
      primaryType: det.type,
      detectionIds: [detectionId],
    });
  }

  return recomputeEntityTags(nextEntities);
}
