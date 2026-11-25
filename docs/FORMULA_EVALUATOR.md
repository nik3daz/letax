# Lightweight Formula Evaluator (`src/xlsx/formula-eval.ts`)

## Why an Internal Evaluator?
`letax` is distributed under the permissive **MIT** license and operates 100% locally in the browser (`connect-src 'self'`). Full-featured spreadsheet calculation engines in JavaScript (such as HyperFormula) use **GPLv3** or commercial dual-licensing, which would contaminate `letax`'s MIT bundle.

Meanwhile, when ChatGPT or Gemini generates or modifies `.xlsx` files via Python (`openpyxl`) or table exports, newly written `<f>` formula elements frequently **omit cached `<v>` values** until Excel opens the file. To verify Step 4 outputs locally in the browser—specifically:
1. Reconciling two models' outputs (`=85000+43400` from ChatGPT vs. `128400` or `=43400+85000` from Gemini),
2. Checking section subtotals and tax/proration formulas in-browser, and
3. Extracting numeric literals and cross-sheet cell references for **number grounding** and **FX-rate sanity checks**,

`letax` ships a compact, zero-dependency recursive-descent evaluator in [`src/xlsx/formula-eval.ts`](../src/xlsx/formula-eval.ts) paired with OOXML shared-formula expansion in [`src/xlsx/xml-utils.ts`](../src/xlsx/xml-utils.ts).

> **Important:** On final export (`leadsheet_final.xlsx`), `letax` always sets `<calcPr fullCalcOnLoad="1"/>` in `xl/workbook.xml` so desktop Excel performs its own authoritative recalculation of every formula when the preparer opens the workbook.

---

## What Is Covered Today

### 1. Literals, Types, & Coercions
- **Numbers:** integers, decimals, scientific notation (`1.5E-3`), currency-formatted strings in expression comparison (`$128,400.00` ↔ `128400`).
- **Strings:** double-quoted literals (`"Declarant 1"`) with Excel `""` escaped quotes.
- **Booleans:** `TRUE`, `FALSE` (both bare keywords and `TRUE()` / `FALSE()` calls).
- **Blank cells:** coerce to `0` in numeric context, `""` in string context, and `FALSE` in boolean context; ignored inside range aggregations (`SUM`, `AVERAGE`, `MIN`, `MAX`) matching Excel semantics.
- **Excel error literals:** `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#NUM!`, `#N/A`, `#NULL!`, plus `#CYCLE!` for circular references.

### 2. Cell, Sheet, Shared-Formula, & Defined-Name References
- **Single cells & ranges:** relative (`A1`), mixed (`$A1`, `A$1`), and absolute (`$A$1`) references and rectangular ranges (`C33:C37`, `$B$2:$D$10`).
- **Cross-sheet references:** unquoted (`Sheet2!B4`) and single-quoted sheet names containing spaces, punctuation, or escaped apostrophes (`'2025 Cheatsheet'!$D$5`, `'Input Sheet'!A29`).
- **OOXML shared formulas (`<f t="shared" si="0"/>`):** master formulas (`ref="B10:B30" si="0"`) are automatically shifted by `(dCol, dRow)` onto follower cells while respecting `$` anchors, string literals, and quoted sheet names (`shiftFormulaReferences` in [`src/xlsx/xml-utils.ts`](../src/xlsx/xml-utils.ts)).
- **Simple workbook `<definedName>` aliases:** workbook-scoped single-cell and range aliases (`FX_EUR_USD -> '2025 Cheatsheet'!$D$5`).

### 3. Operators (Standard Excel Precedence)
1. Unary `+`, `-` (e.g. `+Q19*(1-(R22/R21))`)
2. Postfix `%` (`15%` → `0.15`)
3. Exponentiation `^`
4. Multiplicative `*`, `/` (returns `#DIV/0!` on division by zero)
5. Additive `+`, `-`
6. String concatenation `&`
7. Comparisons `=`, `<>`, `<`, `<=`, `>`, `>=` (**case-insensitive** on strings, matching Excel)

### 4. Built-In Excel Functions (`SUPPORTED_EXCEL_FUNCTIONS`)
| Category | Supported Functions | Notes |
|---|---|---|
| **Math & Rounding** | `SUM`, `PRODUCT`, `ABS`, `SIGN`, `ROUND`, `ROUNDUP`, `ROUNDDOWN`, `INT`, `TRUNC`, `MOD`, `POWER`, `SQRT` | `ROUND` rounds half away from zero; `INT` and `MOD` follow Excel negative-number floor semantics. |
| **Aggregation & Conditional** | `AVERAGE`, `MIN`, `MAX`, `COUNT`, `COUNTA`, `SUMIF`, `COUNTIF` | `SUMIF` / `COUNTIF` support exact string/number matching (`"T"`, `"S"`, `2025`) and comparison criteria (`">0"`, `"<=1000"`, `"<>0"`, `""`). |
| **Logical & Error Handling** | `IF`, `IFS`, `AND`, `OR`, `NOT`, `TRUE`, `FALSE`, `IFERROR`, `IFNA`, `ISBLANK`, `ISNUMBER`, `ISTEXT`, `ISERROR` | `IF`, `IFS`, `IFERROR`, and `IFNA` **short-circuit** untaken branches so guarded divisions (`IF(B2<>0, A2/B2, 0)`) never spuriously error. |
| **Dates (1900 Serial)** | `DATE`, `YEAR`, `MONTH`, `DAY` | Implements Excel's 1900 serial date system (including historic `1900-02-29` serial `60` compatibility and day-zero idioms such as `DATE(YEAR(H11), 1, 0)` for Dec 31 of the prior year). |

### 5. Static Formula Inspection (`inspectFormula`)
`inspectFormula(formula)` parses the AST without evaluating cells and returns:
- `numericLiterals`: every literal number written directly in the formula (for Step 4 source-document grounding and hardcoded FX-rate detection).
- `references`: every cell/range and sheet referenced (for checking whether FX conversions properly point to `'2025 Cheatsheet'`).
- `functions` & `unsupportedFunctions`: every Excel function used and any function outside `SUPPORTED_EXCEL_FUNCTIONS`.

---

## What Is NOT Covered Yet (and Fallback Behavior)

The following Excel features are intentionally out of scope for v1:
- **Lookup & reference functions:** `VLOOKUP`, `HLOOKUP`, `XLOOKUP`, `LOOKUP`, `INDEX`, `MATCH`, `OFFSET`, `INDIRECT`, `CHOOSE`
- **Multi-criteria conditionals:** `SUMIFS`, `COUNTIFS`, `AVERAGEIF`, `AVERAGEIFS`, `MINIFS`, `MAXIFS`
- **Dynamic array / spill formulas & `LAMBDA`:** `FILTER`, `UNIQUE`, `SORT`, `SEQUENCE`, `LET`, `LAMBDA`, `XLOOKUP` spill ranges (`A1#`)
- **Structured Excel Table references:** `Table1[[#This Row],[Amount]]`
- **Text / Financial / Statistical extras:** `LEFT`, `RIGHT`, `MID`, `TEXT`, `VALUE`, `EDATE`, `EOMONTH`, `NPV`, `IRR`, `PMT`
- **3D sheet spans & external workbooks:** `SUM(Jan:Dec!B5)` and `[OtherBook.xlsx]Sheet1!A1` (external workbook links are intentionally blocked/stripped for security and privacy)

### Graceful Fallback Behavior
When `evaluateCell()` encounters a function not in `SUPPORTED_EXCEL_FUNCTIONS`:
1. It records the function name in `result.unsupportedFunctions` (never silently guessing a wrong number).
2. If the cell already has a cached `<v>` value saved by Excel in the `.xlsx` XML, `evaluateCell()` returns that cached value and sets `usedCachedFallback: true`.
3. If no cached `<v>` value exists (e.g., an LLM authored a brand-new `XLOOKUP` formula without `<v>`), `evaluateCell()` returns `{ kind: 'error', code: '#NAME?', detail: 'Unsupported function: XLOOKUP' }` so the UI can show the raw formula string and mark evaluation as `"Needs Excel recalc"` rather than raising a false conflict.

---

## How to Expand Coverage Later
1. Add the uppercase function name to `SUPPORTED_EXCEL_FUNCTIONS` in [`src/xlsx/formula-eval.ts`](../src/xlsx/formula-eval.ts) (`_xlfn.` prefixes like `_xlfn.XLOOKUP` are stripped automatically by the tokenizer).
2. Add a `case '<FUNCTION_NAME>':` branch in `WorkbookFormulaEvaluator.evalCall()` (use `this.evalNode(...)` directly when you need raw `range` coordinates/matrices, such as `SUMIFS`, `INDEX`, `MATCH`, or `XLOOKUP`).
3. Add unit test cases in [`tests/unit/formula-eval.test.ts`](../tests/unit/formula-eval.test.ts) and move the function from "Not Covered Yet" to the table above.
