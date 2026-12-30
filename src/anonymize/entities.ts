import type { Detection, PiiType, Role, TextUnit } from '../core/types';
import { uid } from '../core/util';
import { normalizeOcrDigits } from '../detect/rules/checksums';

export interface SessionEntity {
  id: string;
  role: Role;
  roleIndex?: number;
  /** Primary entity placeholder, e.g. [[TAXPAYER]], [[EMPLOYER_1]], [[BANK_1]]. */
  tag: string;
  displayName: string;
  primaryType: PiiType;
  detectionIds: string[];
  /** Preserved tag override from Vault when seeded from a saved client. */
  lockedTag?: string;
}

const SINGLETON_ROLES = new Set<Role>(['TAXPAYER', 'SPOUSE', 'PREPARER']);

export function canonicalEntityValueKey(text: string, type: PiiType): string {
  const trimmed = text.trim();
  if (type === 'PERSON') {
    const bare = trimmed.replace(/^(?:M\.?|Mme\.?|Mlle\.?|Mr\.|Mrs\.|Ms\.|Monsieur|Madame)\s+/i, '');
    const tokens = bare
      .toLowerCase()
      .split(/[\s,]+/)
      .map((t) => t.replace(/^['’.-]+|['’.-]+$/g, ''))
      .filter((t) => t.length > 1);
    return tokens.sort().join('|') || trimmed.toLowerCase();
  }
  if (type === 'ORG') {
    return trimmed.toLowerCase().replace(/\s+/g, ' ');
  }
  if (
    type === 'SSN' ||
    type === 'ITIN' ||
    type === 'EIN' ||
    type === 'PTIN' ||
    type === 'ROUTING' ||
    type === 'NIR' ||
    type === 'FR_TAX_ID' ||
    type === 'SIRET' ||
    type === 'SIREN' ||
    type === 'IBAN' ||
    type === 'VAT'
  ) {
    const fixed = trimmed.replace(/2[Aa]/g, '__2A__').replace(/2[Bb]/g, '__2B__');
    return normalizeOcrDigits(fixed)
      .replace('__2A__', '2A')
      .replace('__2B__', '2B')
      .replace(/[\s.-]/g, '')
      .toUpperCase();
  }
  return trimmed.toLowerCase().replace(/\s+/g, ' ');
}

function inferRoleFromContext(det: Detection, unit?: TextUnit): Role {
  const ctx = `${unit?.context ?? ''} ${
    unit ? unit.text.slice(Math.max(0, det.start - 64), Math.min(unit.text.length, det.end + 32)) : ''
  }`;

  if (det.type === 'PTIN' || /\b(?:preparer|ptin|prepared\s+by|cabinet\s+comptable)\b/i.test(ctx)) {
    return 'PREPARER';
  }
  if (/\b(?:designee)\b/i.test(ctx)) {
    return 'OTHER';
  }
  if (det.type === 'IBAN' || det.type === 'BIC' || det.type === 'ROUTING' || det.type === 'BANK_ACCOUNT' || det.type === 'CARD') {
    return 'BANK';
  }
  if (det.type === 'ORG' || det.type === 'EIN' || det.type === 'SIRET' || det.type === 'SIREN' || det.type === 'VAT') {
    const detVal = det.text || '';
    const docHeader = unit ? unit.text.slice(0, 260) : '';
    if (
      /\b(?:banque|bank|ubs|credit\s+suisse|bnp|soci[eé]t[eé]\s+g[eé]n[eé]rale|citibank|chase|wells\s+fargo|barclays|hsbc|iban|payment\s+details)\b/i.test(
        `${ctx} ${detVal}`,
      )
    ) {
      return 'BANK';
    }
    if (
      /\b(?:payer|1099|[eé]tablissement\s+payeur|broker|brokers|ibkr|activity\s+statement|dividend)\b/i.test(
        `${ctx} ${detVal} ${docHeader}`,
      ) &&
      !/\b(?:payslip|bulletin\s+de\s+paie|form\s+w-2|employee\s+name)\b/i.test(docHeader)
    ) {
      return 'PAYER';
    }
    return 'EMPLOYER';
  }
  if (/\b(?:spouse|conjoint|[eé]poux|[eé]pouse|d[eé]clarant\s*2)\b/i.test(ctx)) {
    return 'SPOUSE';
  }
  if (/\b(?:dependent|child|son|daughter|enfant|personne\s+[àa]\s+charge)\b/i.test(ctx)) {
    return 'DEPENDENT';
  }
  if (
    /\b(?:taxpayer|employee|salari[eé]|contribuable|d[eé]clarant\s*1|your\s+first\s+name|box\s*[ae]\b)\b/i.test(ctx)
  ) {
    return 'TAXPAYER';
  }
  return 'OTHER';
}

/** Recompute deterministic `tag` and `roleIndex` across all entities in session order. */
export function recomputeEntityTags(entities: SessionEntity[]): SessionEntity[] {
  const counters = new Map<string, number>();
  const singletonUsed = new Set<Role>();

  return entities.map((ent) => {
    if (ent.lockedTag) {
      return { ...ent, tag: ent.lockedTag };
    }

    if (SINGLETON_ROLES.has(ent.role) && !singletonUsed.has(ent.role)) {
      singletonUsed.add(ent.role);
      return { ...ent, roleIndex: undefined, tag: `[[${ent.role}]]` };
    }

    const base =
      ent.role === 'OTHER'
        ? ent.primaryType === 'PERSON'
          ? 'PERSON'
          : ent.primaryType === 'ORG'
            ? 'ORG'
            : ent.primaryType
        : ent.role;

    const next = (counters.get(base) ?? 0) + 1;
    counters.set(base, next);
    return { ...ent, roleIndex: next, tag: `[[${base}_${next}]]` };
  });
}

/**
 * Compute the exact placeholder tag for a specific Detection belonging to an Entity.
 * - Primary name/org spans render as the entity tag itself: `[[TAXPAYER]]`, `[[EMPLOYER_1]]`.
 * - Linked ID/attribute spans include their type + owner role: `[[SSN_TAXPAYER]]`, `[[EIN_EMPLOYER_1]]`, `[[IBAN_BANK_1]]`.
 */
export function formatDetectionTag(
  det: Detection,
  entity: SessionEntity | undefined,
  fallbackIndex = 1,
): string {
  if (!entity) {
    return `[[${det.type}_${fallbackIndex}]]`;
  }
  const innerOwner = entity.tag.replace(/^\[\[|\]\]$/g, '');
  if (
    (det.type === 'PERSON' && ['TAXPAYER', 'SPOUSE', 'DEPENDENT', 'PREPARER', 'OTHER'].includes(entity.role)) ||
    (det.type === 'ORG' && ['EMPLOYER', 'PAYER', 'BANK', 'OTHER'].includes(entity.role))
  ) {
    return entity.tag;
  }
  if (innerOwner.startsWith(`${det.type}_`) || innerOwner === det.type) {
    return entity.tag;
  }
  return `[[${det.type}_${innerOwner}]]`;
}

/**
 * Group accepted/pending Detections into cross-document SessionEntities, infer roles
 * (Taxpayer, Spouse, Dependent, Employer, Bank, Preparer), and attach owned IDs.
 */
export function buildEntitiesFromDetections(
  detections: Detection[],
  units: TextUnit[],
  existingVaultTagMap?: Map<string, { role: Role; tag: string; displayName: string }>,
): SessionEntity[] {
  const unitById = new Map(units.map((u) => [u.id, u]));
  const active = detections.filter((d) => d.status !== 'rejected');

  // Step 1: Cluster primary PERSON and ORG detections by canonical key (and single-surname match)
  const personOrgGroups: Array<{
    key: string;
    primaryType: 'PERSON' | 'ORG';
    role: Role;
    displayName: string;
    detectionIds: string[];
    tokens: Set<string>;
    lockedTag?: string;
  }> = [];

  for (const det of active) {
    if (det.type !== 'PERSON' && det.type !== 'ORG') continue;
    const key = canonicalEntityValueKey(det.text, det.type);
    const inferredRole = inferRoleFromContext(det, unitById.get(det.unitId));
    const vaultHit = existingVaultTagMap?.get(`${det.type}:${key}`);

    let group = personOrgGroups.find((g) => g.primaryType === det.type && g.key === key);
    if (!group && det.type === 'PERSON') {
      const detToks = key.split('|').filter(Boolean);
      if (detToks.length === 1) {
        // Single surname like "Picard" -> attach to unambiguous full-name group containing token "picard"
        const candidates = personOrgGroups.filter((g) => g.primaryType === 'PERSON' && g.tokens.has(detToks[0]));
        if (candidates.length === 1) group = candidates[0];
      } else if (detToks.length >= 2) {
        // Unambiguous subset/superset multi-token match ("FIRST LAST" <-> "LAST FIRST MIDDLE")
        const candidates = personOrgGroups.filter(
          (g) =>
            g.primaryType === 'PERSON' &&
            g.tokens.size >= 2 &&
            (detToks.every((t) => g.tokens.has(t)) || [...g.tokens].every((t) => detToks.includes(t))),
        );
        if (candidates.length === 1) group = candidates[0];
      }
    }

    if (!group) {
      const toks = new Set(key.split('|').filter(Boolean));
      group = {
        key,
        primaryType: det.type,
        role: vaultHit?.role ?? inferredRole,
        displayName: vaultHit?.displayName ?? det.text.trim(),
        detectionIds: [det.id],
        tokens: toks,
        lockedTag: vaultHit?.tag,
      };
      personOrgGroups.push(group);
    } else {
      group.detectionIds.push(det.id);
      if (det.text.trim().length > group.displayName.length && !vaultHit) {
        group.displayName = det.text.trim();
        for (const t of key.split('|')) if (t) group.tokens.add(t);
      }
      if (group.role === 'OTHER' && inferredRole !== 'OTHER') {
        group.role = inferredRole;
      }
    }
  }

  // Promote first primary PERSON to TAXPAYER if none was explicitly labeled TAXPAYER yet
  if (!personOrgGroups.some((g) => g.role === 'TAXPAYER')) {
    const firstPerson = personOrgGroups.find(
      (g) => g.primaryType === 'PERSON' && (g.role === 'OTHER' || g.role === undefined),
    );
    if (firstPerson) {
      firstPerson.role = 'TAXPAYER';
    }
  }

  const entities: SessionEntity[] = personOrgGroups.map((g) => ({
    id: uid('ent_'),
    role: g.role,
    tag: '',
    displayName: g.displayName,
    primaryType: g.primaryType,
    detectionIds: [...g.detectionIds],
    lockedTag: g.lockedTag,
  }));

  // Step 2: Attach IDs, DOB, Address, Email, Phone to matching owner entity (or create standalone entity)
  const standaloneByKey = new Map<string, SessionEntity>();

  const findOwnerEntity = (det: Detection): SessionEntity | undefined => {
    const unit = unitById.get(det.unitId);
    const roleHint = inferRoleFromContext(det, unit);

    if (roleHint === 'SPOUSE') {
      return entities.find((e) => e.role === 'SPOUSE');
    }
    if (roleHint === 'DEPENDENT') {
      return entities.find((e) => e.role === 'DEPENDENT');
    }
    if (roleHint === 'PREPARER' || det.type === 'PTIN') {
      return entities.find((e) => e.role === 'PREPARER');
    }
    if (det.type === 'EIN' || det.type === 'SIRET' || det.type === 'SIREN' || det.type === 'VAT') {
      // Prefer employer/payer appearing in the same document
      const sameDocOrg = entities.find(
        (e) =>
          (e.role === 'EMPLOYER' || e.role === 'PAYER') &&
          e.detectionIds.some((id) => active.find((d) => d.id === id)?.docId === det.docId),
      );
      return sameDocOrg ?? entities.find((e) => e.role === 'EMPLOYER' || e.role === 'PAYER');
    }
    if (det.type === 'IBAN' || det.type === 'BIC' || det.type === 'ROUTING' || det.type === 'BANK_ACCOUNT' || det.type === 'CARD') {
      let bankEnt = entities.find((e) => e.role === 'BANK');
      if (!bankEnt) {
        bankEnt = {
          id: uid('ent_'),
          role: 'BANK',
          tag: '',
          displayName: 'Bank Account',
          primaryType: 'BANK_ACCOUNT',
          detectionIds: [],
        };
        entities.push(bankEnt);
      }
      return bankEnt;
    }
    if (
      det.type === 'SSN' ||
      det.type === 'ITIN' ||
      det.type === 'NIR' ||
      det.type === 'FR_TAX_ID' ||
      det.type === 'FR_AVIS_REF' ||
      det.type === 'DOB' ||
      det.type === 'EMAIL' ||
      det.type === 'PHONE' ||
      det.type === 'ADDRESS' ||
      det.type === 'ZIP' ||
      (det.type === 'ID_OTHER' && roleHint === 'TAXPAYER')
    ) {
      return entities.find((e) => e.role === 'TAXPAYER');
    }
    return undefined;
  };

  // Also link masked SSNs ("XXX-XX-4320") to the owner of full SSN ending in "4320"
  const last4Owner = new Map<string, SessionEntity>();
  // Ensure 1-to-1 reversibility: an owner entity only absorbs a single canonical value per attribute type
  // (e.g. a second distinct brokerage account MS87654321 or second address gets its own numbered tag!)
  const ownedCanonicalByEntityAndType = new Map<string, string>();

  for (const det of active) {
    if (det.type === 'PERSON' || det.type === 'ORG') continue;
    const canonVal = canonicalEntityValueKey(det.text, det.type);
    const key = `${det.type}:${canonVal}`;

    let owner = standaloneByKey.get(key);
    let isMaskedSsnMatch = false;
    if (!owner && det.type === 'SSN' && /^[X*•]/i.test(det.text)) {
      const m4 = /(\d{4})$/.exec(det.text.trim());
      if (m4 && last4Owner.has(m4[1])) {
        owner = last4Owner.get(m4[1]);
        isMaskedSsnMatch = true;
      }
    }
    if (!owner) {
      const candidateOwner = findOwnerEntity(det);
      if (candidateOwner) {
        const slotKey = `${candidateOwner.id}:${det.type}`;
        const existingCanon = ownedCanonicalByEntityAndType.get(slotKey);
        // DOB on US vs FR docs ("06/18/1984" vs "18/06/1984") represents the same person's DOB;
        // for BANK_ACCOUNT, IBAN, ADDRESS, EMAIL, PHONE, etc., distinct values get distinct reversible tags.
        if (!existingCanon || existingCanon === canonVal || det.type === 'DOB') {
          owner = candidateOwner;
          if (!existingCanon) ownedCanonicalByEntityAndType.set(slotKey, canonVal);
        }
      }
    }

    if (owner) {
      if (!owner.detectionIds.includes(det.id)) {
        owner.detectionIds.push(det.id);
      }
      if (!isMaskedSsnMatch) {
        standaloneByKey.set(key, owner);
      }
      if (det.type === 'SSN') {
        const d = det.text.replace(/\D/g, '');
        if (d.length >= 4) last4Owner.set(d.slice(-4), owner);
      }
    } else {
      const vaultHit = existingVaultTagMap?.get(key);
      // Standalone extra IDs/addresses use role 'OTHER' so recomputeEntityTags names them [[BANK_ACCOUNT_1]], [[ADDRESS_1]], etc.
      const inferred = inferRoleFromContext(det, unitById.get(det.unitId));
      const standaloneRole: Role = SINGLETON_ROLES.has(inferred) ? 'OTHER' : inferred;
      const created: SessionEntity = {
        id: uid('ent_'),
        role: vaultHit?.role ?? standaloneRole,
        tag: '',
        displayName: vaultHit?.displayName ?? det.text.trim(),
        primaryType: det.type,
        detectionIds: [det.id],
        lockedTag: vaultHit?.tag,
      };
      entities.push(created);
      standaloneByKey.set(key, created);
    }
  }

  return recomputeEntityTags(entities);
}

export function buildDetectionToEntityMap(entities: SessionEntity[]): Map<string, SessionEntity> {
  const map = new Map<string, SessionEntity>();
  for (const ent of entities) {
    for (const detId of ent.detectionIds) {
      map.set(detId, ent);
    }
  }
  return map;
}
