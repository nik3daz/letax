# Future Ideas & Product Backlog

Items below are promising future enhancements beyond the active milestones in [`IMPLEMENTATION_PLAN.md`](./IMPLEMENTATION_PLAN.md). Capture new ideas here and promote them into numbered milestones when ready.

---

## 1. Multi-Document "Shoebox PDF" Auto-Splitter (Intake)
- **Problem:** Clients frequently send one merged 40–100 page PDF (`2025_Tax_Documents.pdf`) containing multiple W-2s, 1099s, brokerage statements, French *avis d'imposition*, and bank statements concatenated together.
- **Idea:** Detect form/document boundaries per page during M1 ingest (form headers, page `1 of N` markers, layout resets) and split them into virtual sub-documents (`[DOC-1a: US W-2, p. 1–2]`, `[DOC-1b: 1099-INT, p. 3]`, `[DOC-1c: FR Avis, p. 4–7]`).
- **Benefit:** Step 4/5 `[DOC-n]` audit references resolve to exact page ranges inside merged client PDFs (`2025_Tax_Documents.pdf (p. 14 — 1099-DIV)`) instead of pointing reviewers at an entire 80-page file.

## 2. Embedded `_Letax_Audit` Worksheet Inside `leadsheet_final.xlsx` (Reviewer Sign-Off)
- **Problem:** Senior tax reviewers inspecting `leadsheet_final.xlsx` in desktop Excel do not have the `letax` browser session open in front of them.
- **Idea:** Optionally append a read-only `_Letax_Audit` tab (and/or optional cell notes) to `leadsheet_final.xlsx` recording:
  - Every cell populated or edited in Step 4 (`Sheet!Cell`, row/column label)
  - Final formula and evaluated total
  - Resolved `[DOC-n]` source filename(s) + box/line citation
  - Grounding status (every operand matched `documents.md` vs. manual override)
  - Dual-model consensus status (`ChatGPT + Gemini Agreed`, `Conflict Resolved -> Model A`, `Edited by Preparer`)
  - Preparer username and timestamp (matching the local Vault audit log)

## 3. Shareable Firm Configuration Pack (`.letaxpack` — Zero PII)
- **Problem:** `.letaxvault` syncs encrypted client PII, while firm-wide tax prep conventions evolve every filing season.
- **Idea:** Support an unencrypted, Git-committable `.letaxpack` JSON/ZIP bundle containing zero client PII:
  - Firm-standard `PROMPT.md` instructions and lead-sheet filling conventions
  - Yearly lead-sheet cell-role templates (`leadsheet_template_2025.json`)
  - Official annual FX tables (IRS yearly average, Banque de France, Treasury year-end FBAR rates) for offline FX sanity checks
  - Firm staff/preparer gazetteer (contractor and reviewer names to strip automatically from `docProps` and cell comments)

## 4. Optional Strict Opt-In CLI Runner for Anonymized Bundles
- **Problem:** Uploading `leadsheet_anon.xlsx` + `documents.md` + `PROMPT.md` into both ChatGPT and Gemini web apps and downloading both outputs takes ~3–4 minutes of manual tab switching per client.
- **Idea:** Keep the `letax` browser app 100% air-gapped (`connect-src 'self'`, zero network code), and provide a **separate optional local CLI script** (`tools/run-anon-bundle.mjs`) that operates *only* on an already-exported, verification-gated `anon_bundle/` directory using a firm's enterprise OpenAI + Gemini API keys, writing `chatgpt_filled.xlsx` and `gemini_filled.xlsx` to disk ready to drop back into Step 4.

## 5. Formula Evaluator Extensions (As Templates Evolve)
- Expand [`src/xlsx/formula-eval.ts`](../src/xlsx/formula-eval.ts) (see [`FORMULA_EVALUATOR.md`](./FORMULA_EVALUATOR.md)) if future firm lead sheets adopt `SUMIFS`/`COUNTIFS`, `XLOOKUP`/`VLOOKUP`, `INDEX`/`MATCH`, or `EDATE`/`EOMONTH`.

## 6. Broader Document & Jurisdiction Packs
- **DOCX & CSV bank/brokerage inputs:** Direct ingest and anonymization of `.docx` client questionnaires/engagement letters and `.csv` bank/PFIC transaction exports.
- **Expanded form awareness:** Additional US state forms (`CA 540`, `NY IT-201/203`, `MA Form 1`), international schedules (`Form 1116`, `Form 2555`, `Form 8938`, `FinCEN 114 / FBAR`, `Form 8621` PFIC, `Form 3520`/`709`), and French annexes (`2044` foncier, `2047` revenus étrangers, `2086` plus-values crypto, `3916` comptes à l'étranger).
- **Surrogate mode & fine-tuned tiny NER:** Optional realistic fake-value surrogates (instead of `[[TAGS]]`) and a small custom ONNX NER model distilled on the synthetic US+FR tax corpus.
