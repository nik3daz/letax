import type { Match, TextUnit } from '../core/types';
import type { Detector } from './detector';

/**
 * Compressed US + French common first names & surnames gazetteer (diacritic-normalized lowercase)
 * for boosting person-name detection in unstructured client letters, emails, and deeds (M8).
 */
const COMMON_US_FR_GIVEN_NAMES = new Set<string>(
  [
    // French given names
    'jean', 'pierre', 'marie', 'michel', 'andré', 'andre', 'philippe', 'rené', 'rene', 'louis',
    'alain', 'jacques', 'bernard', 'marcel', 'daniel', 'roger', 'robert', 'paul', 'claude', 'christian',
    'henri', 'georges', 'nicolas', 'françois', 'francois', 'patrick', 'gérard', 'gerard', 'christophe', 'joseph',
    'julien', 'maurice', 'laurent', 'frédéric', 'frederic', 'éric', 'eric', 'david', 'stéphane', 'stephane',
    'pascal', 'sébastien', 'sebastien', 'alexandre', 'thierry', 'olivier', 'thomas', 'antoine', 'charles', 'guillaume',
    'vincent', 'maxime', 'romain', 'lucas', 'hugo', 'gabriel', 'arthur', 'jules', 'raphaël', 'raphael',
    'mathieu', 'matthieu', 'benjamin', 'samuel', 'clément', 'clement', 'jérôme', 'jerome', 'arnaud', 'marc',
    'jeanne', 'françoise', 'francoise', 'monique', 'catherine', 'nathalie', 'isabelle', 'sylvie', 'martine', 'madeleine',
    'anne', 'suzanne', 'nicole', 'jacqueline', 'marguerite', 'christine', 'valérie', 'valerie', 'sandrine', 'stéphanie',
    'stephanie', 'véronique', 'veronique', 'sophie', 'sophia', 'céline', 'celine', 'chloé', 'chloe', 'camille',
    'léa', 'lea', 'manon', 'emma', 'julie', 'sarah', 'laura', 'pauline', 'mathilde', 'charlotte',
    'aurélie', 'aurelie', 'élodie', 'elodie', 'claire', 'hélène', 'helene', 'brigitte', 'patricia', 'delphine',
    'virginie', 'laurence', 'corinne', 'audrey', 'marion', 'lucie', 'anaïs', 'anais', 'alice', 'inès', 'ines',
    // US / English given names
    'james', 'john', 'michael', 'william', 'richard', 'charles', 'thomas', 'christopher', 'matthew', 'anthony',
    'mark', 'donald', 'steven', 'andrew', 'joshua', 'kenneth', 'kevin', 'brian', 'george', 'timothy',
    'ronald', 'edward', 'jason', 'jeffrey', 'ryan', 'jacob', 'gary', 'nicholas', 'eric', 'jonathan',
    'stephen', 'larry', 'justin', 'scott', 'brandon', 'frank', 'gregory', 'raymond', 'patrick', 'jack',
    'dennis', 'jerry', 'tyler', 'aaron', 'jose', 'adam', 'nathan', 'henry', 'zachary', 'douglas',
    'peter', 'kyle', 'noah', 'ethan', 'jeremy', 'walter', 'christian', 'keith', 'austin', 'carl',
    'mary', 'patricia', 'jennifer', 'linda', 'elizabeth', 'barbara', 'susan', 'jessica', 'karen', 'lisa',
    'nancy', 'betty', 'margaret', 'sandra', 'ashley', 'kimberly', 'emily', 'donna', 'michelle', 'carol',
    'amanda', 'melissa', 'deborah', 'stephanie', 'rebecca', 'sharon', 'cynthia', 'kathleen', 'amy', 'angela',
    'shirley', 'anna', 'brenda', 'pamela', 'nicole', 'helen', 'samantha', 'katherine', 'christine', 'debra',
    'rachel', 'carolyn', 'janet', 'maria', 'heather', 'diane', 'Júlia', 'julia', 'joyce', 'victoria',
    'kelly', 'christina', 'lauren', 'joan', 'evelyn', 'olivia', 'judith', 'megan', 'cheryl', 'andrea',
    'hannah', 'jacqueline', 'martha', 'gloria', 'teresa', 'ann', 'sara', 'madison', 'frances', 'kathryn',
    'danielle', 'abigail', 'sophia', 'allison', 'natalie', 'grace', 'diana', 'elena', 'clara',
  ].map((s) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, ''),
  ),
);

const PARTICLES = new Set(['de', 'du', 'des', 'le', 'la', 'van', 'von', 'st']);

/**
 * Tax/form/heading/geographic words that must NEVER be treated as surname or given-name tokens.
 */
const FORM_AND_GEO_STOPWORDS = new Set(
  [
    'form', 'forms', 'schedule', 'schedules', 'line', 'lines', 'box', 'boxes', 'page', 'pages',
    'part', 'parts', 'section', 'item', 'total', 'subtotal', 'amount', 'amounts', 'wages', 'tips',
    'salary', 'salaires', 'salaire', 'compensation', 'federal', 'state', 'local', 'social', 'security',
    'medicare', 'withheld', 'tax', 'taxes', 'taxable', 'income', 'adjusted', 'gross', 'net', 'standard',
    'deduction', 'itemized', 'credit', 'credits', 'refund', 'owed', 'married', 'single', 'filing',
    'jointly', 'separately', 'head', 'household', 'qualifying', 'surviving', 'spouse', 'taxpayer',
    'dependent', 'dependents', 'employer', 'employee', 'payer', 'recipient', 'preparer', 'client',
    'internal', 'revenue', 'service', 'department', 'treasury', 'united', 'states', 'america',
    'direction', 'generale', 'finances', 'publiques', 'republique', 'francaise', 'avis', 'imposition',
    'impot', 'impots', 'revenu', 'revenus', 'fiscal', 'reference', 'declarant', 'parts', 'nombre',
    'bulletin', 'paie', 'releve', 'identite', 'bancaire', 'banque', 'bank', 'corp', 'inc', 'llc',
    'ltd', 'sas', 'sarl', 'sa', 'robotics', 'partners', 'advisory', 'consulting', 'systems', 'group',
    'street', 'avenue', 'boulevard', 'road', 'drive', 'lane', 'loop', 'court', 'place', 'rue',
    'allee', 'impasse', 'chemin', 'cedex', 'paris', 'lyon', 'marseille', 'boston', 'cambridge',
    'new', 'york', 'california', 'texas', 'florida', 'france', 'january', 'february', 'march',
    'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
    'janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre',
    'octobre', 'novembre', 'decembre', 'prime', 'impatriation', 'rental', 'cheatsheet', 'sheet',
    'input', 'summary', 'notes', 'confirmed', 'saly', 'oui', 'non', 'yes', 'usd', 'eur',
  ],
);

function normToken(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/^['’]+|['’]+$/g, '');
}

export function isKnownGivenName(word: string): boolean {
  return COMMON_US_FR_GIVEN_NAMES.has(normToken(word));
}

export const gazetteerNameDetector: Detector = {
  name: 'gazetteer:person',
  detect(unit: TextUnit): Match[] {
    // Only scan prose/page units (spreadsheet cells without explicit Name headers are handled by context:labels)
    if (unit.kind === 'cell') return [];
    const text = unit.text;
    const out: Match[] = [];

    // Match 2–3 capitalized name tokens separated by a SINGLE space (never bridging across 3-space table columns or newlines!)
    const candidateRe =
      /\b([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][a-zà-ÿ'’-]{1,22})(?: (?:([A-Z])\.|(de|du|des|le|la|van|von)))? ([A-ZÀÂÇÉÈÊËÎÏÔÙÛÜŸ][A-Za-zÀ-ÿ'’-]{1,24})\b/g;

    let m: RegExpExecArray | null;
    while ((m = candidateRe.exec(text)) !== null) {
      const full = m[0];
      const first = m[1];
      const particle = m[3];
      const last = m[4];

      const nFirst = normToken(first);
      const nLast = normToken(last);
      if (FORM_AND_GEO_STOPWORDS.has(nFirst) || FORM_AND_GEO_STOPWORDS.has(nLast)) continue;
      if (particle && !PARTICLES.has(particle.toLowerCase())) continue;

      // Require first token to be a known EN/FR given name (or French ALL-CAPS `LASTNAME FirstName` where second is given name & last is ALL-CAPS)
      const firstIsGiven = COMMON_US_FR_GIVEN_NAMES.has(nFirst);
      const invertedFr =
        first === first.toUpperCase() &&
        first.length >= 3 &&
        last[0] === last[0].toUpperCase() &&
        last.slice(1) === last.slice(1).toLowerCase() &&
        COMMON_US_FR_GIVEN_NAMES.has(nLast);

      if (!firstIsGiven && !invertedFr) continue;

      out.push({
        start: m.index,
        end: m.index + full.length,
        type: 'PERSON',
        score: 0.78,
        detector: this.name,
      });
    }

    return out;
  },
};
