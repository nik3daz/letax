export interface PromptPreambleOptions {
  taxYear: number;
  hasLeadSheet?: boolean;
  amountsRounded?: boolean;
}

export function buildDefaultPromptPreamble(opts: PromptPreambleOptions): string {
  const lines = [
    '# Anonymized Tax Packet — Instructions',
    '',
    `All personal, employer, bank, and government identifiers in these tax documents (Tax Year ${opts.taxYear}) have been locally replaced with deterministic placeholders in double brackets, such as \`[[TAXPAYER]]\`, \`[[SPOUSE]]\`, \`[[EMPLOYER_1]]\`, \`[[SSN_TAXPAYER]]\`, \`[[NIR_TAXPAYER]]\`, and \`[[IBAN_BANK_1]]\`.`,
    '',
    '## Rules you MUST follow',
    '1. **Preserve every `[[TAG]]` verbatim** (exact uppercase spelling and double brackets). Never guess, expand, or invent real names or ID numbers.',
    '2. **Same tag = same entity** across all attached documents and schedules.',
    '3. **Generalized attributes** appear in single brackets right after a tag (e.g. `[age at 31 Dec ' +
      opts.taxYear +
      ': 41]`, `[state: MA]`, `[département: 75]`, `[country: FR]`). Use those attributes for tax eligibility rules, but if an output cell asks for an ID or Date of Birth, write the `[[TAG]]` itself (e.g. `[[DOB_TAXPAYER]]`), NOT the generalized age.',
    opts.amountsRounded
      ? '4. **Monetary amounts** in this packet have been rounded to the nearest 100 for general tax analysis.'
      : '4. **Monetary amounts, filing statuses, and tax box codes** are exact as extracted from the source forms.',
  ];

  if (opts.hasLeadSheet) {
    lines.push(
      '5. **Lead Sheet instructions:** Fill only the input cells from the anonymized documents, keep all existing formulas, sheet names, row/column order, and `[[TAGS]]` intact, list any assumptions or missing items in a `Notes` sheet/section, and return the completed `.xlsx` file.',
    );
  }

  return lines.join('\n');
}
