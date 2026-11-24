import type { Detection, PiiType } from '../core/types';
import { buildUnitFromString } from '../core/units';
import { escapeRegExp } from '../core/util';
import { runDetectionEnsemble } from '../detect/ensemble';
import { generateVariants } from '../detect/propagate';

export interface TextVerificationReport {
  passed: boolean;
  leakedValues: string[];
  residualDetections: Array<{ type: PiiType; text: string; detector: string }>;
}

/**
 * Outbound Verification Gate on anonymized text/Markdown/JSON:
 * 1. Confirms ZERO accepted PII strings (or their variants >= 4 chars) appear anywhere in `exportedText`.
 * 2. Masks `[[TAGS]]` and `[age/state/département/country: ...]` annotations, then re-runs the
 *    rule detector ensemble over `exportedText` to catch any unredacted high-confidence ID/email/phone.
 */
export function verifyAnonymizedText(
  exportedText: string,
  acceptedDetections: Detection[],
  extraForbiddenValues: string[] = [],
): TextVerificationReport {
  const leaked = new Set<string>();

  // Replace [[TAGS]] with a non-whitespace sentinel so "Employer: [[EMPLOYER_1]]" never collapses onto the next label
  const textWithoutTags = exportedText
    .replace(/\[\[[^\]]+\]\]/g, '«REDACTED»')
    .replace(/\[(?:age at 31 Dec \d{4}: \d+|state: [A-Z]{2}|département: [0-9AB]{2,3}|country: [A-Z]{2})\]/g, '');

  const candidates = new Set<string>();
  for (const det of acceptedDetections) {
    if (det.status === 'rejected') continue;
    const raw = det.text.trim();
    if (!raw || raw === '[MANUAL_REGION]') continue;
    if (raw.length >= 4) candidates.add(raw);
    for (const v of generateVariants(raw, det.type)) {
      if (v.length >= 4 && !/^[X*•]/.test(v)) {
        candidates.add(v);
      }
    }
  }
  for (const extra of extraForbiddenValues) {
    if (extra.trim().length >= 4) candidates.add(extra.trim());
  }

  for (const needle of candidates) {
    const startsAlnum = /^[A-Za-zÀ-ÿ0-9]/.test(needle);
    const endsAlnum = /[A-Za-zÀ-ÿ0-9]$/.test(needle);
    const prefix = startsAlnum ? '(?<![A-Za-zÀ-ÿ0-9])' : '';
    const suffix = endsAlnum ? '(?![A-Za-zÀ-ÿ0-9])' : '';
    const re = new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`, 'i');
    if (re.test(textWithoutTags)) {
      leaked.add(needle);
    }
  }

  // Re-run rule detectors on the tag-masked output
  const probeUnit = buildUnitFromString('verify_probe', 'verify', textWithoutTags, { kind: 'page', page: 0 });
  const residual = runDetectionEnsemble([probeUnit], { enablePropagation: false })
    .filter((d) => d.score >= 0.89)
    .map((d) => ({ type: d.type, text: d.text, detector: d.detector }));

  return {
    passed: leaked.size === 0 && residual.length === 0,
    leakedValues: [...leaked],
    residualDetections: residual,
  };
}
