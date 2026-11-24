# letax — Implementation Plan

See [DESIGN.md](./DESIGN.md) for the reasoning behind each choice. The primary output is **anonymized, LLM-ready text** with local re-identification. A redacted PDF is secondary. Milestones are ordered so that a **safe, useful text export exists by the end of M5**. Later milestones raise recall and polish.

## M0 — Skeleton, local-only guarantees, fixtures
- [ ] Vite + TS + Svelte app, ESLint/Prettier, Vitest, Playwright.
- [ ] Strict CSP via meta tag and dev-server headers; a CI check that fails on any external URL in the bundle.
- [ ] Worker infrastructure with Comlink: `pdf.worker`, `ocr.worker`, `ner.worker`, `export.worker`.
- [ ] PWA pre-cache of all assets; offline indicator.
- [ ] Playwright test: load the app, block the network, run a full pipeline, assert zero network requests.
- [ ] `tools/fetch-fixtures`: download the IRS MeF ATS scenario PDFs, IRS blank fillable forms, FR cerfa blanks, and the CC0 fake-W-2 dataset into `fixtures/external/`. Kept out of git, with a checksum manifest.
- [ ] `tools/fixtures` generator v0: Faker `en_US`/`fr_FR` identities using reserved ID ranges; fill IRS AcroForms (W-2, 1099-INT/NEC, 1040) with pdf-lib; ground-truth JSON.

**Exit:** the app loads offline, and the demo corpus is available locally.

## M1 — Ingest & extraction
- [ ] Drag-and-drop for PDF and images; also handle password-protected PDFs.
- [ ] PDF.js page rendering into a virtualized page viewer.
- [ ] Native text extraction → `Token[]` with glyph-accurate boxes; reading-order builder; char-offset → token map.
- [ ] **AcroForm field values** → tokens placed at the widget's position (`getFieldObjects` / annotations).
- [ ] Visible-only filter: drop white, clipped, or covered text. The same filter excludes metadata and attachments.
- [ ] Debug overlay showing token boxes.

## M2 — Rule-based detection
- [ ] `Detector` interface: `(pageText, map) => Span[]`.
- [ ] Core recognizers: email, phone (libphonenumber-js), IBAN, BIC, credit card, dates, URLs.
- [ ] US locale pack: SSN (including masked forms), ITIN, EIN, PTIN, ABA routing, ZIP+4, state/address patterns; label lexicon for the 1040, W-2 and 1099 boxes.
- [ ] FR locale pack: NIR (+key), numéro fiscal SPI, référence de l'avis, SIREN/SIRET, FR IBAN/RIB, code postal; label lexicon for the avis d'imposition, 2042 and bulletin de paie.
- [ ] Amount classifier (keep-visible): currency formats for US and FR plus amount context. If it conflicts with an ID match, the ID match wins.
- [ ] Document reference numbers (IRS notice numbers, référence de l'avis) treated as IDs.
- [ ] OCR-tolerant normalization; unit tests with valid and invalid checksum cases.

## M3 — Review UI
- [ ] Overlays colored by type; side panel grouped by entity.
- [ ] Accept/reject per item, per value, per type; manual box; search → redact all.
- [ ] **Entity panel:** merge or split entities, assign roles (Taxpayer, Spouse, Dependent n, Employer n, Preparer, Bank n).
- [ ] Keyboard-driven review; "Clear session" button.

## M4 — Structured text builder
- [ ] Form template format (`templates/us/w2.json`, …) mapping AcroForm field names and/or page regions → `{form, field, label}`.
- [ ] Templates v1: US W-2, 1099-INT/DIV/NEC/MISC/B/R, 1098, 1040 (+ Schedules 1–3, A, B, C, D); FR 2042, avis d'imposition, bulletin de paie, RIB.
- [ ] Document type classifier (keyword + layout fingerprint) → choose a template, or fall back to generic.
- [ ] Generic fallback: layout-preserving Markdown (headings, key: value lines, tables from column alignment).

## M5 — Pseudonymization & LLM export (MVP)
- [ ] Tag generator (`[[ROLE]]`, `[[TYPE_ROLE_n]]`), consistent across documents in a session.
- [ ] Generalizers: DOB → age at the end of the tax year; address → US state / FR département; ZIP dropped; IBAN → tag + country; civility dropped.
- [ ] Optional amount rounding ("general advice" mode).
- [ ] Prompt preamble (editable, can be turned off).
- [ ] Output formats: Markdown (default), JSON, plain text.
- [ ] Verification gate on the text: no PII strings or variants present, re-detection pass, hidden-text exclusion check.
- [ ] Final preview with replacements highlighted + counts by type; copy/download only enabled after the preview.
- [ ] **Re-identification:** paste the LLM answer → tags restored (tolerates mutated tags; unknown tags flagged).

**Exit (MVP-text):** a W-2 + 1099 + 1040 packet from the IRS ATS scenarios, and a generated FR avis + payslip, export as clean, structured, consistently tagged Markdown with 0 leaks, and an LLM answer round-trips back to real values.

## M5a — Local PII vault (DESIGN §6C)
- [ ] Dexie schema: clients, entities, PII items (with variants and sources), exports, re-identifications.
- [ ] Encryption at rest: Argon2id (hash-wasm) → AES-GCM; non-extractable session key; optional no-passphrase mode with a warning.
- [ ] Client picker; vault browser (edit, merge, delete entities and items).
- [ ] Detection seeding from the vault (exact + variants + fuzzy) runs before the other detectors.
- [ ] Cross-client guard (warn when another client's PII shows up).
- [ ] Audit log of exports and re-identifications (hashes, tags used; no content).
- [ ] `.letaxvault` encrypted export/import; `navigator.storage.persist()`; backup reminder; wipe vault / delete client.

## M5b — Lead sheet round-trip (DESIGN §6B)
- [ ] XLSX ingest via JSZip: enumerate parts; extract cell text with header context; feed it to detection and review (grid view).
- [ ] XLSX sanitizer: blank docProps; anonymize comments and authors; scan headers/footers, defined names, and validations; remove external links, pivot caches, custom XML, and embedded objects; reject or strip VBA.
- [ ] Surgical XML patcher (shared and inline strings, rich-text-run normalization, XML escaping).
- [ ] Bundle builder: `leadsheet_anon.xlsx`, `docs/*.md|json`, `PROMPT.md`, single-file `bundle.md` fallback.
- [ ] Re-ident import: XLSX patch mode, merge-into-original mode (ExcelJS cell values → original copy), CSV/Markdown table import.
- [ ] Type preservation (text + `@` format for IDs, leading zeros); DOB/ID restore from tags.
- [ ] Cell-level diff vs. original (filled, changed outside inputs, formulas overwritten, sheets added) + unresolved-tag check.
- [ ] Optional lead sheet template definition (input cells, PII cells).
- [ ] Fixtures: sample US and FR lead sheets plus a simulated "LLM-filled" output (including mutated tags and lost formatting) for the round-trip tests.

**Exit (MVP):** lead sheet + document packet → bundle (0 leaks across all XML parts and Markdown) → simulated LLM-filled XLSX → re-identified lead sheet identical to the expected output, with formulas and formatting preserved.

## M6 — OCR
- [ ] Tesseract.js worker pool with self-hosted `eng` + `fra` traineddata.
- [ ] Preprocessing for scans (grayscale, binarize, deskew).
- [ ] Native ↔ OCR reconciliation by IoU; OCR-only regions added; hidden native text marked.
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
- [ ] Layout-aware label → value linking; address-block heuristic.
- [ ] Gazetteer boost (US + FR names, street types: `St`, `Ave`, `rue`, `avenue`, `boulevard`, `allée`…).
- [ ] Document-wide and cross-document propagation (exact, normalized, name variants, fuzzy).
- [ ] Entity resolution across documents (shared SSN/NIR, name variants) → shared tags.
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
- DOCX/XLSX/CSV input (bank exports).
- More US state forms and French annex forms (2044, 2047, 2086).

## Proposed repo layout
```
src/
  app/              UI (viewer, review, entity panel, preview, re-identify)
  core/             types (Token, Span, Entity, Rect), pipeline orchestration
  ingest/           pdf.js extraction, AcroForm values, reading order, visibility filter
  ocr/              engine interface, tesseract impl, preprocessing
  detect/
    rules/          core + locale packs (us/, fr/)
    context/        label lexicons, layout linking, address block
    ner/            gliner, bert, windowing
    propagate/      variants, fuzzy match, entity resolution
  structure/        doc classifier, form templates, generic markdown builder
  anonymize/        tagger, generalizers, prompt preamble, re-identifier
  vault/            dexie schema, crypto, seeding, audit log, import/export
  xlsx/             part enumeration, sanitizer, XML patcher, merge mode, diff
  bundle/           zip builder, PROMPT.md, bundle.md
  redact/           raster burn, pdf rebuild (secondary)
  verify/           text + pdf leak checks
  workers/
templates/          us/*.json, fr/*.json form templates
public/models/      vendored ONNX + traineddata (git-lfs)
tools/fixtures/     synthetic generator, fetch scripts
fixtures/           generated + adversarial (external/ git-ignored)
docs/
```
