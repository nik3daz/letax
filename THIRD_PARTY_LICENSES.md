# Third-Party Open-Source Licenses

`letax` is licensed under the **MIT License** and ships exclusively permissive open-source runtime dependencies (**MIT**, **Apache-2.0**, and **BSD**). Copyleft libraries (such as AGPL MuPDF and GPLv3 HyperFormula) are intentionally excluded.

## Runtime Dependencies (`package.json`)

| Package | License | Role in `letax` |
|---|---|---|
| `comlink` | Apache-2.0 | Typed Web Worker RPC (`pipeline.worker.ts`, `ner.worker.ts`) |
| `dexie` | Apache-2.0 | IndexedDB wrapper for the local encrypted PII Vault |
| `exceljs` | MIT | Synthetic `.xlsx` fixture generation & verification tests |
| `hash-wasm` | MIT | WebAssembly `Argon2id` key derivation for Vault encryption |
| `jszip` | MIT | Surgical `.xlsx` OOXML inspection, sanitization, and `.zip` bundle creation |
| `libphonenumber-js` | MIT | Offline US & French phone number parsing and validation |
| `marked` | MIT | Local GitHub-Flavored Markdown table & preview parser (HTML/external URLs disabled) |
| `pako` | MIT | DEFLATE compression (transitive via `jszip`, also used by pure-TS PNG encoder for M9 PDF redaction) |
| `papaparse` | MIT | Offline `.csv` parser for Step 4 LLM table imports |
| `pdf-lib` | MIT | Synthetic tax PDF generation and metadata-stripped M9 redacted PDF reconstruction |
| `pdfjs-dist` | Apache-2.0 | Local PDF text, AcroForm widget, and canvas page rendering (`vendor/pdfjs/`) |
| `svelte` | MIT | Reactive UI framework (Svelte 5) |
| `tesseract.js` / `tesseract.js-core` | Apache-2.0 | Local WASM LSTM OCR engine (`vendor/tesseract*/`, CDN URLs stripped at build) |
| `zxing-wasm` | MIT | Local WebAssembly QR / DataMatrix / French `2D-Doc` barcode detector (`vendor/zxing/`) |

## Optional Self-Hosted Offline Data Assets (`public/vendor/`, Git-Ignored)

| Asset | Source | License |
|---|---|---|
| `eng.traineddata.gz`, `fra.traineddata.gz` | `tesseract-ocr/tessdata_fast` | Apache-2.0 |
| Optional local quantized ONNX NER weights (`vendor/models/`) | User/firm-selected (e.g. `urchade/gliner_multi_pii-v1`, `Jean-Baptiste/camembert-ner`) | Apache-2.0 / MIT (verify model card before self-hosting) |
