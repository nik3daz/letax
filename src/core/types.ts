// Core domain types shared across the pipeline.

/** Rectangle in page space: PDF points (1/72 in), top-left origin. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type TokenSource = 'native' | 'ocr' | 'form';

export interface Token {
  /** Index within its TextUnit. */
  idx: number;
  text: string;
  bbox?: Rect;
  source: TokenSource;
  /** Line number within the unit. */
  line: number;
}

/**
 * A TextUnit is the smallest chunk detectors run over: a PDF page, an image,
 * a form field set, or a spreadsheet cell. `charToToken[i]` maps each char of
 * `text` to a token index (-1 for synthetic separators).
 */
export interface TextUnit {
  id: string;
  docId: string;
  kind: 'page' | 'form' | 'cell';
  /** 0-based page index for page/form units. */
  page?: number;
  /** Cell reference, e.g. "Income!C12", for cell units. */
  cellRef?: string;
  /** Optional label/header context (e.g. column header or form field label). */
  context?: string;
  text: string;
  tokens: Token[];
  charToToken: Int32Array;
}

export type PiiType =
  | 'PERSON'
  | 'ORG'
  | 'ADDRESS'
  | 'ZIP'
  | 'SSN'
  | 'ITIN'
  | 'EIN'
  | 'PTIN'
  | 'ROUTING'
  | 'BANK_ACCOUNT'
  | 'IBAN'
  | 'BIC'
  | 'CARD'
  | 'PHONE'
  | 'EMAIL'
  | 'URL'
  | 'IP'
  | 'DOB'
  | 'NIR'
  | 'FR_TAX_ID'
  | 'FR_AVIS_REF'
  | 'SIREN'
  | 'SIRET'
  | 'VAT'
  | 'DOC_REF'
  | 'ID_OTHER';

export const PII_TYPES: PiiType[] = [
  'PERSON', 'ORG', 'ADDRESS', 'ZIP', 'SSN', 'ITIN', 'EIN', 'PTIN', 'ROUTING',
  'BANK_ACCOUNT', 'IBAN', 'BIC', 'CARD', 'PHONE', 'EMAIL', 'URL', 'IP', 'DOB',
  'NIR', 'FR_TAX_ID', 'FR_AVIS_REF', 'SIREN', 'SIRET', 'VAT', 'DOC_REF', 'ID_OTHER',
];

/** Raw match produced by a detector over a unit's text. */
export interface Match {
  start: number;
  end: number;
  type: PiiType;
  /** 0..1 confidence. */
  score: number;
  detector: string;
}

export type DetectionStatus = 'pending' | 'accepted' | 'rejected';

export interface Detection extends Match {
  id: string;
  unitId: string;
  docId: string;
  text: string;
  status: DetectionStatus;
  /** All detectors that agreed on (roughly) this span. */
  detectors: string[];
}

export type Role =
  | 'TAXPAYER'
  | 'SPOUSE'
  | 'DEPENDENT'
  | 'EMPLOYER'
  | 'PREPARER'
  | 'BANK'
  | 'PAYER'
  | 'OTHER';

export const ROLES: Role[] = ['TAXPAYER', 'SPOUSE', 'DEPENDENT', 'EMPLOYER', 'PREPARER', 'BANK', 'PAYER', 'OTHER'];

export interface DocMeta {
  id: string;
  /** Original file name: PII, never exported. */
  fileName: string;
  /** Anonymized display label, e.g. "Document 2 (W-2)". */
  label: string;
  docType: string;
  kind: 'pdf' | 'image' | 'xlsx';
  pageCount: number;
  sha256: string;
}
