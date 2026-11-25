export interface PromptPreambleOptions {
  taxYear: number;
  hasLeadSheet?: boolean;
  amountsRounded?: boolean;
  salyCarryoverMarkdown?: string;
}

export function buildDefaultPromptPreamble(opts: PromptPreambleOptions): string {
  const lines = [
    '# Anonymized Tax Packet — Instructions',
    '',
    `All personal, employer, bank, and government identifiers in this Tax Year **${opts.taxYear}** packet have been locally replaced with deterministic placeholders.`,
    '',
    '## Placeholder & Attribute Reference',
    '',
    '| Token / Pattern | Example | Meaning & Output Rule |',
    '| --- | --- | --- |',
    '| Entity & ID Tags | `[[TAXPAYER]]`, `[[SPOUSE]]`, `[[EMPLOYER_1]]`, `[[SSN_TAXPAYER]]`, `[[NIR_TAXPAYER]]`, `[[IBAN_BANK_1]]` | Copy **verbatim** (exact uppercase & double brackets). Same tag = same entity across all documents. Never guess real values. |',
    `| Generalized Attributes | \`[age at 31 Dec ${opts.taxYear}: 41]\`, \`[state: MA]\`, \`[département: 75]\`, \`[country: FR]\` | Use for tax eligibility rules. If an output cell asks for a DOB or full address, write the \`[[DOB_...]]\` or \`[[ADDRESS_...]]\` tag, **not** the age or state. |`,
    '| Source Citations | `[DOC-1]`, `[DOC-2]`, … | Short IDs for each source document (original filenames are omitted). Cite `[DOC-n]` + box/line for every figure used. |',
    `| Monetary Amounts | ${
      opts.amountsRounded ? '`$128,400`, `52 400 EUR`' : '`$128,400.00`, `52 400,00 EUR`'
    } | ${
      opts.amountsRounded
        ? 'Rounded to the nearest 100 for general tax analysis.'
        : 'Exact figures, filing statuses, and tax box codes as extracted from the source forms.'
    } |`,
  ];

  if (opts.hasLeadSheet) {
    lines.push(
      '',
      '## Lead Sheet Rules',
      '1. Fill only input cells from the anonymized documents; keep all existing sheet names, row/column order, template formulas, and `[[TAGS]]` intact.',
      '2. Express combined or FX-converted inputs as Excel formulas (e.g. `=85000+43400`), and cite `[DOC-n]` + box/line in the `Reference` column or cell notes.',
      '3. Record any assumptions or missing items in a `Notes` sheet/section and return the completed `.xlsx` file.',
    );
  }

  if (opts.salyCarryoverMarkdown?.trim()) {
    lines.push('', opts.salyCarryoverMarkdown.trim());
  }

  return lines.join('\n');
}
