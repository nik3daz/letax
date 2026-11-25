import type { DocMeta, Rect, TextUnit } from '../core/types';
import type { DetectedBarcodeRegion } from '../ocr/barcode';

export interface PageSize {
  width: number;
  height: number;
}

export interface ExtractedFormField {
  page: number;
  fieldName: string;
  label: string;
  value: string;
  bbox: Rect;
}

export interface IngestedDocument {
  meta: DocMeta;
  pageSizes: PageSize[];
  units: TextUnit[];
  formFields: ExtractedFormField[];
  barcodeRegions?: Array<DetectedBarcodeRegion & { page: number }>;
  droppedHiddenCount: number;
  ocrWarnings: string[];
}

export class PdfPasswordRequiredError extends Error {
  readonly reason: 'required' | 'incorrect';
  constructor(reason: 'required' | 'incorrect' = 'required') {
    super(reason === 'incorrect' ? 'Incorrect PDF password' : 'PDF is password-protected');
    this.name = 'PdfPasswordRequiredError';
    this.reason = reason;
  }
}
