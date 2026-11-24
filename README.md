# letax — Local-Only Tax Document Anonymizer

`letax` is a 100% browser-based, local-only workbench for anonymizing US and French tax documents (PDFs, scanned images, and Excel `.xlsx` lead sheets) into **LLM-ready structured Markdown/JSON** and **sanitized Excel lead sheets**, then locally restoring real PII into LLM replies or filled lead sheets.

See [docs/DESIGN.md](./docs/DESIGN.md) and [docs/IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md) for full architecture details.

## Local-Only Guarantees

1. **Strict Content-Security-Policy (`<meta>`):** `default-src 'self'; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'`. No external scripts, fonts, CDNs, or network calls are allowed at runtime.
2. **Self-hosted runtime assets:** PDF.js workers, CMap tables, standard fonts, and Tesseract.js WASM cores are copied from `node_modules` into `public/vendor/` at build time, with third-party CDN fallback URLs stripped during build.
3. **Automated build gate:** `npm run build` runs `scripts/check-no-external-urls.mjs dist` and fails if any external CDN/API URL or missing CSP directive is detected.
4. **In-memory source documents:** Uploaded PDFs, images, and spreadsheets stay in memory only and are dropped on **Clear Session**. Only the per-client **PII Vault** (tag mappings, PII items, and hash-only audit logs) persists locally in IndexedDB, encrypted at rest with Argon2id + AES-GCM when a passphrase is set.

### How to Verify Zero Network Activity
1. Open `letax` in Chrome and open **DevTools → Network**.
2. Toggle Network throttling to **Offline** (or disconnect Wi-Fi) after the page loads.
3. Load a PDF or `.xlsx` lead sheet, review detections, export the anonymized bundle, and run re-identification — zero external requests occur.

## Development

```bash
npm install --registry=https://registry.npmjs.org/
npm run dev       # Start local Vite dev server (with CSP headers)
npm run check     # Run svelte-check + TypeScript validation
npm test          # Run Vitest unit test suite
npm run build     # Build static bundle into dist/ + verify zero external URLs
```

## Offline OCR Language Data (`tessdata`)

`letax` never fetches OCR language models from CDNs at runtime. To enable full Tesseract OCR on scanned images/PDFs offline, place the official Apache-2.0 Tesseract language files into `public/vendor/tessdata/` before building (or alongside `dist/vendor/tessdata/`):

- `public/vendor/tessdata/eng.traineddata.gz`
- `public/vendor/tessdata/fra.traineddata.gz`

When these files are absent, native PDF text extraction, AcroForm fillable field extraction, XLSX lead sheet processing, rule/context detection, vault operations, and re-identification all continue working normally, and the UI displays a non-blocking notice for image-only OCR regions.

## Deployment Notes (GitHub Pages)

- Built with `base: './'` so the static `dist/` folder deploys cleanly to GitHub Pages, an internal static server, or `localhost`.
- **Origin isolation warning:** Browser IndexedDB storage is scoped to the origin (`scheme + host + port`). All GitHub Pages sites under `<user>.github.io/<repo>` share one origin. Use a **dedicated custom domain/subdomain** for production use, and keep **Vault passphrase encryption** enabled.
- Never commit client files or `.letaxvault` backups (`examples/`, `fixtures/external/`, and `*.letaxvault` are git-ignored).
