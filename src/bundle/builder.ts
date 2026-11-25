import JSZip from 'jszip';
import type { AnonymizedExportBundle } from '../anonymize/exporter';
import type { AnonymizedLeadSheetResult } from '../xlsx/leadsheet';

export interface LlmBundleArtifacts {
  /** Loose files recommended for ChatGPT & Gemini uploads (DESIGN.md §6B.5). */
  leadsheetAnonXlsx?: Uint8Array;
  documentsMd: string;
  promptMd: string;
  /** Single-file concatenated Markdown fallback (includes sheet tables + docs + prompt). */
  bundleMd: string;
  /** Optional ZIP archive bundling leadsheet_anon.xlsx + documents.md + PROMPT.md. */
  zipBytes: Uint8Array;
}

export async function buildLlmBundle(params: {
  docExport: AnonymizedExportBundle;
  leadSheet?: AnonymizedLeadSheetResult;
}): Promise<LlmBundleArtifacts> {
  const promptMd = params.docExport.preamble;
  const documentsMd = params.docExport.documentsOnlyMarkdown;

  const singleFileParts = [promptMd];
  if (params.leadSheet) {
    singleFileParts.push('---\n\n## Anonymized Lead Sheet (`leadsheet_anon.xlsx`)\n\n' + params.leadSheet.markdownTables);
  }
  if (documentsMd.trim()) {
    singleFileParts.push('---\n\n' + documentsMd);
  }
  const bundleMd = singleFileParts.join('\n\n');

  const zip = new JSZip();
  zip.file('PROMPT.md', promptMd);
  if (documentsMd.trim()) {
    zip.file('documents.md', documentsMd);
  }
  if (params.leadSheet) {
    zip.file('leadsheet_anon.xlsx', params.leadSheet.anonXlsxBytes);
  }
  zip.file('bundle.md', bundleMd);

  const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  return {
    leadsheetAnonXlsx: params.leadSheet?.anonXlsxBytes,
    documentsMd,
    promptMd,
    bundleMd,
    zipBytes,
  };
}
