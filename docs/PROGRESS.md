# letax — Core App Build Progress Report

Last updated: 2026-11-24

## 1. Summary & Verification Status

The `letax` core local-only web application has been implemented across milestones **M0, M1, M2, M3, M5 (with M4 classifier/structured field extraction), M5a, and M5b** using **Vite + TypeScript + Svelte 5** and only the existing open-source dependencies in `package.json`, with zero network calls during build or test execution.

| Gate | Command | Result |
|---|---|---|
| Type & Svelte 5 Check | `npm run check` (`svelte-check --tsconfig ./tsconfig.json`) | **0 errors, 0 warnings** |
| Unit & Integration Suite | `npm test` (`vitest run`) | **7 test files, 28 tests passing** |
| Production Static Build + URL/CSP Gate | `npm run build` (`vite build && node scripts/check-no-external-urls.mjs dist`) | **Passed (0 disallowed external URLs, strict `<meta>` CSP verified)** |
| Public-Only Source Audit | Verified zero internal registry or proxy references anywhere in repo | **Clean (0 matches)** |

---

## 2. What Is Completed

### M0 — App Skeleton, Strict Local-Only Enforcement & GH Pages Workflow
- **Strict Content-Security-Policy (`index.html` & `vite.config.ts`):** Enforces `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'`.
- **Vendor Asset Bundler (`scripts/copy-vendor-assets.mjs`):** Copies `pdfjs-dist` worker, CMaps, and standard fonts plus `tesseract.js` worker and `tesseract.js-core` LSTM WASM binaries into `public/vendor/` at build time, while **stripping third-party CDN fallback URLs** (`cdn.jsdelivr.net`, `tessdata.projectnaptha.com`, `unpkg.com`) from bundled vendor scripts so runtime network fallbacks cannot occur.
- **External-URL & CSP Build Gate (`scripts/check-no-external-urls.mjs`):** Walks all text/JS/HTML/CSS assets in `dist/`, validates `<meta http-equiv="Content-Security-Policy">`, rejects any CDN/analytics/external URLs, and runs automatically on every `npm run build`.
- **Offline Service Worker & Worker RPC:** Same-origin service worker (`public/sw.js`), runtime CSP/offline/shared-origin detector (`src/app/offline.ts` — including `*.github.io` shared-origin warning), Comlink worker setup (`src/workers/pipeline.worker.ts`, `src/workers/client.ts`), and GitHub Pages workflow (`.github/workflows/deploy.yml`).

### M1 — PDF, AcroForm, & Image Ingest + Offline-Tolerant OCR Path
- **PDF & AcroForm Extraction (`src/ingest/pdf.ts`):** Extracts native PDF text with top-left PDF-point bounding boxes, reading-order line/column reconstruction (`src/core/units.ts`), **fillable AcroForm Widget values & labels** (`page.getAnnotations` + `doc.getFieldObjects`), defensive `Uint8Array` cloning (so PDF.js workers never detach the caller's in-memory buffer), and password-protected PDF detection (`PdfPasswordRequiredError`).
- **Visibility Filter:** Excludes zero-size/microscopic (`< 1pt`), hidden-widget, and off-page clipped text, plus PDF metadata and attachments.
- **Image Ingest & OCR Reconciliation (`src/ingest/image.ts`, `src/ocr/tesseract.ts`, `src/ocr/reconcile.ts`):** Pure-TS PNG/JPEG header dimension parser, IoU-based native ↔ OCR word reconciliation (native wins on overlap, OCR-only regions appended), and `TesseractOcrEngine` wired to `./vendor/tesseract*` that probes local `./vendor/tessdata/*.traineddata.gz` first and gracefully falls back with a clear non-blocking warning when language files are not yet installed.

### M2 — US & FR Detection Ensemble, Context, Amount Filter, & Propagation
- **Checksum Validators (`src/detect/rules/checksums.ts`):** Luhn, IBAN (country length + mod-97), US ABA routing (3-7-1 weighted checksum + Fed prefix), US SSN (SSA rules + reserved synthetic `987-65-432x`), US ITIN, US EIN (valid IRS campus prefixes), FR NIR (15-digit mod-97 + Corsica `2A`/`2B` + 13-digit labeled body), FR numéro fiscal SPI, FR SIREN, FR SIRET (incl. La Poste sum-mod-5 rule), FR intra-community VAT, and OCR digit confusable normalizer (`O→0`, `I/l/|→1`, `S→5`, `B→8`).
- **Recognizers (`src/detect/rules/core.ts`, `us.ts`, `fr.ts`):** Email, URL, IPv4, IBAN, contextual BIC/SWIFT, payment cards, `libphonenumber-js` US/FR phone numbers, contextual DOB dates (numeric & English/French month names), masked SSNs (`XXX-XX-1234`), PTIN, US bank accounts, IRS notices (`CP2000`, `LTR`), US street addresses + `City, ST ZIP(+4)`, FR `référence de l'avis`, `numéro d'accès en ligne`, FR street addresses, and 5-digit `code postal + commune` (mainland, Corsica, and DOM `971..976`).
- **Context & Heuristics (`src/detect/context/labels.ts`):** US/FR inline `Label: Value` rules, AcroForm/spreadsheet `unit.context` rules, civility + capitalized name recognizer, and page-1 letter-window recipient address-block heuristic.
- **Amount Classifier (`src/detect/amounts.ts`):** Preserves `$` / `€` / `USD` / `EUR` monetary figures and standalone tax years (`2015–2035`), while enforcing **hard ID priority** on every conflict (`DESIGN.md` §5.8).
- **Cross-Document Propagation (`src/detect/propagate.ts`, `src/detect/ensemble.ts`):** Propagates full names, `LAST, FIRST` inversions, surname tokens, compact/spaced/masked IDs, Vault seeds, and bounded Levenshtein-distance-1 OCR matches across all units in a session.

### M3 — Interactive Review UI & Entity Role Manager
- **Workbench UI (`src/App.svelte`, `src/app/state.svelte.ts`):** Drag-and-drop PDF/scan loader, encrypted-PDF password prompt, one-click **Synthetic Demo Packet** (`src/ingest/synthetic-demo.ts` generating synthetic US W-2, fillable US Form 1040, and FR Avis d'imposition in memory via `pdf-lib`), keyboard review shortcuts (`j`/`k`, `n`/`p`, `a`, `r`), and one-click **Clear Session** memory wipe.
- **Canvas Viewer & Overlays (`PageViewer.svelte`, `DetectionPanel.svelte`):** Zoomable PDF/image viewer, debug token-box overlay toggle, color-coded PII boxes, click-to-toggle accept/ignore, drag-to-draw manual redaction rectangles (`manual:box` / `manual:region`), bulk accept/ignore by item/value/type, and `Search → Redact All`.
- **Entity Grouping & Roles (`EntityPanel.svelte`, `src/anonymize/entities.ts`):** Cross-document entity clustering, role inference & manual reassignment (`TAXPAYER`, `SPOUSE`, `DEPENDENT`, `EMPLOYER`, `PREPARER`, `BANK`, `PAYER`, `OTHER`), entity merge, and item split.

### M5 (+ M4 Classifier) — Anonymized LLM Export, Generalizers, Gate, & Re-identification
- **Generalizers (`src/anonymize/generalizers.ts`):** `DOB → [[DOB_...]] [age at 31 Dec YYYY: NN]`, `ADDRESS → [[ADDRESS_...]] [state: XX]` / `[département: NN]`, `IBAN → [[IBAN_...]] [country: XX]`, adjacent civility stripping (`M.`, `Mme`, `Mr.`, `Mrs.`, `né(e) le`), and optional amount rounding to nearest `100`.
- **Structured Export & Prompt Wrapper (`src/structure/builder.ts`, `src/anonymize/exporter.ts`, `src/anonymize/prompt.ts`, `ExportPanel.svelte`):** Classifies US/FR tax forms, extracts structured fields + AcroForm fields, generates editable `PROMPT.md` instructions, and exports highlighted `Markdown`, `JSON`, and `Plain Text` gated behind preview confirmation and the outbound verification gate.
- **Outbound Text Verification Gate (`src/verify/text-gate.ts`):** Scans exported text/JSON for any accepted PII string/variant (`>= 4` chars) and re-runs the detector ensemble on sentinel-masked output to block residual leaks.
- **Fuzzy Paste-Back Re-identification (`src/anonymize/reidentify.ts`, `ReidentifyPanel.svelte`):** Restores exact `[[TAXPAYER]]` tags as well as LLM-mutated `[Taxpayer]`, `[[SSN TAXPAYER]]`, and bare `IBAN_BANK_1` tokens, while flagging hallucinated `unknownTags` (`[[DEPENDENT_SSN_9]]`).

### M5a — Local PII Vault (`DESIGN.md` §6C)
- **Dexie + Argon2id + AES-GCM (`src/vault/crypto.ts`, `src/vault/db.ts`, `src/vault/service.ts`, `VaultPanel.svelte`):**
  - Derives a non-extractable 256-bit WebCrypto `AES-GCM` session key from passphrase via `hash-wasm` `argon2id`; encrypts entity names and PII item payloads at rest in IndexedDB (with optional unencrypted convenience mode + warning).
  - Multi-preparer support: records `preparerName` (`createdBy`, `updatedBy`, `recordedBy`, `performedBy`) on clients, PII items, exports, and re-identifications.
  - Seeds detection on future sessions for stable cross-year `[[TAGS]]`, checks **cross-client misfiled documents** (`checkCrossClientLeaks`), exports/imports always-encrypted `.letaxvault` backups, and supports GDPR per-client erasure and full vault wipe.

### M5b — XLSX Lead Sheet Round-Trip & Bundle Builder (`DESIGN.md` §6B)
- **XLSX Ingest, Sanitizer, & Surgical XML Patcher (`src/xlsx/leadsheet.ts`, `src/xlsx/xml-utils.ts`):**
  - Extracts worksheet cells with row/column header context, comments, headers/footers, and defined names via `JSZip`.
  - Blanks `docProps/core.xml` and `docProps/app.xml`, anonymizes comment `<author>` and `<text>`, strips `<rPh>` phonetic runs, removes `xl/externalLinks/*`, `customXml/*`, `pivotCache/*`, and `embeddings/*` (cleaning `.rels` and `[Content_Types].xml`), rejects `.xlsm` VBA macros by default (or strips `xl/vbaProject.bin` when opted in), preserves `<f>` formulas and styles, and runs `verifyAnonymizedXlsx` across every XML/rels entry in the output archive.
- **Inbound Lead Sheet Re-identification (`src/xlsx/reidentify-xlsx.ts`, `LeadSheetPanel.svelte`):**
  - **Patch Mode:** Normalizes split `<r>` rich-text runs, restores `[[TAGS]]` (including fuzzy mutations), enforces text cell types (`t="s"` / `t="inlineStr"`) so leading zeros (`02138`) survive in Excel, and computes a cell-by-cell diff against the original workbook.
  - **Merge-into-Original Mode:** Accepts `.xlsx`, `.csv` (`papaparse`), or pasted Markdown tables, injects only non-formula values into a clone of the original workbook, **blocks & flags attempted formula overwrites**, and preserves 100% of original workbook styles and formulas.
- **Bundle Builder (`src/bundle/builder.ts`):** Produces loose files (`leadsheet_anon.xlsx`, `documents.md`, `PROMPT.md`), single-file `bundle.md` fallback, and `letax_bundle.zip`.

---

## 3. Network Operations Status

1. **Tesseract Offline Language Data (`eng` + `fra`) — COMPLETED:**
   - Downloaded `eng.traineddata.gz` (1.9 MB) and `fra.traineddata.gz` (595 KB) from `naptha/tessdata` (`4.0.0_fast`, Apache-2.0) into `public/vendor/tessdata/` (git-ignored) and verified `npm run build` copies them into `dist/vendor/tessdata/` cleanly.
2. **External Public Benchmark Corpus (`fixtures/external/`, git-ignored) — COMPLETED:**
   - Downloaded into `fixtures/external/us/`:
     - IRS blank fillable forms: `f1040.pdf`, `fw2.pdf`, `f1099nec.pdf`, `f1099int.pdf`
     - IRS MeF ATS Form 1040 fictitious test scenarios: `1040-mef-ats-scenario-2-10082024.pdf`, `1040-mef-ats-scenario-4-08142024.pdf`
     - CC0 synthetic W-2 test split from Hugging Face (`singhsays/fake-w2-us-tax-form-dataset`): `fake-w2-test.parquet` (15 MB)
   - Downloaded into `fixtures/external/fr/`:
     - Official French Cerfa `2042` blank PDFs from `impots.gouv.fr`: `cerfa_2042_2025.pdf` (878 KB), `cerfa_2042_2026.pdf` (720 KB)
3. **Playwright Browser Binary & Offline E2E Test — CONFIGURED (SANDBOX BLOCKED IN AGENT):**
   - `playwright.config.ts` and `tests/e2e/offline.spec.ts` are added, and `chromium-1255` + `chromium_headless_shell-1255` are installed in `~/Library/Caches/ms-playwright/`.
   - **Note:** Launching Chromium inside the agent's macOS seatbelt sandbox is killed with `SIGKILL`. Run `npm run test:e2e` directly in your terminal (with Node `>=20`, e.g. `nvm use 26`) to execute the headless E2E check.
4. **M7 Browser ML NER Weights (Future Milestone):**
   - Int8 ONNX weights for GLiNER multi-PII / CamemBERT-NER once `transformers.js` / `onnxruntime-web` are added in M7.

---

## 4. What Is Stubbed / Deferred & Known Gaps

1. **Free-text recall without ML NER (M7):** Structured/labeled fields, IDs with checksums, civility-prefixed names, page-1 letter-window names, Vault-seeded names, and propagated variants are all caught deterministically today. Unusual names appearing only in unlabeled free-text paragraphs without a Vault seed currently rely on human review (`+ Draw Box` / `Search → Redact All`) until M7 adds local ONNX NER.
2. **White-on-white vector text without OCR traineddata:** Off-page clipped text, hidden form widgets, and microscopic (`< 1pt`) prompt-injection text are filtered out directly during PDF ingestion. Detecting normal-sized white-on-white vector text inside page bounds relies on native ↔ OCR reconciliation once `eng.traineddata.gz` / `fra.traineddata.gz` are placed in `public/vendor/tessdata/`.
3. **Coordinate-mapped JSON Form Templates (M4) & Lead Sheet Template Editor (§6B.4):** Currently `src/structure/builder.ts` classifies US/FR form types and extracts `Box`/`Line`/Cerfa `key: value` pairs + AcroForm fields automatically. Label-anchored lead-sheet cell templates (`input` / `pii` / `locked`) and company-specific `PROMPT.md` policies are ready to be tailored once anonymized `examples/` (`leadsheet_empty.xlsx` + `leadsheet_filled.xlsx` + `docs/`) are provided.
4. **Secondary Raster-Redacted PDF Output (M9) & QR/2D-Doc Scanner (`zxing-wasm`, M6):** Deferred per milestone ordering since LLM text + XLSX round-trip is the primary workflow.
5. **GitHub Pages Shared Origin Caveat:** Deployed under `<user>.github.io/letax/`, IndexedDB is shared across same-account Pages repos; the UI detects `*.github.io` and warns users to keep Vault passphrase encryption enabled or use a dedicated custom subdomain.

---

## 5. Recommended Next Steps

1. Place `eng.traineddata.gz` and `fra.traineddata.gz` into `public/vendor/tessdata/` on a public machine and test scanned tax notices end to end in Chrome (`npm run dev`).
2. Drop 2–3 anonymized sample cases into `examples/` (git-ignored) so we can derive your company-specific `PROMPT.md` filling rules and optional yearly `leadsheet_template_<year>.json` cell-role checklist.
3. Hands-on test uploading loose `leadsheet_anon.xlsx` + `documents.md` + `PROMPT.md` to ChatGPT and Gemini to compare Patch Mode vs. Merge-into-Original Mode on real LLM outputs.
4. Proceed to M6/M7 (scan preprocessing, `zxing-wasm` 2D-Doc barcode redaction, and background-cached int8 NER model) and M9 (raster-burned PDF export) as needed.
