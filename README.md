# letax — Local-Only US & French Tax Document Anonymizer

`letax` is a 100% browser-based, air-gapped workbench for anonymizing **US and French** tax documents (PDFs, scanned images, and Excel `.xlsx` lead sheets) into **LLM-ready structured bundles**, verifying/reconciling LLM-filled outputs locally (including ChatGPT-vs-Gemini two-model comparison), and restoring real PII and source document filenames into `leadsheet_final.xlsx`.

See [docs/DESIGN.md](./docs/DESIGN.md), [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md), [docs/FORMULA_EVALUATOR.md](./docs/FORMULA_EVALUATOR.md), [docs/FUTURE_IDEAS.md](./docs/FUTURE_IDEAS.md), and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for full details.

## Primary 4-Step Preparer Workflow

1. **1. Client & Files:** Select/unlock a client in the local **PII Vault** (Argon2id + AES-GCM encrypted IndexedDB), drop source PDFs/scans + current `.xlsx` lead sheet + optional prior-year ("SALY") lead sheet into one intake dropzone.
2. **2. Review PII & Entities:** Review detections across *both* PDFs/images and `.xlsx` cells in one shared entity graph (`[[TAXPAYER]]`, `[[SPOUSE]]`, `[[EMPLOYER_1]]`, etc.), with manual box drawing, `Search → Redact All`, and optional **Paranoid Mode**.
3. **3. Export Bundle:** Preview tabular GFM Markdown (`Rendered` ↔ `Raw Markdown` toggle), pass both Text & OOXML Verification Gates, and export `leadsheet_anon.xlsx` + `documents.md` + `PROMPT.md` (plus optional M9 visual redacted PDFs verified by a 4-stage pixel/byte/structural gate).
4. **4. Verify & Restore:** Drop single-model or dual-model (ChatGPT + Gemini) filled sheets to run local number grounding, role-swap checks, FX/tax-year sanity guards, and formula-equivalent reconciliation (`src/xlsx/formula-eval.ts`), resolve exceptions, and export `leadsheet_final.xlsx` with real PII and `[DOC-n]` filenames restored.

## Local-Only Guarantees

1. **Strict Content-Security-Policy (`<meta>` & HTTP headers):** `default-src 'self'; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'`.
2. **Self-hosted WASM & font assets (`scripts/copy-vendor-assets.mjs`):** PDF.js workers/CMaps/fonts, Tesseract.js WASM LSTM cores, and `zxing-wasm` barcode/2D-Doc binaries are copied locally into `public/vendor/` at build time, with third-party CDN fallback URLs stripped.
3. **Automated build gate:** `npm run build` runs `scripts/check-no-external-urls.mjs dist` and fails on any external URL or missing CSP directive.
4. **Offline Playwright E2E gate:** `npm run test:e2e` runs the full 4-step workflow with Chromium set to `context.setOffline(true)` and asserts zero external network requests.

## Development

```bash
npm install --registry=https://registry.npmjs.org/
npm run dev        # Start local Vite dev server
npm run check      # Run svelte-check + TypeScript validation
npm test           # Run Vitest unit & adversarial regression suite
npm run build      # Build static bundle into dist/ + verify zero external URLs
npm run test:e2e   # Run offline Playwright Chromium E2E test
```

## Offline OCR & Deployment Notes

- Place `eng.traineddata.gz` and `fra.traineddata.gz` (Apache-2.0 `tessdata_fast`) into `public/vendor/tessdata/` before building to enable offline scan OCR.
- Built with `base: './'` for static hosting. When deploying to GitHub Pages (`<user>.github.io/<repo>`), keep **Vault passphrase encryption** enabled or host on a dedicated custom subdomain so IndexedDB origin storage is isolated.
- Never commit client files or `.letaxvault` backups (`examples/`, `fixtures/external/`, and `*.letaxvault` are git-ignored).
