# letax — Implementation Plan

See [DESIGN.md](./DESIGN.md) for architectural reasoning, [PROGRESS.md](./PROGRESS.md) for the build report, [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md) for the built-in Excel formula engine coverage, [FUTURE_IDEAS.md](./FUTURE_IDEAS.md) for longer-term product ideas, and [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) for open-source license compliance.

The primary workflow is a **4-step tax preparer journey** that turns a client's `.xlsx` lead sheet and US/FR source documents into an **anonymized, LLM-ready bundle**, verifies/cross-checks LLM outputs locally, and restores real PII + source filenames into `leadsheet_final.xlsx`.

---

## Completed Foundation & Core Preparer Workflow

### M0 — Skeleton, local-only guarantees, fixtures
- [x] Vite + TS + Svelte 5 app, Vitest, Playwright config/dependency.
- [x] Strict CSP via meta tag and dev-server headers; CI/build check (`scripts/check-no-external-urls.mjs`) that fails on any external URL in the bundle; GitHub Pages deploy workflow (`.github/workflows/deploy.yml`).
- [x] Worker infrastructure with Comlink (`src/workers/pipeline.worker.ts`, `src/workers/ner.worker.ts`, `src/workers/client.ts`) and build-time vendor bundler (`scripts/copy-vendor-assets.mjs`).
- [x] PWA service worker (`public/sw.js`) same-origin cache (disabled/self-healed in Vite dev mode, network-first HTML + precached vendor WASM in production) + offline/CSP status indicator (`src/app/offline.ts`).
- [x] Playwright offline E2E (`tests/e2e/offline.spec.ts`): loads the app, pre-caches vendor assets via SW, goes offline, runs the full 4-step workflow, and asserts zero external network requests.
- [x] External public fixtures downloaded into `fixtures/external/` (git-ignored) + in-browser US & French synthetic generators (`src/ingest/synthetic-demo.ts`, `src/ingest/synthetic-fr.ts`, `src/xlsx/synthetic-leadsheet.ts`).

### M1 — Ingest & extraction
- [x] Unified drag-and-drop for PDF, scanned images, and `.xlsx` lead sheets; password-protected PDF unlock prompt (`PdfPasswordRequiredError`).
- [x] PDF.js page rendering into an interactive viewer (`PageViewer.svelte`, zoom & page navigation).
- [x] Native text extraction → `Token[]` with glyph-accurate boxes; reading-order builder; char-offset → token map (`src/ingest/pdf.ts`, `src/core/units.ts`).
- [x] **AcroForm field values** → tokens placed at widget positions (`getFieldObjects` / Widget annotations).
- [x] Visible-only filter: drop microscopic/zero-size, hidden-widget, and off-page clipped text; exclude metadata and attachments.
- [x] Debug overlay showing token boxes.

### M2 — Rule-based detection
- [x] `Detector` interface (`src/detect/detector.ts`) + core recognizers: email, phone (`libphonenumber-js` + US/FR fallbacks), IBAN (country length + mod-97), BIC, credit card (Luhn), DOB dates, URLs, IPs (`src/detect/rules/core.ts`).
- [x] US locale pack: SSN (incl. reserved synthetic & masked forms), ITIN, EIN, PTIN, ABA routing, bank account, ZIP+4, street/state/address patterns, IRS notice refs (`src/detect/rules/us.ts`).
- [x] FR locale pack: NIR (+mod-97 key & Corsica 2A/2B), numéro fiscal SPI, référence de l'avis, SIREN/SIRET (incl. La Poste), FR TVA, FR IBAN/RIB, code postal (incl. DOM 97x) (`src/detect/rules/fr.ts`).
- [x] Amount classifier (keep-visible) with hard ID priority (`src/detect/amounts.ts`) + OCR-tolerant normalization (`tests/unit/m2-detect.test.ts`).

### M3 — Review UI
- [x] Overlays colored by type; side panel listing detections with filters (`PageViewer.svelte`, `DetectionPanel.svelte`).
- [x] Accept/reject per item, per value, per type; manual box drawing on canvas; search → redact all (`src/app/review-ops.ts`).
- [x] **Entity panel:** merge or split entities, assign roles (`EntityPanel.svelte`, `src/anonymize/entities.ts`).
- [x] Keyboard-driven review (`j`/`k`, `n`/`p`, `a`, `r`); "Clear session" button.

### M5 — Pseudonymization, Tabular Markdown Preview, & LLM Export
- [x] Tag generator (`[[ROLE]]`, `[[TYPE_ROLE_n]]`) consistent across documents and spreadsheets (`src/anonymize/entities.ts`, `src/anonymize/exporter.ts`).
- [x] Generalizers: DOB → age at end of tax year; address → US state / FR département; IBAN → tag + country; civility dropped; optional amount rounding (`src/anonymize/generalizers.ts`).
- [x] Tabular GFM Markdown exports (Packet Index, Anonymized Entities table, per-document Structured Fields table, layout-aligned page tables, and 2D spreadsheet grids) + safe `marked` preview with `Rendered` ↔ `Raw Markdown` toggle (`src/app/markdown.ts`, `MarkdownPreview.svelte`, `src/structure/builder.ts`).
- [x] Outbound text verification gate (`src/verify/text-gate.ts`) & fuzzy plain-text re-identification (`src/anonymize/reidentify.ts`, `ReidentifyPanel.svelte`).

### M5a — Local PII Vault (DESIGN §6C)
- [x] Dexie schema + Argon2id (`hash-wasm`) → non-extractable WebCrypto AES-GCM encryption at rest; optional unencrypted mode with warning (`src/vault/crypto.ts`, `src/vault/db.ts`, `src/vault/service.ts`, `VaultPanel.svelte`).
- [x] Client picker, preparer accountability across items/logs, vault detection seeding, cross-client misfile guard, SHA-256 audit logs, `.letaxvault` encrypted backup/import, and GDPR erase/wipe.

### M5b — Lead Sheet Round-Trip Foundation (DESIGN §6B)
- [x] XLSX ingest, metadata/comment/phonetic/externalLink sanitizer, VBA macro rejection/stripping, surgical XML patcher, outbound XML verification gate (`src/xlsx/leadsheet.ts`), and `.zip` / loose-file bundle builder (`src/bundle/builder.ts`).

### M5c — Audit References, Formula Merging, FX/Year Guards, & Step 4 Verification (DESIGN §6B.2–6B.7)
- [x] **Lightweight internal MIT formula evaluator** (`src/xlsx/formula-eval.ts`, OOXML `<f t="shared">` expansion in `src/xlsx/xml-utils.ts`, documented in [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md), tested against all 1,221 formulas in real 18-sheet lead sheet template).
- [x] **Citable `[DOC-1]`, `[DOC-2]`, … document IDs** in `documents.md` + `PROMPT.md` formula/citation rules (`src/anonymize/exporter.ts`, `src/anonymize/prompt.ts`).
- [x] **Local `[DOC-n] → original filename` restoration** across cells and comments (`restoreDocCitations` in `src/xlsx/reidentify-xlsx.ts`).
- [x] **Formula-capable Merge Mode:** accepts new safe `<f>` / `=...` formulas in input cells while keeping template formulas locked, blocks external workbook links and `WEBSERVICE`/`HYPERLINK`/DDE payloads (`validateSafeExcelFormula`), and sets `<calcPr fullCalcOnLoad="1"/>` (`src/xlsx/reidentify-xlsx.ts`).
- [x] **Built-In FX Rate & Tax-Year Sanity Guard** (`src/xlsx/step4-verify.ts`): flags hardcoded FX multipliers, raw EUR-in-USD / USD-in-EUR mismatches, wrong-year cheatsheet tab references, and wrong-year source documents (aware of French *Avis YYYY+1 sur les revenus de YYYY*).
- [x] **Step 4 Verification Suite & Two-Model Compare UI** (`src/xlsx/step4-verify.ts`, `src/xlsx/two-model-compare.ts`, `VerifyRestorePanel.svelte`, `tests/unit/m5c-step4.test.ts`).

### M5d — Unified 4-Step Preparer Journey & Unified PDF + XLSX Review
- [x] **Linear 4-Step Preparer UI** (`App.svelte`, `IntakePanel.svelte`, `PageViewer.svelte`, `ExportPanel.svelte`, `VerifyRestorePanel.svelte`), keeping `Text Q&A` and `Vault` as secondary utility views.
- [x] **Unified PDF/image + `.xlsx` session detection & entity graph** (`src/app/state.svelte.ts`) with interactive spreadsheet cell PII review in `PageViewer.svelte`.
- [x] **Label-anchored lead-sheet template derivation & yearly re-binding helper** (`src/xlsx/template-derive.ts`, `tests/unit/m5e-saly-template.test.ts`).

### M5e — Prior-Year ("SALY" — Same As Last Year) Rollover & Missing-Doc Radar
- [x] **Prior-year workbook & Vault rollover analyzer** (`src/xlsx/saly.ts`, integrated into `IntakePanel.svelte` and `PROMPT.md` carryover table; tested in `tests/unit/m5e-saly-template.test.ts`).

---

## Recall, Scan, Secondary PDF, & Hardening Milestones

### M6 — Scan Cleanup, Multi-Worker OCR, & 2D-Doc Barcodes
- [x] Tesseract.js multi-worker pool (`src/ocr/tesseract.ts`) + self-hosted `eng.traineddata.gz` & `fra.traineddata.gz` in `public/vendor/tessdata/`.
- [x] Scan preprocessing: ITU-R luma grayscale, projection-profile skew estimation & bilinear deskew, and Otsu binarization (`src/ocr/preprocess.ts`).
- [x] Native ↔ OCR reconciliation by IoU (`src/ocr/reconcile.ts`).
- [x] Barcode / QR / French `2D-Doc` detection via local `zxing-wasm` (`src/ocr/barcode.ts`, `zxing_reader.wasm` bundled into `public/vendor/zxing/`).
- [ ] Optional empirical OCR accuracy benchmark run on full Kaggle `fake-w2` parquet + Augraphy-degraded scans to decide if PaddleOCR-ONNX is ever needed.

### M7 — Tiered NER Worker Infrastructure
- [x] Sliding overlapping character windowing & span merger + EN/FR legal/tax contextual sequence tagger (`src/detect/ner.ts`).
- [x] Background `ner.worker.ts` (`Lite` active immediately on first load; probes same-origin `./vendor/models/manifest.json` in background to cache & switch to `Standard` / opt-in `Max` without touching external CDNs).
- [x] License audit in [`THIRD_PARTY_LICENSES.md`](../THIRD_PARTY_LICENSES.md).
- [ ] *(Decision pending — see Open Questions)* Select & self-host specific quantized `int8` ONNX weights (`GLiNER` / `CamemBERT-NER` + `onnxruntime-web` WASM) if unstructured recall beyond Rules + Gazetteer + Contextual Lite + Vault seeding is desired.

### M8 — Context, Gazetteers & Propagation
- [x] Layout-aware inline label → value linking, form/cell context linking, civility name patterns, and page-1 letter-window heuristic (`src/detect/context/labels.ts`).
- [x] Compressed US + FR given-name gazetteer boost (`src/detect/gazetteer.ts`).
- [x] Document-wide and cross-document propagation + entity resolution (`src/detect/propagate.ts`, `src/anonymize/entities.ts`).
- [x] Paranoid mode toggle (`src/detect/paranoid.ts` + Step 2 Review UI).

### M9 — Secondary Output: Visual Redacted PDF
- [x] Page rasterization → padded opaque pixel burn → 60pt bucket width normalization for names/orgs → pure-TS PNG encoding → metadata-stripped `pdf-lib` rebuild + optional `[[TAG]]` labels & redacted-bitmap OCR text layer (`src/anonymize/redacted-pdf.ts`, wired into Step 3 `ExportPanel.svelte`).
- [x] 4-stage outbound PDF verification gate (structural/AcroForm check, PDF.js text re-extraction, raw byte scan, and pixel-burn check in `src/verify/pdf-gate.ts`; tested in `tests/unit/m7-m9-ner-pdf.test.ts`).

### M10 — Evaluation & Hardening
- [x] 4-document French synthetic tax corpus generator (`Avis d'imposition`, fillable `2042`, `Bulletin de paie`, `RIB` in `src/ingest/synthetic-fr.ts`).
- [x] Adversarial & regression suite (`tests/unit/m10-adversarial-eval.test.ts`: microscopic/off-page/hidden-widget prompt injection, malicious Excel formulas, 0-leak & 100%-amount-retention regression assertions, and 21-document performance budget check).
- [x] Dependency & license audit (`THIRD_PARTY_LICENSES.md`, `exceljs` moved to `devDependencies`).

---

## Optional / Deferred & Future Backlog
- **M4 Static Coordinate Form Templates *(Optional)*:** Classifier and structured `Box`/`Line`/Cerfa + AcroForm extractor are complete (`src/structure/builder.ts`); per-pixel JSON form coordinate files remain optional unless specific forms require tighter extraction.
- **Future Product Backlog:** See [FUTURE_IDEAS.md](./FUTURE_IDEAS.md).
