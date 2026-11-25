# letax — Implementation Plan

See [DESIGN.md](./DESIGN.md) for architectural reasoning, [PROGRESS.md](./PROGRESS.md) for the build report, [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md) for the built-in Excel formula engine coverage, and [FUTURE_IDEAS.md](./FUTURE_IDEAS.md) for longer-term product ideas.

The primary workflow is a **4-step tax preparer journey** that turns a client's `.xlsx` lead sheet and US/FR source documents into an **anonymized, LLM-ready bundle**, verifies/cross-checks LLM outputs locally, and restores real PII + source filenames into `leadsheet_final.xlsx`.

### Milestone Priority Order
1. **Completed Foundation:** `M0` → `M1` → `M2` → `M3` → `M5` → `M5a` → `M5b`
2. **Immediate Active Priorities (Core Preparer Workflow & Safeguards):**
   - **`M5c`** — Audit `[DOC-n]` citations, formula-capable Merge Mode, built-in MIT formula evaluator, FX & tax-year sanity guard, and Step 4 verification + ChatGPT-vs-Gemini compare UI
   - **`M5d`** — Unified 4-Step Preparer Journey UI & unified PDF + XLSX PII/entity review
   - **`M5e`** — Prior-Year ("SALY" — Same As Last Year) Rollover & Missing-Doc Radar
3. **Recall & Scan Hardening:** `M7` (ML NER) + `M8` (Name gazetteers & context) → `M6` (Scan deskew/binarization & `zxing-wasm` 2D-Doc QR exclusion) → `M10` (CI benchmarks & adversarial suite)
4. **Secondary / Optional:** `M9` (Visual redacted PDF output) and `M4` (Optional static coordinate JSON form templates — demoted since structured `documents.md` + AcroForms already serve frontier LLMs well).

---

## Completed Foundation

### M0 — Skeleton, local-only guarantees, fixtures
- [x] Vite + TS + Svelte app, Vitest, Playwright config/dependency.
- [x] Strict CSP via meta tag and dev-server headers; CI/build check (`scripts/check-no-external-urls.mjs`) that fails on any external URL in the bundle; GitHub Pages deploy workflow (`.github/workflows/deploy.yml`).
- [x] Worker infrastructure with Comlink (`src/workers/pipeline.worker.ts`, `src/workers/client.ts`) and build-time vendor bundler (`scripts/copy-vendor-assets.mjs`).
- [x] PWA service worker (`public/sw.js`) same-origin cache + offline/CSP status indicator (`src/app/offline.ts`).
- [x] Playwright test (`tests/e2e/offline.spec.ts`): loads the app, pre-caches vendor assets via SW, goes offline, runs the 3-PDF demo + export + re-identification pipeline, and asserts zero external network requests.
- [x] External public fixtures downloaded into `fixtures/external/` (git-ignored): IRS blank fillable forms, 2 IRS 1040 MeF ATS scenarios, French blank Cerfa `2042` (`2025` & `2026`), and CC0 `fake-w2` (`fake-w2-test.parquet`).
- [x] In-browser synthetic generator v0 (`src/ingest/synthetic-demo.ts`, `src/xlsx/synthetic-leadsheet.ts`): synthetic US W-2, fillable US Form 1040 AcroForm, FR Avis d'imposition, and `.xlsx` lead sheet using reserved fictitious IDs.

### M1 — Ingest & extraction
- [x] Drag-and-drop for PDF and images; handle password-protected PDFs (`PdfPasswordRequiredError` + UI unlock prompt).
- [x] PDF.js page rendering into an interactive page viewer (`PageViewer.svelte`, zoom & page navigation).
- [x] Native text extraction → `Token[]` with glyph-accurate boxes; reading-order builder; char-offset → token map (`src/ingest/pdf.ts`, `src/core/units.ts`).
- [x] **AcroForm field values** → tokens placed at widget positions (`getFieldObjects` / Widget annotations).
- [x] Visible-only filter: drop microscopic/zero-size, hidden-widget, and off-page clipped text; exclude metadata and attachments.
- [x] Debug overlay showing token boxes.

### M2 — Rule-based detection
- [x] `Detector` interface: `(unit: TextUnit) => Match[]` (`src/detect/detector.ts`).
- [x] Core recognizers: email, phone (`libphonenumber-js` + US/FR fallbacks), IBAN (exact country length + mod-97), BIC, credit card (Luhn), DOB dates, URLs, IPs (`src/detect/rules/core.ts`).
- [x] US locale pack: SSN (including reserved synthetic & masked forms), ITIN, EIN, PTIN, ABA routing, bank account, ZIP+4, street/state/address patterns; label lexicon for 1040, W-2, and 1099 boxes (`src/detect/rules/us.ts`).
- [x] FR locale pack: NIR (+mod-97 key & Corsica 2A/2B), numéro fiscal SPI, référence de l'avis, SIREN/SIRET (incl. La Poste), FR TVA, FR IBAN/RIB, code postal (incl. DOM 97x); label lexicon for avis d'imposition, 2042, and bulletin de paie (`src/detect/rules/fr.ts`).
- [x] Amount classifier (keep-visible): currency formats for US and FR plus amount/year context; ID matches always win conflicts (`src/detect/amounts.ts`).
- [x] Document reference numbers (`CP2000`/`LTR`, référence de l'avis, numéro d'accès en ligne) treated as IDs.
- [x] OCR-tolerant normalization; unit tests with valid and invalid checksum cases (`tests/unit/m2-detect.test.ts`).

### M3 — Review UI
- [x] Overlays colored by type; side panel listing detections with filters (`PageViewer.svelte`, `DetectionPanel.svelte`).
- [x] Accept/reject per item, per value, per type; manual box drawing on canvas; search → redact all (`src/app/review-ops.ts`).
- [x] **Entity panel:** merge or split entities, assign roles (Taxpayer, Spouse, Dependent n, Employer n, Preparer, Bank n, Payer n) (`EntityPanel.svelte`, `src/anonymize/entities.ts`).
- [x] Keyboard-driven review (`j`/`k`, `n`/`p`, `a`, `r`); "Clear session" button.

### M5 — Pseudonymization & LLM export (MVP)
- [x] Tag generator (`[[ROLE]]`, `[[TYPE_ROLE_n]]`), consistent across documents in a session (`src/anonymize/entities.ts`, `src/anonymize/exporter.ts`).
- [x] Generalizers: DOB → age at end of tax year; address → US state / FR département; ZIP dropped in prose (preserved as reversible tag in XLSX cells); IBAN → tag + country; civility dropped (`src/anonymize/generalizers.ts`).
- [x] Optional amount rounding ("general advice" mode) & editable prompt preamble (`src/anonymize/prompt.ts`).
- [x] Output formats: Markdown (default), JSON, plain text (`ExportPanel.svelte`).
- [x] Verification gate on text: no PII strings or variants present, residual re-detection pass (`src/verify/text-gate.ts`).
- [x] Final preview with replacements highlighted + counts by type; copy/download gated on verification pass.
- [x] **Plain-text re-identification:** paste LLM answer → tags restored with fuzzy tag tolerance (`src/anonymize/reidentify.ts`, `ReidentifyPanel.svelte`).

### M5a — Local PII vault (DESIGN §6C)
- [x] Dexie schema: clients, entities, PII items (with variants and sources), exports, re-identifications (`src/vault/db.ts`).
- [x] Encryption at rest: Argon2id (`hash-wasm`) → AES-GCM; non-extractable session `CryptoKey`; optional no-passphrase mode with warning (`src/vault/crypto.ts`, `src/vault/service.ts`).
- [x] Client picker; vault browser; preparer username recorded across items and logs (`VaultPanel.svelte`).
- [x] Detection seeding from vault (exact + variants + fuzzy) and cross-client misfile guard.
- [x] SHA-256 export & re-identification audit log; `.letaxvault` encrypted export/import; `navigator.storage.persist()`; GDPR delete client / wipe vault.

### M5b — Lead sheet round-trip foundation (DESIGN §6B)
- [x] XLSX ingest via JSZip: enumerate parts; extract cell text with row/column header context; feed into detection (`src/xlsx/leadsheet.ts`).
- [x] XLSX sanitizer: blank `docProps/core.xml` & `app.xml`; anonymize comments and authors; strip `<rPh>` phonetic runs; scan headers/footers & defined names; remove external links, pivot caches, custom XML, and embedded objects; reject or strip VBA (`xl/vbaProject.bin`); outbound XML verification gate across all archive parts.
- [x] Surgical XML patcher (shared and inline strings, rich-text-run normalization, XML escaping).
- [x] Bundle builder: `leadsheet_anon.xlsx`, `documents.md`, `PROMPT.md`, single-file `bundle.md` fallback, and `.zip` archive (`src/bundle/builder.ts`).
- [x] Re-ident import: XLSX surgical Patch mode, Merge-into-original mode (protecting original formulas & styles), and CSV/Markdown table import (`src/xlsx/reidentify-xlsx.ts`).
- [x] Type preservation (`t="s"` / `t="inlineStr"` text enforcement so leading zeros like `02138` survive); cell-level diff vs. original.

---

## Immediate Active Milestones

### M5c — Audit References, Formula Merging, FX/Year Guards, & Step 4 Verification (DESIGN §6B.2–6B.7)
- [x] **Lightweight internal MIT formula evaluator** (`src/xlsx/formula-eval.ts`, OOXML `<f t="shared">` expansion in `src/xlsx/xml-utils.ts`, tests in `tests/unit/formula-eval.test.ts`, coverage documented in [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md)) — evaluates `+ - * / ^ % &`, comparisons, `SUM`, `SUMIF`, `COUNT`, `COUNTA`, `COUNTIF`, `ROUND`/`ROUNDUP`/`ROUNDDOWN`, `INT`, `ABS`, `MIN`/`MAX`/`AVERAGE`, short-circuit `IF`/`IFS`/`IFERROR`/`AND`/`OR`/`NOT`, Excel 1900 `DATE`/`YEAR`/`MONTH`/`DAY`, and cross-sheet `'Sheet'!A1:B10` refs with zero GPL contamination.
- [ ] **Citable `[DOC-1]`, `[DOC-2]`, … document IDs** in `documents.md` + updated `PROMPT.md` instructing the LLM to write Excel formulas (`=85000+43400`, `=B12*'2025 Cheatsheet'!$D$5`) in input cells and cite `[DOC-n]` + box/line in `Reference` columns or cell notes.
- [ ] **Local `[DOC-n] → original filename` restoration** in Step 5 across `Reference` cells and cell comments/notes so reviewers see real filenames (`2025_W2_Dupont.pdf`) that were never sent to the LLM.
- [ ] **Formula-capable Merge Mode:** accept new `<f>` / `=...` formulas in empty/input cells while keeping existing template formulas locked; reject external workbook links or unsafe functions (`WEBSERVICE`, `HYPERLINK` URLs); set `<calcPr fullCalcOnLoad="1"/>` in `xl/workbook.xml`.
- [ ] **Built-In FX Rate & Tax-Year Sanity Guard:**
  - Flag EUR ↔ USD cells where an LLM hardcoded an exchange-rate literal instead of referencing the workbook's `Cheatsheet` / `Input Sheet` FX cells, or wrote raw `€` amounts into `USD` columns (and vice versa) without conversion.
  - Detect and warn when source documents in `documents.md` carry a different tax year (e.g. a stray `2024` W-2 or *avis* mixed into a `2025` filing packet) or when LLM formulas reference a prior year's cheatsheet tab (`'2024 Cheatsheet'` inside a `2025` return).
- [ ] **Step 4 verification suite & Two-Model Compare UI:**
  - Number & formula-operand grounding (`inspectFormula`) tracing literals back to cited `[DOC-n]` (or any doc) in `documents.md`.
  - Taxpayer vs. Spouse (`Declarant 1` / `Declarant 2` and `"T"` / `"S"`) column/row swap check.
  - Generalized-value check (`age` / `state` mistakenly written into `DOB` / full-address cells instead of `[[DOB_...]]` / `[[ADDRESS_...]]`) + `#REF!`/`#VALUE!`/`#NAME?`/`#DIV/0!` scan.
  - **Two-model compare & exception review UI** (ChatGPT Model A vs. Gemini Model B): normalize `.xlsx`/`.csv`/Markdown outputs against the original workbook using `WorkbookFormulaEvaluator`; bucket into **Agreed** / **Conflicts** / **One-Sided** (defaulting to Exceptions First); show row/column labels, formulas + evaluated totals, resolved `[DOC-n]` filenames, and grounding/FX status; support **Use A** / **Use B** / inline **Edit** + side-by-side `Notes` drawer before exporting one merged `leadsheet_final.xlsx`.

### M5d — Unified 4-Step Preparer Journey & Unified PDF + XLSX Review
- [ ] **Reframe primary UI around the linear 4-Step Preparer Journey** (replacing the 6 disconnected capability tabs):
  1. **Client & Files:** Pick Vault client + preparer name, and drop source PDFs/scans, current `leadsheet.xlsx`, and optional prior-year lead sheet in **one unified intake dropzone**.
  2. **Review PII & Entities:** Inspect detections and assign entity roles across *both* documents and lead-sheet cells in one place.
  3. **Export LLM Bundle:** Preview replacements, pass the text + XML verification gates, and download `leadsheet_anon.xlsx` + `documents.md` + `PROMPT.md` (loose files or `.zip`).
  4. **Verify, Compare & Restore:** Drop filled LLM output(s) (single model or ChatGPT + Gemini), review grounding/FX/SALY checks and resolve conflicts, and download `leadsheet_final.xlsx`.
  - Keep standalone **Plain-Text Q&A Export / Re-identify** accessible as a secondary utility drawer/mode rather than two top-level tabs.
- [ ] **Unify PDF/image and `.xlsx` detections in one session graph:**
  - Feed `ingestLeadSheetXlsx` units directly into the main `session` detection & entity state (`src/app/state.svelte.ts`) alongside PDFs and scans.
  - Display a spreadsheet cell review view in Step 2 so preparers can inspect, accept/reject, or re-tag lead-sheet cell detections (`Sheet!Cell` + row/col headers), and ensure merging entities or assigning roles (`[[TAXPAYER]]`, `[[EMPLOYER_1]]`, etc.) updates both the workbook and all PDFs simultaneously.
- [ ] Optional lead-sheet template definition helper (auto-derive `input` / `pii` / `formula` cell roles by diffing blank vs. filled workbooks, anchored by `{sheet, rowLabel, colLabel}`).

### M5e — Prior-Year ("SALY" — Same As Last Year) Rollover & Missing-Doc Radar
- [ ] **Prior-year comparison intake:** Allow loading last year's filled lead sheet (`leadsheet_prior_year.xlsx`) and/or reading prior-year client entities & income/account sources from the local PII Vault.
- [ ] **Automated Missing-Document & Rollover Radar:**
  - Extract recurring tax items from the prior-year workbook / Vault: employers (`W-2` / *bulletin de paie*), payers (`1099-INT`/`DIV`/`NEC`/`R`), rental properties (`Schedule E` / `2044`), PFIC holdings, and foreign bank accounts (`FBAR` / `Form 8938` / `Cerfa 3916`).
  - Cross-check against the current year's ingested documents and surface a **SALY Missing-Doc Checklist** in Step 2/3 (e.g. *"Present in 2024 but no 2025 document found for `[[EMPLOYER_2]]` or `[[BANK_3]]` — confirm with client?"*).
  - Include anonymized SALY carryover context in `PROMPT.md` (when enabled) and verify `"Confirmed with Client SALY?"` flags during Step 4 audit.

---

## Subsequent Recall, Scan, & Hardening Milestones

### M7 — ML NER (Background Recall Boost)
- [ ] `transformers.js` + ONNX Runtime Web (WebGPU → WASM fallback) in `ner.worker`.
- [ ] GLiNER multi-PII (`int8`) with configurable label set; windowing and merging.
- [ ] Download tiers (DESIGN §12): **Lite on first load; Standard downloads in the background and switches on automatically once cached**; Max opt-in. Per-language loading.
- [ ] Spike: trim mDeBERTa/GLiNER vocabulary to EN+FR, re-quantize, measure size and recall.
- [ ] Evaluate CamemBERT-NER (FR) and an English NER model as second opinions; document licenses in `THIRD_PARTY_LICENSES.md`.

### M8 — Context, Gazetteers & Propagation
- [x] Layout-aware inline label → value linking, form/cell context linking, civility name patterns, and page-1 letter-window address-block heuristic (`src/detect/context/labels.ts`).
- [x] Document-wide and cross-document propagation (exact, normalized, name variants, masked last-4 IDs, bounded OCR Levenshtein fuzzy match) (`src/detect/propagate.ts`).
- [x] Entity resolution across documents (canonical name tokens + shared SSN/NIR/EIN) → shared tags (`src/anonymize/entities.ts`).
- [ ] Full compressed US + FR first/last name gazetteer boost (for unstructured client letters, emails, and French *notaire* statements).
- [ ] Paranoid mode (redact everything except labels, amounts, and years).

### M6 — Scan Cleanup & 2D-Doc Barcodes
- [x] Tesseract.js local integration (`src/ocr/tesseract.ts`) with CDN URLs stripped at build time and self-hosted `eng.traineddata.gz` + `fra.traineddata.gz` in `public/vendor/tessdata/`.
- [x] Native ↔ OCR reconciliation by IoU (`src/ocr/reconcile.ts`).
- [ ] Multi-worker OCR pool + scan preprocessing (grayscale, binarize, deskew).
- [ ] Barcode/QR detection (`zxing-wasm`) → flag and exclude French `2D-Doc` / QR regions containing encoded taxpayer identity & revenue strings.
- [ ] Benchmark on Kaggle `fake-w2` noisy set + Augraphy-scanned fixtures; decide whether PaddleOCR-ONNX is needed.

### M10 — Evaluation & Hardening
- [ ] FR synthetic generator: HTML/Typst templates for avis d'imposition, 2042, bulletin de paie, RIB, and fake 2D-Doc regions.
- [ ] Adversarial test suite (hidden text, prompt injection, form value ≠ appearance, rotated pages, multi-document packets, malformed LLM `.xlsx` formulas).
- [ ] CI eval: per-type recall/precision, leak count (`0` required), amount retention, tag consistency, and Step 4 verification accuracy; fail on regressions.
- [ ] Performance budget (50 pages < 2 min on mid-range laptop), memory caps, security review, dependency audit, reproducible build hashes.

---

## Secondary / Optional Milestones

### M9 — Secondary Output: Visual Redacted PDF
- [ ] Rasterize → burn padded opaque boxes (labels optional, box-width normalization) → `pdf-lib` rebuild with image pages and stripped metadata.
- [ ] Optional OCR text layer built from redacted bitmaps + 4-stage PDF verification gate.

### M4 — Static Coordinate Form Templates *(Optional / Deferred)*
- [x] Document type classifier (US W-2, 1040, 1099, 1098; FR Avis d'imposition, 2042, Bulletin de paie, RIB; generic fallback) + heuristic `Box`/`Line`/Cerfa & AcroForm structured builder (`src/structure/builder.ts`).
- [ ] *(Optional — revisit only if specific forms need tighter extraction than `src/structure/builder.ts`)* Static per-form region coordinate JSON templates (`templates/us/w2.json`, …).

---

## Future Ideas Backlog
See [FUTURE_IDEAS.md](./FUTURE_IDEAS.md) for parked enhancements (Multi-Doc "Shoebox PDF" Auto-Splitter, Embedded `_Letax_Audit` Worksheet in `leadsheet_final.xlsx`, Shareable `.letaxpack` Firm Configs, Optional Separate CLI Bundle Runner, Formula Evaluator Extensions, and Additional State/International Forms).
