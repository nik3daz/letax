# letax — Build & Verification Progress Report

Last updated: 2026-11-25

## 1. Summary & Verification Status

All core and hardening milestones (**M0, M1, M2, M3, M5, M5a, M5b, M5c, M5d, M5e, M6, M7 infrastructure, M8, M9, and M10**) are implemented in **Vite + TypeScript + Svelte 5** using exclusively permissive open-source runtime dependencies (`MIT` / `Apache-2.0`, documented in [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)) and verified offline with zero external network calls.

| Gate | Command | Result |
|---|---|---|
| Type & Svelte 5 Check | `npm run check` (`svelte-check --tsconfig ./tsconfig.json`) | **0 errors, 0 warnings** |
| Unit, Formula, & Adversarial Suite | `npm test` (`vitest run`) | **13 test files, 49+ tests passing** |
| Production Static Build + URL/CSP Gate | `npm run build` (`vite build && node scripts/check-no-external-urls.mjs dist`) | **Passed (0 disallowed external URLs, strict `<meta>` CSP verified)** |
| Playwright Offline E2E | `npm run test:e2e` (`tests/e2e/offline.spec.ts`) | **Passed (full 4-step workflow + dual-model compare offline, 0 external requests)** |

---

## 2. Completed Architecture & Feature Matrix

1. **Strict Local-Only & Self-Healing PWA (`M0`):**
   - `<meta>` & server CSP (`connect-src 'self' blob: data:`), build-time vendor asset copier & CDN URL stripper (`scripts/copy-vendor-assets.mjs`), bundle URL scanner (`scripts/check-no-external-urls.mjs`), Comlink workers (`pipeline.worker.ts`, `ner.worker.ts`), and dev-safe Service Worker (`public/sw.js`, `src/app/offline.ts`).
2. **Unified PDF, AcroForm, Scan, Barcode, & XLSX Ingest (`M1`, `M5d`, `M6`):**
   - Native PDF text + AcroForm widget values, microscopic/off-page/hidden-widget prompt-injection filtering (`src/ingest/pdf.ts`), scan grayscale + deskew + Otsu binarization (`src/ocr/preprocess.ts`), multi-worker Tesseract pool (`src/ocr/tesseract.ts`), local `zxing-wasm` QR & French `2D-Doc` barcode detector (`src/ocr/barcode.ts`), and OOXML `.xlsx` cell/comment/metadata ingest (`src/xlsx/leadsheet.ts`).
3. **US + FR Detection Ensemble, Gazetteer, Contextual NER, & Paranoid Mode (`M2`, `M7`, `M8`):**
   - Checksummed US/FR IDs (`SSN`, `ITIN`, `EIN`, `ABA`, `NIR` incl. Corsica, `SPI`, `SIREN`/`SIRET` incl. La Poste, `IBAN`, `TVA`), amount keep-visible filter with hard ID priority, layout/header label context, compressed EN+FR given-name gazetteer (`src/detect/gazetteer.ts`), windowed EN+FR legal/tax contextual tagger (`src/detect/ner.ts`), cross-document propagation, and opt-in **Paranoid Mode** (`src/detect/paranoid.ts`).
4. **4-Step Preparer Journey & Unified PDF + XLSX Review (`M3`, `M5`, `M5d`):**
   - **Step 1 (`IntakePanel.svelte`):** Vault client selector, unified dropzone for PDFs/scans/current `.xlsx`/prior-year SALY `.xlsx`, tax-year & SALY radar alerts.
   - **Step 2 (`PageViewer.svelte`, `DetectionPanel.svelte`, `EntityPanel.svelte`):** Shared detection & entity graph across both PDF pages and spreadsheet cells, manual box drawing, `Search → Redact All`, and role assignment.
   - **Step 3 (`ExportPanel.svelte`, `MarkdownPreview.svelte`):** Tabular GFM Markdown exports (`Packet Index`, `Structured Fields`, 2D spreadsheet grids) with `Rendered` ↔ `Raw Markdown` toggle, dual Text + XLSX Verification Gates, loose-file & `.zip` export, and **M9 Visual Redacted PDF** export verified by a 4-stage structural/text/byte/pixel gate (`src/anonymize/redacted-pdf.ts`, `src/verify/pdf-gate.ts`).
   - **Step 4 (`VerifyRestorePanel.svelte`):** Built-in MIT Excel formula evaluator (`src/xlsx/formula-eval.ts`, documented in [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md)), formula-capable Merge Mode (`fullCalcOnLoad="1"`, unsafe formula blocker), `[DOC-n] → real filename` restoration, number grounding, role-swap check, FX/cheatsheet year guard (`src/xlsx/step4-verify.ts`), and **ChatGPT-vs-Gemini Two-Model Compare UI** (`src/xlsx/two-model-compare.ts`).
5. **SALY Rollover Radar, Label-Anchored Templates, Vault, & Adversarial Suite (`M5a`, `M5e`, `M10`):**
   - Prior-year missing-document radar (`src/xlsx/saly.ts`), blank-vs-filled template derivation & yearly row-shift rebinding (`src/xlsx/template-derive.ts`), Argon2id + AES-GCM Vault with `.letaxvault` backups (`src/vault/`), 4-doc French synthetic generator (`src/ingest/synthetic-fr.ts`), and M10 adversarial/performance test suite (`tests/unit/m10-adversarial-eval.test.ts`).
