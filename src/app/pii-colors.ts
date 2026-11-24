import type { PiiType } from '../core/types';

export function colorForPiiType(type: PiiType): string {
  switch (type) {
    case 'PERSON':
      return '#f43f5e';
    case 'ORG':
      return '#a855f7';
    case 'SSN':
    case 'ITIN':
    case 'NIR':
    case 'FR_TAX_ID':
    case 'FR_AVIS_REF':
      return '#ef4444';
    case 'EIN':
    case 'PTIN':
    case 'SIREN':
    case 'SIRET':
    case 'VAT':
      return '#f97316';
    case 'IBAN':
    case 'BIC':
    case 'ROUTING':
    case 'BANK_ACCOUNT':
    case 'CARD':
      return '#eab308';
    case 'ADDRESS':
    case 'ZIP':
      return '#06b6d4';
    case 'DOB':
      return '#ec4899';
    case 'EMAIL':
    case 'PHONE':
    case 'URL':
    case 'IP':
      return '#10b981';
    default:
      return '#64748b';
  }
}
