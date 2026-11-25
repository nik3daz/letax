# letax — Local-Only Document Anonymizer: Design Doc

Status: Draft · Owner: TBD · Last updated: 2026-11-14

## 1. Goal

A browser app that takes PDFs (mostly US and French tax documents, both digital and scanned) and produces **anonymized, LLM-ready text**: structured Markdown/JSON in which PII is replaced by consistent placeholders (`[[TAXPAYER]]`, `[[SSN_1]]`). The user can paste that text into an LLM, then paste the LLM's answer back and have the placeholders swapped for the real values, all locally.

A **redacted PDF/image** export is the secondary output. It's useful for sharing with humans, or with LLMs that accept images.

**End-to-end workflow (§6B):** client lead sheet (XLSX) + source documents → anonymized bundle → LLM fills the lead sheet → the filled lead sheet is re-identified locally using the per-client **PII vault** (§6C).

Everything runs on the user's machine. No document bytes, text, or derived data leave the device, except the anonymized output the user chooses to copy.

### Non-negotiables
1. **Local-only.** No network calls after the app and model files load. This is enforced technically, not just promised.
2. **No recoverable redactions.** You can't get redacted content back by copy/paste, text extraction, hidden layers, metadata, the incremental-save history, or by removing a black box drawn on top.
3. **Recall over precision.** Missing PII is a serious failure. Redacting a few extra things is a minor annoyance. A human reviews before export.
4. **Open-source dependencies only.** Licenses are listed in §9.

### Non-goals (v1)
- Keeping the original vector PDF exactly as it was (see §6 for the trade-off).
- Formats other than PDF and images (DOCX etc. may come later).
- Removing PII with no human involved. The tool makes suggestions and a human confirms them.

---

## 2. High-level architecture

```mermaid
flowchart LR
  A["PDF / image input"] --> B["Ingest (PDF.js)"]
  B --> C["Render pages to bitmap"]
  B --> D["Native text layer + glyph boxes"]
  C --> E["OCR (Tesseract.js / ONNX OCR)"]
  D --> F["Unified token stream with page coordinates"]
  E --> F
  F --> G["Detection ensemble"]
  G --> H["Span merge + propagation"]
  H --> I["Review UI (accept / reject / draw / assign roles)"]
  I --> T["Structured text builder (form templates, AcroForm values)"]
  T --> P["Pseudonymize + generalize (tags, ages, state)"]
  P --> V["Verification gate (text)"]
  V --> X["Preview → copy / download Markdown or JSON"]
  X -. "LLM answer pasted back" .-> R["Local re-identification"]
  I --> J["Secondary: raster redaction, burn opaque boxes into pixels"]
  J --> K["Rebuild clean PDF from images (pdf-lib)"]
  K --> L["Optional: OCR the redacted image as a new text layer"]
  L --> M["Verification pass: re-extract + re-detect + byte scan"]
  M --> N["Download"]
```

Every heavy step runs in a **Web Worker**: PDF.js, OCR, the NER model, and export. The UI thread only renders.

---

## 3. Local-only guarantees

| Mechanism | Detail |
|---|---|
| Static app | Pure static bundle (Vite build). No backend. You can host it anywhere or open it from `file://` / `localhost`. |
| CSP | `default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'`. No third-party origins anywhere. |
| Self-hosted assets | WASM (PDF.js, Tesseract, ONNX Runtime), OCR traineddata, and NER models are vendored and served from the same origin. No CDNs. |
| Offline mode | A PWA service worker pre-caches all assets. After the first load the app works with networking turned off. "Offline verified" shows in the UI when `navigator.onLine === false` and the app still works. |
| Persistence | Source documents stay in memory only (ArrayBuffers in workers) and are never written to storage. The **only** persisted user data is the local **PII vault** (§6C): mappings and PII records, stored in IndexedDB on this device, with optional export to a file. A "Clear session" button drops the in-memory documents. "Delete client" or "Wipe vault" erases persisted data. |
| No telemetry | No analytics and no error reporting. |
| Auditable | Reproducible build plus a short "how to verify" note: DevTools → Network shows zero requests after load. |

Optional hardening: ship a single-file build (`vite-plugin-singlefile`) that users can download, check against a hash, and open locally.

---

## 4. Ingestion and text extraction

### 4.1 Should we OCR? **Yes, always, in addition to the native text layer.**

Using only the native text layer is not enough for tax PDFs:
- Scanned pages have no text layer at all.
- "Digital" PDFs often contain **images with text**: a scanned ID, letterhead, signature, stamp, or embedded screenshot.
- Some PDFs have broken text layers: wrong ToUnicode maps, ligatures, glyphs drawn as vector paths, Type3 fonts. What looks like `Müller` can extract as garbage.
- Text can be **hidden**: white-on-white, behind images, clipped, or zero-size. We don't want to *flag* it as visible PII, but our output must not *contain* it. Raster export (§6) takes care of the second part.

Strategy per page:
1. Extract the native text with PDF.js `getTextContent()` plus glyph-level boxes (computed from the transform matrix and font widths).
2. Render the page at 300 DPI to an `OffscreenCanvas`.
3. OCR the whole rendered page and get word-level boxes.
4. **Reconcile:** match OCR words to native words by IoU. Native text wins where it agrees with OCR (it's more accurate). OCR-only regions (images, broken fonts) get added. Native text with no visible OCR match gets marked `hidden`. We keep it for detection context, but no visible box is needed because rasterizing removes it.
5. If you want speed on clean digital PDFs, add a "fast mode" that skips full-page OCR and only OCRs image XObject regions. The default is full OCR.

### 4.2 OCR engine options

| Option | License | Pros | Cons |
|---|---|---|---|
| **Tesseract.js** (v5, LSTM) | Apache-2.0 | Mature, gives word boxes, many languages (`deu`, `eng`, `fra`…), easy to run in workers | Weaker on low-quality scans and on tables |
| PaddleOCR (PP-OCRv4) via ONNX Runtime Web | Apache-2.0 | Better accuracy on hard scans, separate detection and recognition steps | More integration work, bigger models |
| docTR via ONNX | Apache-2.0 | Good document OCR | Same as above |

**Decision:** start with Tesseract.js. Keep the OCR behind an interface so PaddleOCR-ONNX can be swapped in once there's a benchmark corpus.

Preprocessing for scans: grayscale, Sauvola binarization, and deskew (estimated from OCR line angles or a Hough transform in OpenCV.js, Apache-2.0).

---

## 5. PII detection: a layered ensemble

A single detector isn't robust, so we combine the outputs of several (**union**), each tuned for high recall, then show the result to a human.

### 5.1 Unified representation
```ts
type Token = { text: string; page: number; bbox: Rect; source: 'native'|'ocr'; hidden: boolean; line: number; block: number };
type Span  = { tokens: Token[]; text: string; type: PiiType; score: number; detectors: string[] };
```
Detectors run on a normalized page text built from the tokens (in reading order, with line and block breaks kept). Each detector keeps a char-offset → token mapping, so its hits map back to boxes.

### 5.2 Layer 1 — Pattern + checksum recognizers (deterministic, high precision)
Port the ideas from Microsoft Presidio's recognizers (MIT) to TS, organized as locale packs:

| Type | Validation |
|---|---|
| IBAN | Country length + mod-97 |
| BIC/SWIFT | Format + country code |
| Credit card | Luhn |
| **US** SSN | `AAA-GG-SSSS`, excluding 000/666/9xx area, 00 group, 0000 serial; also masked forms `XXX-XX-1234` |
| **US** ITIN | 9xx-[50–65, 70–88, 90–92, 94–99]-xxxx |
| **US** EIN | `NN-NNNNNNN` with a valid IRS prefix list |
| **US** PTIN | `P` + 8 digits |
| **US** ABA routing number | 9 digits, 3-7-1 weighted checksum |
| **US** bank account number | Label context only ("Account number", W-2/1099 boxes); there's no fixed format |
| **US** driver's license / state ID | Per-state regex + label context (W-2 box 15 holds the *employer's state ID*) |
| **US** ZIP / ZIP+4 | `NNNNN(-NNNN)?`, only near a state abbreviation or address context |
| **FR** NIR (n° de sécurité sociale) | 13 digits + 2-digit key, key = 97 − (NIR mod 97); handles Corsica 2A/2B |
| **FR** numéro fiscal (SPI) | 13 digits, first digit 0–3 |
| **FR** référence de l'avis | 13 alphanumeric characters (on the avis d'imposition) |
| **FR** numéro d'accès en ligne, n° de déclarant, n° FIP | Label context |
| **FR** SIREN / SIRET | 9 / 14 digits, Luhn |
| **FR** n° allocataire CAF, n° TVA intracom. | Format + label context |
| **FR** code postal + commune | `NNNNN` + uppercase city, address context |
| Phone | `libphonenumber-js` (MIT) with a default region |
| Email, URL, IP | Regex |
| Dates | Multi-format date parser. Flagged as **DOB** when a birth-related label is nearby, otherwise "date" (configurable) |
| Postal code + city | Locale regex + optional gazetteer |
| Vehicle plates, passport / ID numbers | Locale regex + label context |

Normalization makes regexes robust to OCR noise: strip spaces and dashes inside numbers, map `O→0`, `l/I→1`, `S→5` in numeric contexts, and allow a line break in the middle of a number.

### 5.3 Layer 2 — Label/context (layout-aware key → value)
Tax forms are heavily templated. A curated multilingual label lexicon (`Name`, `Vorname`, `Anschrift`, `Steuer-ID`, `Identifikationsnummer`, `Geburtsdatum`, `IBAN`, `Arbeitgeber`, `Ehegatte`, `Kind`, `Nom`, `Adresse`, `SSN`…) is used to find **label tokens**. The value is whatever sits to the **right on the same line**, or **directly below in the same column**, or in the same form cell. This catches PII that no regex or NER would flag on its own, for example a bare surname in a form box.

The same layer covers the **address-block heuristic**: the top-left window region of German/EU letters (DIN 5008 address field) holds the recipient's name and address. Flag the whole block.

### 5.4 Layer 3 — ML NER in the browser
Runs through **transformers.js** (Apache-2.0) on **ONNX Runtime Web** (MIT), with WebGPU and a WASM fallback, using quantized int8 models.

Candidates (licenses must be verified per model before shipping):
- **GLiNER** (code Apache-2.0, e.g. `urchade/gliner_multi_pii-v1`). Zero-shot NER: we pass it the labels we care about (`person`, `address`, `organization`, `tax id`, `bank account`, `date of birth`…). Multilingual, and labels can be changed without retraining. ONNX exports and a JS runtime are available. **Primary candidate.**
- A multilingual BERT NER (PER/LOC/ORG), for example the `Xenova/bert-base-multilingual-cased-ner-hrl` lineage. Smaller and faster, used as a second opinion.
- Later: fine-tune a small model on synthetic tax documents (§10).

NER runs over the normalized text in overlapping windows (512 tokens with 128 overlap), and the windows are merged. Threshold is low (recall first).

### 5.5 Layer 4 — Gazetteers
Open name lists (first and last names by country, street suffixes like `-straße`, `-weg`, `rue`, `Street`), compressed into a Bloom filter or FST. Used to **boost** NER and context hits, and to catch capitalized name tokens next to known PII.

### 5.6 Layer 5 — Propagation (big recall win)
Once a string is confirmed as PII anywhere, search the **whole document** for every other occurrence:
- Exact, case-insensitive, and whitespace- or hyphen-insensitive matches.
- Name variants: `Max Mustermann` → `Mustermann`, `M. Mustermann`, `MUSTERMANN, MAX`, `Mustermann Max`.
- Number variants: `DE89 3704 0044 0532 0130 00` ↔ `DE89370400440532013000`, plus partial masks (`…3000`).
- Fuzzy match (edit distance ≤ 1–2, depending on length) on OCR tokens to absorb OCR errors.

### 5.7 Layer 6 — Human review (required)
- Every detection is drawn as a colored overlay by type, with confidence and which detector found it.
- Accept or reject per item, per type, or "all occurrences of this value".
- **Draw a box manually.** **Text search → redact all matches.**
- Lasso a region to "redact everything in this area".
- **Paranoid mode:** redact *all* text except an allowlist (form labels, currency amounts, years). This suits sharing a tax return for help, where the structure and numbers matter but the identity doesn't.
- Per-category toggles, e.g. keep amounts, redact dates.

### 5.8 Policy: what counts as PII
**v1 scope: United States and France.** Languages are English and French.

Target documents:
- **US:** Form 1040 and schedules, W-2, the 1099 family (INT, DIV, NEC, MISC, B, R), 1098, W-9, 1095, state returns, IRS notices, bank and brokerage statements.
- **FR:** avis d'imposition, déclaration 2042 / 2044 / 2047, bulletin de paie, attestation fiscale, relevé bancaire / RIB, IFU.

Default redact set: person names (taxpayer, spouse, dependents, preparers, employer contacts), addresses, all government IDs and tax numbers, bank, card and routing numbers, phone, email, DOB, signatures (image regions), handwriting, QR codes and barcodes, photos and faces. QR codes and barcodes matter here: the French avis d'imposition carries a 2D-Doc code that encodes the taxpayer's identity. Detect them with ZXing-wasm (Apache-2.0).

**Kept visible by default: monetary amounts**, tax years, form and box labels, and generic form text.
- An amount is a number that has currency formatting (`$1,234.56`, `1 234,56 €`, `1234`) **and** sits in an amount context: a form box or line with an amount label, or a column headed `Montant`, `Amount`, or `$`.
- A number that matches an ID recognizer, or sits next to an ID label, is **always redacted, even if it looks like an amount**. Redaction wins every conflict.
- Note for users: specific amounts (e.g. an exact salary) can still be quasi-identifying when combined with other info. The UI shows an optional "round amounts" toggle.

Configurable: employer or organization names (often identifying through the EIN/SIRET, which is always redacted), dates other than DOB, and the tax office or IRS service center address.

---

## 6. Redaction: no leaky black boxes

### 6.1 Why naive redaction leaks
Drawing a black rectangle annotation or shape over a PDF leaves underneath it:
- the text in the content stream (copy/paste or `pdftotext` recovers it),
- the image pixels under the box,
- annotations, form-field values (AcroForm/XFA), comments,
- metadata (Info dict, XMP), document title, author,
- bookmarks, structure tree / alt text, named destinations,
- embedded files, JavaScript, optional-content layers, thumbnails,
- **incremental-update history** (older revisions of the file are still inside it),
- font subsets and glyph-width info (can leak characters or lengths).

### 6.2 Chosen approach: **Rasterize → burn → rebuild** (default, safest)
1. Render each page to a bitmap at 200–300 DPI (PDF.js, in a worker).
2. Paint **fully opaque** rectangles into the pixel buffer for every accepted span. Pad each box (e.g. +2 px plus ascender/descender height) so anti-aliased edges and descenders don't leak. Never blur or pixelate, since both can be reversed.
3. Optional: put a type label inside the box (`[NAME_1]`, `[IBAN]`) for readability.
4. Encode the page as PNG (lossless, good for text) or JPEG (for photos), and build a **brand-new PDF** with `pdf-lib` (MIT): one image per page, original page size, **no metadata** (explicitly blank Producer/Creator), no outline, no annotations, no forms.
5. Optional: **re-OCR the redacted bitmap** and add an invisible text layer so the output can be searched and copied. This layer comes from the *redacted* pixels, so it can't contain redacted text.

Result: the output file is built only from post-redaction pixels. All the leak paths in §6.1 disappear because the new file is never derived from the original structure.

Trade-offs: bigger files (mitigate with grayscale or 1-bit for text-only pages, plus JPEG for photos), no vector text (partly restored by step 5), and some loss of crispness at 200 DPI.

### 6.3 Vector redaction (rejected)
MuPDF.js `applyRedactions` would preserve vector text, but it's AGPL-3.0 and has glyph-removal edge cases. **Dropped:** image output plus an OCR layer is acceptable, and the primary output is text anyway.

### 6.4 Length leakage
A box sized to the redacted word still reveals the word's length, and on proportional fonts that can narrow down short names. Option: **normalize box widths**, e.g. extend each box to the full field or cell, or round up to fixed buckets. Default is on for names.

### 6.5 Primary output: LLM-ready anonymized text → see §6A

---

## 6A. LLM export (primary output)

### 6A.1 Text extraction must be *better* than for redaction
A redacted image only needs correct boxes. Text for an LLM needs correct **content and structure**.
- **Fillable-form values.** Fillable PDFs (IRS forms and many payslips) keep their data in **AcroForm field values**, not in the page text. Read them with PDF.js `getFieldObjects()` / annotation data and put each value where its widget sits. Without this, the most important data would be missing.
- **Form templates.** For known forms (1040, W-2, the 1099 family, 2042, avis d'imposition, bulletin de paie), map regions or field names to semantic keys, e.g. `W-2 Box 1 – Wages, tips, other comp: 85,000.00`. That is far more useful to an LLM than a flattened soup of numbers in reading order.
- **Unknown documents** fall back to layout-preserving Markdown: headings, key: value lines, and tables reconstructed from token alignment.
- **Only visible text.** Hidden text (white or covered text, metadata, attachments) is excluded, because only native tokens confirmed by OCR or rendering are used. This also blocks **prompt injection** hidden inside documents.

### 6A.2 Placeholder design
| Choice | Decision | Why |
|---|---|---|
| Tags vs. fake surrogate values | **Tags** (`[[PERSON_1]]`) by default, surrogates optional | With tags, a leaked real value is obvious on review and reverse-mapping is unambiguous. Fake names can collide with real text and hide misses. |
| Delimiters | `[[…]]`, uppercase, no spaces | Unlikely to occur naturally. LLMs tend to copy them verbatim. Easy to find again with a fuzzy regex. |
| Roles over numbers | `[[TAXPAYER]]`, `[[SPOUSE]]`, `[[DEPENDENT_1]]`, `[[EMPLOYER_1]]`, `[[PREPARER]]` | Tax reasoning depends on *who is who*. Roles come from form context (1040 name lines, the dependents table, W-2 box e/c) or the user assigns them in review. |
| IDs | `[[SSN_TAXPAYER]]`, `[[EIN_EMPLOYER_1]]`, `[[NIR_DECLARANT_1]]` | Keeps the link between an ID and its owner without the value. |
| Consistency | One entity → one tag across **all documents in a session** | The same person shows up on the W-2, the 1099, and the 1040. Entity resolution uses name variants and shared IDs. |

### 6A.3 Generalize, don't just delete (keep what tax reasoning needs)
Deleting everything hurts the answers. Tax rules depend on attributes that can be kept in coarser form:

| Raw value | Exported as | Why it matters |
|---|---|---|
| Date of birth | `age at 31 Dec of tax year: 67` (optional: birth year) | Over-65 standard deduction, child tax credit age limits, French *demi-part* rules |
| Dependent DOB | age + relationship | CTC/ODC eligibility, *quotient familial* |
| Street address | dropped. **US state** / **FR département** kept, city optional | State tax, residency, local rules |
| ZIP / code postal | first 3 digits optional, else dropped | Rarely needed |
| Bank account / IBAN | `[[BANK_ACCOUNT_1]]` (+ country, e.g. `FR`) | Refund routing never needs the number |
| Employer | `[[EMPLOYER_1]]`, plus optional sector or state | Multi-state wages, related-party questions |
| Amounts, filing status, nb. de parts, checkboxes | kept as is | Core of the question |
| Civility (M./Mme, né/née) | dropped by default (it reveals gender) | Rarely relevant |

### 6A.4 Prompt wrapper
The export starts with a short preamble that tells the LLM the document is anonymized, explains what the tags mean, asks it to **reuse tags verbatim** and never guess the real values, and lists the generalized fields. Users can turn this off or edit it.

### 6A.5 Re-identification (local)
- The mapping `tag → real value` lives in the local PII vault (§6C), so tags stay the same across sessions and tax years.
- "Paste LLM answer → restore": swaps tags back to real values. The matching tolerates mutated tags (`[PERSON_1]`, `PERSON 1`, `Person_1`). Unknown tags get flagged.
- Spreadsheet re-identification (filled lead sheet) is covered in §6B.

### 6A.6 Residual risk (show it in the UI)
- **Quasi-identifiers.** Exact salary + state + employer sector + ages + filing year can narrow a person down even when every direct identifier is gone. Option: round amounts to the nearest \$100 / €100 for "general advice" questions.
- **Free text** in notices and letters (case numbers, letter references, notice IDs like `CP2000` plus a date): treat document reference numbers as IDs.
- **What leaves the device is up to the user.** Show a **final preview** with every replacement highlighted, plus a diff count by type, before the copy or download button is enabled.
- **The LLM provider's retention policy** still applies to whatever is sent. Mention this once in the UI and don't nag.

### 6A.7 Output formats
- `Markdown` (default, for pasting into a chat), `JSON` (a per-document array of `{form, field, label, value}` for agents and tools), and a plain-text fallback.
- Per-document sections with a document type header (`## W-2 (2025) – [[EMPLOYER_1]]`).
- The verification gate (§7) also runs on the text: no accepted PII string or variant may appear, and the detectors re-run on the final text.

---

## 6B. End-to-end workflow: lead sheet round-trip

**Goal:** the user (e.g. a tax preparer) loads a client's **lead sheet (XLSX)** plus all source documents. The app produces an **anonymized bundle** for an LLM (or any external tool). The LLM fills in the lead sheet. The user downloads the filled lead sheet, drops it back into the app, and gets the **same lead sheet with real PII restored**.

```mermaid
sequenceDiagram
  actor U as User
  participant A as letax (local)
  participant V as PII vault (local)
  participant L as LLM / external tool
  U->>A: Load client lead sheet XLSX + PDFs
  A->>V: Load client entities and tags (seed detection)
  A->>A: Detect, review, anonymize docs + lead sheet
  A->>V: Save new entities, tags, export manifest
  A->>U: Bundle ZIP: leadsheet_anon.xlsx + docs/*.md + PROMPT.md
  U->>L: Upload bundle, ask to fill the lead sheet
  L->>U: Filled lead sheet (XLSX, CSV or Markdown table)
  U->>A: Drop filled lead sheet
  A->>V: Look up tags for this client
  A->>A: Re-identify, diff vs. original, validate
  A->>U: leadsheet_final.xlsx (real PII restored)
```

### 6B.1 Anonymizing the lead sheet (input XLSX)
XLSX files leak in more places than their visible cells:

| Leak path | Handling |
|---|---|
| Cell values (shared strings, inline strings) | Same detector ensemble, plus column-header context (`Name`, `SSN`, `Nom`, `N° fiscal`) as label context |
| `docProps/core.xml` and `app.xml`: creator, lastModifiedBy, company, title | Blank them |
| Comments, threaded comments, and their **authors**; notes | Anonymize the text, replace the authors |
| Hidden or very-hidden sheets, hidden rows and columns | Process them like visible ones (the LLM will see them) or drop them, per option |
| Defined names, data validation lists, conditional formatting text | Scan them |
| Headers and footers (`&F`, client name) | Scan them |
| External links and paths (`C:\Users\jdupont\Clients\Martin\…`) | Remove them |
| Formula cached values and formula string literals | Scan them, keeping formula structure |
| Pivot caches, query tables, custom XML, embedded objects and images | Drop them by default |
| Macros (`.xlsm`, VBA) | Reject, or strip with a warning |
| File name | The output is always renamed `leadsheet_anon.xlsx` |

Implementation: unzip the file (JSZip), **patch the XML parts surgically** (replace PII strings inside `sharedStrings.xml`, sheet XML, and comments; blank docProps; delete the risky parts and their relationships), then rezip. This keeps styles, formulas, column widths, and layout intact, so the LLM sees the same structure. The verification gate byte-scans **every** XML part in the output.

### 6B.2 Bundle for the LLM
`letax_bundle_<clientTag>_<date>.zip` (or 3 loose files for ChatGPT/Gemini):
- `leadsheet_anon.xlsx`
- `docs/01_W-2_[[EMPLOYER_1]].md`, … (or combined `documents.md`), where each document has a short citable ID (`[DOC-1] US Form W-2`, `[DOC-2] FR Avis d'imposition`, …) and real filenames are omitted.
- `PROMPT.md`, which tells the LLM to:
  - fill the lead sheet from the docs;
  - **keep all `[[TAGS]]` verbatim**;
  - **express combined/converted figures as Excel formulas** (e.g. `=85000+43400`, `=B12*'2025 Cheatsheet'!D5`) in input cells rather than hardcoded totals;
  - **cite `[DOC-n]` + box/line** in the `Reference` column (or cell notes) for every filled figure so team members can audit it;
  - not add, rename, or reorder sheets, rows, or columns;
  - not overwrite existing template formulas;
  - return an `.xlsx` file;
  - list any assumptions or open items in a separate `Notes` sheet.
- A single-file fallback, `bundle.md` (everything concatenated, lead sheet rendered as Markdown tables), for LLMs that can't take ZIP or XLSX uploads.

### 6B.3 Re-identifying the filled lead sheet
Accepted inputs: `.xlsx` (preferred), `.csv`, or a pasted Markdown table.

Two modes:
1. **Patch mode** (default when the LLM returns XLSX): unzip, then replace tags with real values in every text part (shared strings, inline strings, comments, headers and footers, sheet names, defined names). Rich-text runs are normalized first, so a tag split across runs still matches.
2. **Merge-into-original mode** (for when the LLM's tooling, e.g. a Python sandbox, rewrote the file and lost formatting or formulas): read values **and new formulas** (`<f>` / `=...`) from the returned file by sheet and cell address, write them into a copy of the **original** lead sheet, then re-identify. Existing template formulas remain locked and protected.

Correctness details:
- **Formula support & recalculation.** Empty/input cells accept new Excel formulas (`<f>`) authored by the LLM (after a safety check rejecting external workbook links or `WEBSERVICE`/`HYPERLINK` URLs). Set `<calcPr fullCalcOnLoad="1"/>` in `xl/workbook.xml` so Excel recalculates all formulas on open.
- **Audit reference restoration.** Resolve `[DOC-1]`, `[DOC-2]`, … citations in `Reference` cells and comments back to the original local filenames (e.g. `2025_W2_Jean_Dupont.pdf`) so team members can audit every figure without ever exposing filenames to the LLM.
- **Type preservation.** IDs restored into cells are written as **text** with the `@` format, so leading zeros survive (ZIP `02134`, code postal `01000`, SSN `012-…`) and Excel doesn't turn them into numbers or dates.
- **XML escaping** of restored values (`&`, `<`, quotes, accented characters).
- **Fuzzy tag matching** for mutated tags (`[PERSON_1]`, `Person 1`, `[[person_1]]`). Ambiguous matches are surfaced for confirmation.
- **Unknown tags** (ones the LLM made up, e.g. `[[SPOUSE_SSN]]` when no spouse exists) are flagged and left in place.
- **Generalized values aren't reversible.** An age doesn't map back to a DOB. If the lead sheet needs the DOB, the user chooses to fill it from the vault: the original DOB is restored wherever the LLM wrote the `[[DOB_TAXPAYER]]` tag. The prompt tells the LLM to write the tag, not the age, in ID/DOB cells.
- **Review diff.** Before download, show a cell-level diff between the original lead sheet and the result: cells filled, cells changed outside the input range, formulas overwritten, sheets added. Warn about anything unexpected.
- **Final check:** no `[[…]]` tokens remain, unless the user accepts them.

### 6B.4 Lead sheet templates (configurable per year)
A **template** is a small config file stored alongside the lead sheet. It labels each cell with a role:

| Cell role | Example | What the app does with it |
|---|---|---|
| `input` | `Income!C12` "W-2 wages – taxpayer" | Listed explicitly in the prompt as a cell to fill (with a description and expected type); allowed to change on return |
| `pii` | `Cover!B3` "Client SSN" | Pre-filled with a tag (`[[SSN_TAXPAYER]]`) before export; restored from the vault on return |
| `formula` / `locked` | `Summary!F40` | The LLM is told not to touch it; overwrites are flagged on return; merge mode never copies it |
| `label` | headers | Used as anchors (see below) |

**Why it helps:**
1. **The prompt gets precise.** Instead of "fill the lead sheet", the LLM gets a checklist: *"`Income!C12` = W-2 Box 1 for [[TAXPAYER]], number, USD"*. That cuts down on guessing and on writes to the wrong cell.
2. **Return validation.** Only `input` cells may change. Formula overwrites, edits outside the inputs, and wrong types (text in a number cell) get flagged.
3. **Coverage report.** "34/41 inputs filled; 7 left empty: …" makes gaps visible at a glance.
4. **Merge mode becomes exact.** Copy back the `input` cells only, leaving everything else as in the original.

**Keeping it configurable from year to year:**
- **Auto-derive a draft template** from signals already in the sheet: unlocked cells (Excel protection `locked=false`), input-style fill colors, empty cells next to a label, and the absence of a formula. Best of all, **diff an empty lead sheet against a filled one**: the cells that changed are the inputs.
- **Anchor cells by label, not address.** Store `{sheet, rowLabel, colLabel}` alongside the address. When next year's sheet shifts rows, the template re-binds by label and flags anything it can't match, so you only fix the differences.
- An editor UI lets you click cells to set their role, description, and type, then save the template as `leadsheet_template_<year>.json`.

### 6B.5 LLM target notes (ChatGPT, Gemini)
Behavior differs by product and plan and changes often, so it needs testing.
- **ChatGPT** (with data analysis): accepts `.zip` and `.xlsx` uploads and can return a generated `.xlsx`. It usually rewrites the file with openpyxl, which can drop formatting, data validation, or charts. **Merge-into-original mode** covers this.
- **Gemini** (app): accepts `.xlsx` and reportedly `.zip` with limits (e.g. a small number of files per archive), but nested spreadsheets inside a ZIP are less reliable than loose files. Returning a downloadable `.xlsx` is less predictable than with ChatGPT; it may go through Google Sheets export or a table output. **CSV/Markdown table import** covers this.
- **Default bundle layout is therefore "loose files"**, which works for both:
  1. `leadsheet_anon.xlsx`
  2. `documents.md`: all anonymized documents in **one** file, to stay under per-upload file limits
  3. `PROMPT.md`, or the prompt pasted directly into the chat

  The ZIP is still offered as an option.

### 6B.6 Step 4 output verification (local post-LLM audit)
Before a preparer signs off on `leadsheet_final.xlsx`, `letax` runs automated local checks on the LLM's returned sheet (powered by a zero-dependency MIT recursive formula evaluator in `src/xlsx/formula-eval.ts` — see [FORMULA_EVALUATOR.md](./FORMULA_EVALUATOR.md) — so GPLv3 engines like HyperFormula are avoided):
1. **Number grounding:** trace every literal number and every operand inside LLM-written formulas (e.g. `=85000+43400`) back to the cited `[DOC-n]` (or any document) in `documents.md`. Unmatched numbers are flagged `"Unverified — check source"`.
2. **Role / column swap check:** verify figures from `[[SPOUSE]]` documents aren't placed in `[[TAXPAYER]]` (`Declarant 1` / `"T"`) columns/rows and vice versa.
3. **Built-in FX rate & tax-year sanity guard:** flag EUR ↔ USD cells where an LLM hardcoded an exchange rate instead of referencing the workbook's `Cheatsheet` / `Input Sheet` FX cells, flag raw `€` amounts written into `USD` columns without conversion, warn on wrong-year documents (e.g. a `2024` form mixed into a `2025` packet) or prior-year cheatsheet tab references, and scan for Excel formula errors (`#REF!`, `#VALUE!`, `#NAME?`, `#DIV/0!`).
4. **Generalized-value & type check:** flag if a generalized age (`41`) or state (`MA`) was written into a `DOB` / full-address cell instead of `[[DOB_TAXPAYER]]` / `[[ADDRESS_TAXPAYER]]`, or if edits occurred outside `input` tabs/cells.
5. **Prior-year ("SALY") rollover & missing-document radar:** when a prior-year lead sheet or Vault manifest is loaded, compare prior-year recurring employers, payers, rental properties, PFICs, and foreign accounts (`FBAR` / `3916`) against current-year documents to flag missing client documents before export and during Step 4 review.
6. **Coverage & `Notes` audit:** report `"X / Y expected input cells filled"` and surface items from the LLM's `Notes` sheet.
7. **Two-model cross-check & exception review UI (§6B.7):** drop both a ChatGPT-filled and a Gemini-filled output (`.xlsx`, `.csv`, or Markdown table) to normalize, compare, and resolve disagreements in one queue.

### 6B.7 Two-model compare & exception review UI
- **Normalized comparison:** Both outputs are normalized against the original workbook (re-identifying `[[TAGS]]` and ignoring unchanged template labels/formulas). Numbers (`128400` vs `$128,400.00`) and formulas with identical evaluated totals (`=85000+43400` vs `=43400+85000`) are reconciled cleanly via `WorkbookFormulaEvaluator` (`src/xlsx/formula-eval.ts`).
- **Three-bucket queue (defaults to Exceptions First):**
  - **Agreed (green):** Identical values/evaluated totals → auto-selected, quick sign-off.
  - **Conflicts (red):** Differing numbers, differing formula totals, or `Declarant 1`/`2` mismatches.
  - **One-sided (amber):** Filled by one model, left blank by the other (catches silent omissions).
- **Per-row context & resolution:** Each row displays `Sheet!Cell`, row/column label context, both models' formulas + evaluated totals, resolved `[DOC-n]` real filenames, and number-grounding/FX status, with **Use A**, **Use B**, or inline **Edit** controls plus a side-by-side `Notes` drawer.
- **Export gate:** Download of the single merged `leadsheet_final.xlsx` enables once all red conflicts are resolved (or explicitly overridden) and locked-formula overwrites remain blocked.

### 6B.8 Unified 4-step preparer UX & unified PDF + XLSX review
Rather than splitting PDFs and spreadsheets across disconnected tabs, the primary UI follows the linear **4-Step Preparer Journey** (with standalone plain-text Q&A kept as a secondary mode):
1. **Client & Files:** Pick Vault client + drop PDFs/scans, current `leadsheet.xlsx`, and optional prior-year SALY lead sheet in one dropzone.
2. **Review PII & Entities:** Review detections and assign roles across *both* PDFs/images and `.xlsx` cells in a single shared session graph so role/entity edits apply everywhere at once.
3. **Export LLM Bundle:** Preview, pass text + XML gates, and export `leadsheet_anon.xlsx` + `documents.md` + `PROMPT.md`.
4. **Verify, Compare & Restore:** Drop single- or dual-model outputs, review grounding/FX/SALY checks and conflicts, and export `leadsheet_final.xlsx`.

---

## 6C. Local PII vault

**What it is:** a local, per-client record of every piece of PII the app has seen, plus the tag mapping. It never leaves the device unless the user exports it.

### 6C.1 Contents
```ts
type Client  = { id: string; label: string; jurisdiction: 'US'|'FR'|'both'; createdAt; updatedAt };
type Entity  = { id; clientId; role: 'TAXPAYER'|'SPOUSE'|'DEPENDENT'|'EMPLOYER'|'PREPARER'|'BANK'|…;
                 index?: number; tag: string /* [[DEPENDENT_1]] */; displayName: string };
type PiiItem = { id; entityId; type: 'NAME'|'SSN'|'NIR'|'EIN'|'IBAN'|'ADDRESS'|'DOB'|'PHONE'|'EMAIL'|…;
                 value: string; normalized: string; variants: string[]; tag: string /* [[SSN_TAXPAYER]] */;
                 sources: { docHash: string; docName: string; page: number; bbox: Rect; detector: string }[];
                 firstSeen; lastSeen; confirmedBy: 'user'|'auto' };
type Export  = { id; clientId; createdAt; files: { name; sha256 }[]; tagsUsed: string[]; appVersion };
type Reident = { id; clientId; createdAt; inputSha256; outputSha256; unknownTags: string[] };
```

### 6C.2 What it's used for
1. **Stable tags** across sessions and tax years. `[[TAXPAYER]]` is always the same person for this client.
2. **Detection seeding (big recall win).** Every known PII value and variant for the client is searched for in new documents before any other detector runs. Last year's SSN, the spouse's name, and the old address all get caught automatically.
3. **Cross-client guard.** Values from *other* clients are also searched for. A hit means a document was probably misfiled into this client, and the user gets a warning.
4. **Re-identification** of LLM outputs at any later time.
5. **Audit trail.** For each export: what was sent, when, file hashes, and which tags. For each re-identification: input and output hashes and any unknown tags. No document content is stored, only the PII items and hashes.
6. **Review UI.** Browse, edit, merge, and delete entities and PII items per client.

### 6C.3 Storage
- **IndexedDB** (via Dexie, Apache-2.0) in the app's origin, on this device only.
- **Encryption at rest is on by default.** The vault is encrypted with AES-GCM (WebCrypto) using a key derived from a passphrase (Argon2id via hash-wasm, MIT). The passphrase is asked for once per session, and the key is held in memory as a non-extractable `CryptoKey`. Users can opt out ("no passphrase") for convenience; the UI warns that the PII is then stored unencrypted.
- **Backup / portability:** export or import a `.letaxvault` file (always encrypted). On Chromium, the File System Access API can optionally sync to a user-chosen file.
- **Durability:** request `navigator.storage.persist()` so the browser doesn't evict the vault, and remind the user to back up.
- **Deletion:** delete a client (all their entities, PII items, and logs) or wipe the vault. Supports GDPR erasure obligations for French clients (the preparer is the data controller).
- **Origin-bound:** the vault is tied to the app's origin. If the app's URL or port changes, the data is not visible, so users should export and import. Document this, and serve from a fixed origin.

---

## 7. Verification gate (runs before every export *and* every re-identified download)

**Outbound (anonymized bundle):**
- **Text and Markdown:** none of the client's vault PII values or variants appear, and detectors re-run on the final text.
- **XLSX:** byte-scan every XML part after decompression (all of the client's vault PII); docProps are blank; no comment authors, external links, VBA, or custom XML remain.
- **Cross-client:** no other client's vault PII appears either.

**Inbound (re-identified lead sheet):** no unresolved tags (unless accepted), the type-preservation check on ID cells passes, and the diff has been reviewed.

**Redacted PDF (secondary output)**, export is blocked unless all of these pass:
1. **Structural:** the output PDF has no `/Info` values, no XMP, no `/AcroForm`, `/Annots`, `/Names` → `EmbeddedFiles`, `/JavaScript`, `/OpenAction`, `/Outlines`, `/StructTreeRoot`, and has exactly one revision (one `%%EOF`).
2. **Text re-extraction:** open the output with PDF.js, extract all text (the OCR layer, if added), and confirm that **none of the accepted PII strings** (or their normalized variants) appear.
3. **Re-detection:** run the full detector ensemble on the output again. Any new high-confidence hit gets surfaced for review.
4. **Byte scan:** decompress all streams and search the raw bytes for each PII string, in UTF-8, UTF-16BE, and PDFDocEncoding.
5. **Visual diff sanity:** every accepted box region in the output bitmap is ≥ 99% box color.

---

## 8. Tech stack

| Concern | Choice | License |
|---|---|---|
| Build / UI | Vite + TypeScript + Svelte (or Preact) | MIT |
| Workers RPC | Comlink | Apache-2.0 |
| PDF parse / render | PDF.js (`pdfjs-dist`) | Apache-2.0 |
| PDF write | pdf-lib | MIT |
| OCR | Tesseract.js (+ optional PaddleOCR ONNX) | Apache-2.0 |
| Image processing | OpenCV.js (optional) | Apache-2.0 |
| ML runtime | transformers.js + ONNX Runtime Web | Apache-2.0 / MIT |
| NER models | GLiNER multi-PII, multilingual BERT NER | verify per model |
| Phone numbers | libphonenumber-js | MIT |
| Barcodes / QR | zxing-wasm | Apache-2.0 / MIT |
| XLSX read / patch / write | JSZip (XML patching) + ExcelJS (merge mode, cell model) | MIT / MIT |
| CSV | Papa Parse | MIT |
| Local vault | Dexie (IndexedDB) | Apache-2.0 |
| Vault crypto | WebCrypto (AES-GCM) + hash-wasm (Argon2id) | built-in / MIT |
| Offline | Workbox / vite-plugin-pwa | MIT |

## 9. Licensing notes
- The repo is MIT. Every dependency above is permissive. MuPDF (AGPL) is explicitly excluded.
- Check each model's license on its model card before bundling (some PII NER models on HF are non-commercial, e.g. CC-BY-NC). Allowed: Apache-2.0, MIT, BSD, CC-BY.

## 10. Evaluation & example documents

Never use real people's documents in the repo. Every fixture is either a public-domain government sample with fictitious data, or generated by us.

### 10.1 Existing sources
| Source | What | License / status | Use |
|---|---|---|---|
| **IRS MeF ATS test scenarios** (irs.gov, "Tax Year Form 1040 Series… ATS Information") | Complete fictitious 1040 returns with W-2s, 1099s, and schedules, as PDFs, published yearly | US government work, public domain | **Best realistic US demo set** |
| **IRS blank fillable forms** (irs.gov/forms: f1040, fw2, f1099nec/int/div, f1098, fw9…) | Official AcroForm PDFs | Public domain | Fill with synthetic data → fillable-form test cases |
| **IRS VITA / Link & Learn training material** (Pub 4491 and practice scenarios) | Fictitious taxpayer interview sheets and docs | Public domain | Extra US scenarios |
| **Kaggle "Fake W-2 (US Tax Form) Dataset"** (also on HF as `singhsays/fake-w2-us-tax-form-dataset`) | ~2k synthetic W-2 images + ground truth, including noisy variants | CC0 | Scanned W-2 OCR and recall benchmark |
| **NIST Special Database 2/6** | Old structured 1040-era tax form scans with fictitious data | Public domain | Scan-quality stress test (dated layout) |
| **impots.gouv.fr blank cerfa forms** (2042, 2042-C, 2044, 2047) | Official blank PDFs | Public French administrative documents (check reuse terms; Licence Ouverte is typical) | Fill with synthetic data |
| **impots.gouv.fr "comprendre mon avis" pages** | Annotated specimen *images* of the avis d'imposition | Reference only; **don't redistribute** without checking | Layout reference for our generator |
| **service-public.fr bulletin de paie model** | Example payslip layout | Reference | Layout reference |

**France gap:** the DGFiP doesn't publish filled specimen avis d'imposition PDFs (an anti-fraud measure). We'll **generate our own** FR fixtures.

### 10.2 Synthetic generator (dev tooling, `tools/fixtures/`, can be Node or Python)
- **Fake identities** from Faker (MIT), locales `en_US` and `fr_FR`. IDs come from **reserved/invalid-but-well-formed ranges** so no real person can collide: SSN `987-65-4320…4329` (reserved for advertising), ITIN-formatted values, EINs with unassigned prefixes, NIRs with valid keys but fictitious commune codes, IBANs with valid mod-97 checksums on test bank codes.
- **US docs:** fill the official IRS AcroForms with pdf-lib, producing both the fillable version and a flattened version.
- **FR docs:** HTML/Typst templates that mimic the avis d'imposition, the 2042, the bulletin de paie, and a RIB/relevé bancaire, rendered to PDF. Includes a fake 2D-Doc barcode region.
- **Scan simulation:** Augraphy (MIT) for noise, skew, blur, JPEG artifacts, and fax/photocopy effects at 150–300 DPI.
- **Ground truth:** every PII span (type, role, value, page, bbox) plus the expected anonymized Markdown.
- **Adversarial set:** hidden/white text, prompt-injection text, text under images, form values that differ from the visible appearance, rotated pages, multi-document packets (W-2 + 1099 + 1040 for the same taxpayer, to test cross-document tag consistency).

### 10.3 Metrics
- Per-type **recall** (primary): ≥ 99% for IDs and bank details, ≥ 97% for names and addresses *before* human review. Plus precision.
- **Leak count** on the final text and PDF output (must be 0).
- **Amount retention:** ≥ 99.5% of amounts preserved unchanged.
- **Tag consistency:** the same entity gets the same tag across a document packet.
- **LLM utility check** (manual or optional): ask a fixed set of tax questions on the original vs. the anonymized version and compare the answers.

## 11. Risks

| Risk | Mitigation |
|---|---|
| NER misses unusual names | Propagation, label context, gazetteers, paranoid mode, human review |
| OCR errors split or garble IDs | Normalization, fuzzy propagation, checksum-tolerant search, 300 DPI |
| Large model download (100–300 MB) | Quantized int8 models, lazy-load, cache, "rules + OCR only" lite mode |
| Slow on big documents | Workers, page-level parallelism, WebGPU, progressive results |
| Memory on 100+ page PDFs | Stream page by page, release bitmaps, cap DPI |
| False sense of security | Clear UI copy: "Review every page." Verification report shown at export |

## 12. Download size budget

All sizes are approximate (pre-compression unless noted) and must be measured during M5/M6. Everything downloads **once**, gets cached by the service worker, and then works offline.

| Component | Size | Needed for |
|---|---|---|
| App code + PDF.js + pdf-lib + libphonenumber | ~2–3 MB (~1 MB gzipped) | Always |
| Tesseract.js core (WASM) | ~3–5 MB | OCR |
| OCR language data `eng` + `fra` (`tessdata_fast` → `best`) | ~5 MB → ~25 MB | OCR |
| ONNX Runtime Web WASM (WebGPU build is larger) | ~10–25 MB | NER |
| Name and street gazetteers (US + FR, compressed) | ~2–5 MB | Always |
| GLiNER multi-PII (mDeBERTa-v3-base), int8 | ~300–350 MB (fp32 ≈ 1.1 GB) | NER, primary |
| GLiNER small/medium English-focused, int8 | ~150–200 MB | NER, alternative |
| CamemBERT-NER (French), int8 | ~110 MB | NER, FR second opinion |
| DistilBERT / BERT NER (English), int8 | ~65–110 MB | NER, EN second opinion |

**Why the NER models are big:** multilingual transformers have a 250k-token vocabulary. In mDeBERTa the embedding table alone is about 190M of the model's roughly 280M parameters. int8 quantization brings this down to about 1 byte per parameter.

**Shrinking options:**
1. **Vocabulary trimming.** Keep only the tokens that appear in English and French text and drop the corresponding rows from the embedding table. This can roughly halve to third the multilingual model (→ ~100–150 MB int8). Accuracy needs to be re-checked afterwards.
2. **Lazy loading.** The app is usable right away with rules, context, propagation, and OCR. NER downloads in the background or on demand.
3. **Per-language loading.** Only fetch the FR model when French text is detected.
4. **A smaller model trained on our synthetic data** (later): a ~20–60M-parameter model → ~25–60 MB int8.

**Tiers presented to the user:**

| Tier | First-load download | Contents |
|---|---|---|
| Lite (default on first load) | ~15–35 MB | Rules + label context + propagation + OCR (eng/fra). Covers most of the structured US/FR form fields. |
| Standard (downloads in the background after Lite is ready, then switches on automatically) | ~150–200 MB | Lite + one trimmed or small NER model |
| Max recall (opt-in) | ~400–500 MB | Lite + GLiNER multi-PII + FR and EN second-opinion models |

Because US and French tax forms are heavily templated, the **Lite** tier already catches the IDs, addresses, and most names through label context. NER mainly helps with free text: letters, notices, and names that appear outside labeled fields.

## 13. Decisions & open questions
**Decided:**
- v1 jurisdictions: US + France. Languages: EN + FR.
- **End goal:** lead sheet (XLSX) + source docs → anonymized bundle → LLM fills the lead sheet → re-identify the filled lead sheet locally (§6B).
- Primary output: anonymized LLM-ready text and XLSX. A redacted image PDF is secondary.
- Placeholders are tags (`[[…]]`); surrogates may come later.
- Amounts stay visible by default.
- Image + OCR-text PDF output is acceptable. **MuPDF dropped.**
- Model download: **Lite first, Standard downloads in the background.**
- Mappings and PII records are **saved locally** in a per-client vault (§6C).

**Open:**
1. Vault encryption: on by default with a passphrase, or no passphrase by default? *(deferred)*
2. Prompt wrapper content: company policies and preferences. To be derived from example lead sheets (empty + filled) and anonymized documents.
3. Hands-on test of ChatGPT vs. Gemini upload and return behavior with a real (anonymized) bundle.
