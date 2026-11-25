# letax — Implementation Plan

See [DESIGN.md](./DESIGN.md) for the reasoning behind each choice and [PROGRESS.md](./PROGRESS.md) for the current build report. The primary output is **anonymized, LLM-ready text** with local re-identification. A redacted PDF is secondary. Milestones are ordered so that a **safe, useful text export exists by the end of M5**. Later milestones raise recall and polish.

## M0 — Skeleton, local-only guarantees, fixtures
- [x] Vite + TS + Svelte app, Vitest, Playwright config/dependency.
- [x] Strict CSP via meta tag and dev-server headers; a CI/build check (`scripts/check-no-external-urls.mjs`) that fails on any external URL in the bundle; GitHub Pages deploy workflow (`.github/workflows/deploy.yml`).
- [x] Worker infrastructure with Comlink (`src/workers/pipeline.worker.ts`, `src/workers/client.ts`) and build-time vendor bundler (`scripts/copy-vendor-assets.mjs`).
- [x] PWA service worker (`public/sw.js`) same-origin cache + offline/CSP status indicator (`src/app/offline.ts`).
- [x] Playwright test: `playwright.config.ts` + `tests/e2e/offline.spec.ts` load the app, pre-cache vendor assets via SW, go offline, run the full 3-PDF demo + export + re-identification pipeline, and assert zero external network requests.
- [x] External public fixtures downloaded into `fixtures/external/` (git-ignored): IRS blank fillable forms, 2 IRS 1040 MeF ATS scenarios, French blank Cerfa `2042` (`2025` & `2026`), and the CC0 `fake-w2` test split (`fake-w2-test.parquet`).
- [x] In-browser synthetic generator v0 (`src/ingest/synthetic-demo.ts`, `src/xlsx/synthetic-leadsheet.ts`): synthetic US W-2, fillable US Form 1040 AcroForm, FR Avis d'imposition, and `.xlsx` lead sheet using reserved fictitious IDs.

**Exit:** the app loads offline, and the synthetic demo corpus is available locally.

## M1 — Ingest & extraction
- [x] Drag-and-drop for PDF and images; also handle password-protected PDFs (`PdfPasswordRequiredError` + UI unlock prompt).
- [x] PDF.js page rendering into an interactive page viewer (`PageViewer.svelte`, zoom & page navigation).
- [x] Native text extraction → `Token[]` with glyph-accurate boxes; reading-order builder; char-offset → token map (`src/ingest/pdf.ts`, `src/core/units.ts`).
- [x] **AcroForm field values** → tokens placed at the widget's position (`getFieldObjects` / Widget annotations).
- [x] Visible-only filter: drop microscopic/zero-size, hidden-widget, and off-page clipped text; excludes metadata and attachments.
- [x] Debug overlay showing token boxes.

## M2 — Rule-based detection
- [x] `Detector` interface: `(unit: TextUnit) => Match[]` (`src/detect/detector.ts`).
- [x] Core recognizers: email, phone (`libphonenumber-js` + US/FR fallbacks), IBAN (exact country length + mod-97), BIC, credit card (Luhn), DOB dates, URLs, IPs (`src/detect/rules/core.ts`).
- [x] US locale pack: SSN (including reserved synthetic & masked forms), ITIN, EIN, PTIN, ABA routing, bank account, ZIP+4, street/state/address patterns; label lexicon for the 1040, W-2 and 1099 boxes (`src/detect/rules/us.ts`).
- [x] FR locale pack: NIR (+mod-97 key & Corsica 2A/2B), numéro fiscal SPI, référence de l'avis, SIREN/SIRET (incl. La Poste), FR TVA, FR IBAN/RIB, code postal (incl. DOM 97x); label lexicon for the avis d'imposition, 2042 and bulletin de paie (`src/detect/rules/fr.ts`).
- [x] Amount classifier (keep-visible): currency formats for US and FR plus amount/year context. If it conflicts with an ID match, the ID match wins (`src/detect/amounts.ts`).
- [x] Document reference numbers (IRS notice numbers `CP2000`/`LTR`, référence de l'avis, numéro d'accès en ligne) treated as IDs.
- [x] OCR-tolerant normalization; unit tests with valid and invalid checksum cases (`tests/unit/m2-detect.test.ts`).

## M3 — Review UI
- [x] Overlays colored by type; side panel listing detections with filters (`PageViewer.svelte`, `DetectionPanel.svelte`).
- [x] Accept/reject per item, per value, per type; manual box drawing on canvas; search → redact all (`src/app/review-ops.ts`).
- [x] **Entity panel:** merge or split entities, assign roles (Taxpayer, Spouse, Dependent n, Employer n, Preparer, Bank n, Payer n) (`EntityPanel.svelte`, `src/anonymize/entities.ts`).
- [x] Keyboard-driven review (`j`/`k`, `n`/`p`, `a`, `r`); "Clear session" button.

## M4 — Structured text builder
- [ ] Form template format (`templates/us/w2.json`, …) mapping AcroForm field names and/or page regions → `{form, field, label}` *(per-form JSON coordinate templates deferred; heuristic Box/Line/Cerfa & AcroForm field extraction implemented in `src/structure/builder.ts`)*.
- [ ] Templates v1: US W-2, 1099-INT/DIV/NEC/MISC/B/R, 1098, 1040 (+ Schedules 1–3, A, B, C, D); FR 2042, avis d'imposition, bulletin de paie, RIB.
- [x] Document type classifier → US W-2, US 1040, US 1099, US 1098, FR Avis d'imposition, FR 2042, FR Bulletin de paie, FR RIB, or generic fallback (`src/structure/builder.ts`).
- [x] Generic fallback: layout-preserving Markdown + structured `Box`/`Line`/Cerfa `key: value` field summary.

## M5 — Pseudonymization & LLM export (MVP)
- [x] Tag generator (`[[ROLE]]`, `[[TYPE_ROLE_n]]`), consistent across documents in a session (`src/anonymize/entities.ts`, `src/anonymize/exporter.ts`).
- [x] Generalizers: DOB → age at the end of the tax year; address → US state / FR département; ZIP dropped in prose (preserved as reversible tag in XLSX cells); IBAN → tag + country; civility dropped (`src/anonymize/generalizers.ts`).
- [x] Optional amount rounding ("general advice" mode).
- [x] Prompt preamble (editable, can be turned off) (`src/anonymize/prompt.ts`).
- [x] Output formats: Markdown (default), JSON, plain text (`ExportPanel.svelte`).
- [x] Verification gate on the text: no PII strings or variants present, residual re-detection pass (`src/verify/text-gate.ts`).
- [x] Final preview with replacements highlighted + counts by type; copy/download only enabled after reviewing the preview and passing the verification gate.
- [x] **Re-identification:** paste the LLM answer → tags restored (tolerates mutated tags `[Taxpayer]`, `[[SSN TAXPAYER]]`, `IBAN_BANK_1`; unknown tags flagged) (`src/anonymize/reidentify.ts`, `ReidentifyPanel.svelte`).

**Exit (MVP-text):** a W-2 + 1040 + FR avis packet exports as clean, structured, consistently tagged Markdown/JSON with 0 leaks, and an LLM answer round-trips back to real values.

## M5a — Local PII vault (DESIGN §6C)
- [x] Dexie schema: clients, entities, PII items (with variants and sources), exports, re-identifications (`src/vault/db.ts`).
- [x] Encryption at rest: Argon2id (`hash-wasm`) → AES-GCM; non-extractable session `CryptoKey`; optional no-passphrase mode with a warning (`src/vault/crypto.ts`, `src/vault/service.ts`).
- [x] Client picker; vault browser; preparer username recorded across items and logs for multi-person accountability (`VaultPanel.svelte`).
- [x] Detection seeding from the vault (exact + variants + fuzzy) runs across session documents.
- [x] Cross-client guard (warns when another client's PII shows up in active session documents).
- [x] Audit log of exports and re-identifications (SHA-256 hashes, preparer name, tags used; no document content).
- [x] `.letaxvault` encrypted export/import; `navigator.storage.persist()`; wipe vault / GDPR delete client.

## M5b — Lead sheet round-trip (DESIGN §6B)
- [x] XLSX ingest via JSZip: enumerate parts; extract cell text with row/column header context; feed into detection (`src/xlsx/leadsheet.ts`).
- [x] XLSX sanitizer: blank `docProps/core.xml` & `app.xml`; anonymize comments and authors; strip `<rPh>` phonetic runs; scan headers/footers & defined names; remove external links, pivot caches, custom XML, and embedded objects; reject or strip VBA (`xl/vbaProject.bin`); outbound XML verification gate across all archive parts.
- [x] Surgical XML patcher (shared and inline strings, rich-text-run normalization, XML escaping).
- [x] Bundle builder: `leadsheet_anon.xlsx`, `documents.md`, `PROMPT.md`, single-file `bundle.md` fallback, and `.zip` archive (`src/bundle/builder.ts`).
- [x] Re-ident import: XLSX surgical Patch mode, Merge-into-original mode (protecting original formulas & styles), and CSV/Markdown table import (`src/xlsx/reidentify-xlsx.ts`, `LeadSheetPanel.svelte`).
- [x] Type preservation (`t="s"` / `t="inlineStr"` text enforcement so leading zeros like `02138` survive); DOB/ID restore from tags.
- [x] Cell-level diff vs. original (filled, modified, formula overwrites blocked/flagged, added sheets, unknown & unresolved tags).
- [ ] Optional lead sheet template definition UI (input cells, PII cells, label-anchored yearly re-binding) *(deferred until real anonymized lead sheet examples are added)*.
- [x] Fixtures: synthetic lead sheet generator + simulated LLM-filled workbooks (including split `<r>` mutated tags, leading zeros, and attempted formula overwrites) in `tests/unit/m5b-xlsx.test.ts`.

**Exit (MVP):** lead sheet + document packet → bundle (0 leaks across all XML parts and Markdown) → simulated LLM-filled XLSX/Markdown → re-identified lead sheet with formulas, leading zeros, and formatting preserved.

## M5c — Audit References, Formula Merging, & Step 4 Verification (DESIGN §6B.2–6B.6)
- [ ] Citable `[DOC-1]`, `[DOC-2]`, … document IDs in `documents.md` + `PROMPT.md` instructions for formula-based entries and `Reference` column / note citations.
- [ ] Local `[DOC-n] → original filename` restoration in Step 5 across `Reference` cells and cell comments/notes.
- [ ] Formula-capable Merge Mode: accept new `<f>` / `=...` formulas in empty/input cells while keeping existing template formulas locked; validate against external workbook links / unsafe functions; set `fullCalcOnLoad="1"` in `xl/workbook.xml`.
- [ ] Step 4 verification suite in `LeadSheetPanel.svelte`:
  - Number & formula-operand grounding against cited `[DOC-n]` in `documents.md`.
  - Taxpayer vs. Spouse (`Declarant 1` / `Declarant 2`) column swap check.
  - EUR/USD currency & FX sanity check + `#REF!`/`#VALUE!`/`#NAME?` scan.
  - Generalized-value (`age`/`state` vs. `[[TAG]]`) & template-scope check.
  - Two-model compare & exception review UI (`LeadSheetPanel.svelte`): normalize Model A (ChatGPT) vs. Model B (Gemini) `.xlsx`/`.csv`/Markdown outputs against the original workbook; bucket into **Agreed** / **Conflicts** / **One-Sided** (defaulting to Exceptions First); show row/column labels, formulas + evaluated totals, resolved `[DOC-n]` filenames, and grounding status; support **Use A** / **Use B** / inline **Edit** + `Notes` drawer before exporting one merged `leadsheet_final.xlsx`.

## M6 — OCR
- [x] Tesseract.js local integration (`src/ocr/tesseract.ts`) with CDN URLs stripped at build time and graceful fallback when local `.traineddata.gz` files are absent.
- [x] Self-hosted `eng.traineddata.gz` + `fra.traineddata.gz` downloaded into `public/vendor/tessdata/` (and copied to `dist/vendor/tessdata/` on build); multi-worker pool still pending.
- [ ] Preprocessing for scans (grayscale, binarize, deskew).
- [x] Native ↔ OCR reconciliation by IoU (`src/ocr/reconcile.ts`); OCR-only regions added.
- [ ] Barcode/QR detection (zxing-wasm) → region flagged and excluded from the text.
- [ ] Benchmark on the Kaggle fake-W-2 noisy set + Augraphy-scanned fixtures; decide whether PaddleOCR-ONNX is needed.

## M7 — ML NER
- [ ] transformers.js + ONNX Runtime Web (WebGPU → WASM fallback) in `ner.worker`.
- [ ] GLiNER multi-PII (int8) with a configurable label set; windowing and merging.
- [ ] Download tiers (DESIGN §12): **Lite on first load; Standard downloads in the background and switches on automatically once cached**; Max is opt-in. Per-language loading.
- [ ] Spike: trim the mDeBERTa/GLiNER vocabulary to EN+FR, re-quantize, then measure the size and recall difference.
- [ ] Evaluate CamemBERT-NER (FR) and an English NER model as second opinions.
- [ ] Model license audit in `THIRD_PARTY_LICENSES.md`.

## M8 — Context & propagation
- [x] Layout-aware inline label → value linking, form/cell context linking, civility name patterns, and page-1 letter-window address-block heuristic (`src/detect/context/labels.ts`).
- [ ] Full compressed US + FR first/last name gazetteer boost.
- [x] Document-wide and cross-document propagation (exact, normalized, name variants, masked last-4 IDs, bounded OCR Levenshtein fuzzy match) (`src/detect/propagate.ts`).
- [x] Entity resolution across documents (canonical name tokens + shared SSN/NIR/EIN) → shared tags (`src/anonymize/entities.ts`).
- [ ] Paranoid mode (redact everything except labels, amounts, and years).

## M9 — Secondary output: redacted PDF
- [ ] Rasterize → burn padded opaque boxes (labels optional) → pdf-lib rebuild with image pages and no metadata.
- [ ] Optional OCR text layer made from the redacted bitmaps.
- [ ] PDF verification gate (structural, text re-extraction, byte scan, pixel check).
- [ ] Box-width normalization option.

## M10 — Evaluation & hardening
- [ ] FR generator: HTML/Typst templates for the avis d'imposition, 2042, bulletin de paie, RIB; fake 2D-Doc region.
- [ ] Augraphy scan simulation; adversarial set (hidden text, prompt injection, form value ≠ appearance, rotated pages, multi-document packets).
- [ ] CI eval: per-type recall/precision, leak count, amount retention, tag consistency; fail on regressions.
- [ ] Optional LLM utility check script (run manually against a local or remote LLM on **synthetic data only**).
- [ ] Performance budget (50 pages < 2 min on a mid-range laptop), memory caps.
- [ ] Security review, dependency audit, reproducible build + hashes; optional single-file build.

## Later
- Fine-tuned small PII NER model trained on the synthetic corpus.
- Surrogate (realistic fake value) mode.
- DOCX/CSV bank export input.
- More US state forms and French annex forms (2044, 2047, 2086).
