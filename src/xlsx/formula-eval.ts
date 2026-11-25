import JSZip from 'jszip';
import {
  type CellSnapshot,
  colIndexToLetters,
  colLettersToIndex,
  discoverWorkbookSheets,
  parseSharedStringsXml,
  parseWorksheetCells,
  splitCellRef,
} from './xml-utils';

/**
 * Lightweight, zero-dependency, MIT-licensed Excel formula evaluator for `letax`.
 *
 * Designed specifically for tax lead sheets (reconciling ChatGPT vs. Gemini formulas,
 * checking subtotals/totals when cached `<v>` values are absent, and extracting formula
 * operands/references for Step 4 audit & FX checks).
 *
 * See `docs/FORMULA_EVALUATOR.md` for full coverage and limitations.
 */

export type ExcelErrorCode =
  | '#DIV/0!'
  | '#VALUE!'
  | '#REF!'
  | '#NAME?'
  | '#NUM!'
  | '#N/A'
  | '#NULL!'
  | '#CYCLE!';

export type ScalarValue =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'blank' }
  | { kind: 'error'; code: ExcelErrorCode; detail?: string };

export type EvalValue =
  | ScalarValue
  | { kind: 'range'; sheet: string; startRef: string; endRef: string; values: ScalarValue[][] };

export interface EvaluatedCellResult {
  value: ScalarValue;
  usedCachedFallback: boolean;
  unsupportedFunctions: string[];
}

export interface FormulaInspection {
  /** Numeric literals appearing directly inside the formula (excluding cell coordinates like A1 or sheet names like '2025 Cheatsheet'). */
  numericLiterals: number[];
  /** Referenced single cells and ranges normalized with sheet names when explicit. */
  references: Array<{ sheet?: string; startRef: string; endRef?: string; raw: string }>;
  /** Uppercase Excel function names invoked in the formula. */
  functions: string[];
  /** Functions not implemented by the lightweight evaluator. */
  unsupportedFunctions: string[];
}

const EXCEL_ERRORS = new Set<string>([
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#NULL!',
  '#CYCLE!',
]);

export const SUPPORTED_EXCEL_FUNCTIONS = new Set<string>([
  // Math & rounding
  'SUM',
  'ABS',
  'ROUND',
  'ROUNDUP',
  'ROUNDDOWN',
  'INT',
  'TRUNC',
  'MOD',
  'POWER',
  'SQRT',
  'PRODUCT',
  'SIGN',
  // Aggregation & conditional
  'AVERAGE',
  'MIN',
  'MAX',
  'COUNT',
  'COUNTA',
  'SUMIF',
  'COUNTIF',
  // Logical & error handling
  'IF',
  'IFS',
  'AND',
  'OR',
  'NOT',
  'TRUE',
  'FALSE',
  'IFERROR',
  'IFNA',
  'ISBLANK',
  'ISNUMBER',
  'ISTEXT',
  'ISERROR',
  // Date (Excel 1900 serial system)
  'DATE',
  'YEAR',
  'MONTH',
  'DAY',
]);

const MAX_RANGE_CELLS = 10_000;
const MAX_EVAL_DEPTH = 128;

// ---------------------------------------------------------------------------
// Excel 1900 Serial Date Helpers (includes Excel's historic 1900-02-29 bug)
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;
const UTC_1899_12_31 = Date.UTC(1899, 11, 31);

export function dateToExcelSerial(year: number, month: number, day: number): number {
  let y = Math.trunc(year);
  if (y >= 0 && y <= 1899) y += 1900;
  const targetUtc = Date.UTC(y, Math.trunc(month) - 1, Math.trunc(day));
  let serial = Math.round((targetUtc - UTC_1899_12_31) / MS_PER_DAY);
  // Excel treats 1900 as a leap year (serial 60 = 1900-02-29); dates >= 1900-03-01 shift +1
  if (targetUtc >= Date.UTC(1900, 2, 1)) {
    serial += 1;
  }
  return serial;
}

export function excelSerialToYmd(serial: number): { year: number; month: number; day: number } {
  const s = Math.floor(serial);
  if (s === 60) {
    return { year: 1900, month: 2, day: 29 };
  }
  const adjusted = s > 60 ? s - 1 : s;
  const d = new Date(UTC_1899_12_31 + adjusted * MS_PER_DAY);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

// ---------------------------------------------------------------------------
// Tokenizer & AST
// ---------------------------------------------------------------------------

type Token =
  | { type: 'number'; value: number; raw: string }
  | { type: 'string'; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'error'; code: ExcelErrorCode }
  | { type: 'ident'; name: string }
  | { type: 'ref'; sheet?: string; ref: string; raw: string }
  | { type: 'op'; op: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'colon' };

function stripRefDollars(ref: string): string {
  return ref.replace(/\$/g, '').toUpperCase();
}

function normalizeFormulaName(rawName: string): string {
  return rawName.toUpperCase().replace(/^_XLFN\./, '');
}

function tokenizeFormula(rawFormula: string): Token[] {
  const src = rawFormula.trim().startsWith('=') ? rawFormula.trim().slice(1) : rawFormula.trim();
  const tokens: Token[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // String literal "..." ("" escapes ")
    if (ch === '"') {
      let val = '';
      i++;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        val += src[i++];
      }
      tokens.push({ type: 'string', value: val });
      continue;
    }

    // Quoted sheet reference: 'Input Sheet'!$A$29 or 'Sheet''s'!B2
    if (ch === "'") {
      const start = i;
      let sheet = '';
      i++;
      while (i < src.length) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            sheet += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        sheet += src[i++];
      }
      if (src[i] === '!') {
        i++;
        const refMatch = /^(\$?[A-Z]{1,3}\$?\d+)/i.exec(src.slice(i));
        if (refMatch) {
          i += refMatch[1].length;
          tokens.push({
            type: 'ref',
            sheet,
            ref: stripRefDollars(refMatch[1]),
            raw: src.slice(start, i),
          });
          continue;
        }
        if (src.slice(i).startsWith('#REF!')) {
          i += 5;
          tokens.push({ type: 'error', code: '#REF!' });
          continue;
        }
      }
      tokens.push({ type: 'error', code: '#REF!' });
      continue;
    }

    // Excel error literal (#DIV/0!, #REF!, #VALUE!, #NAME?, #N/A, #NUM!, #NULL!)
    if (ch === '#') {
      const errMatch = /^#(DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|NULL!|CYCLE!)/i.exec(src.slice(i));
      if (errMatch) {
        i += errMatch[0].length;
        tokens.push({ type: 'error', code: errMatch[0].toUpperCase() as ExcelErrorCode });
        continue;
      }
      tokens.push({ type: 'error', code: '#VALUE!' });
      i++;
      continue;
    }

    // Numeric literal: 123, 123.45, .5, 1.2e-4
    const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (numMatch) {
      tokens.push({
        type: 'number',
        value: Number(numMatch[0]),
        raw: numMatch[0],
      });
      i += numMatch[0].length;
      continue;
    }

    // Multi-char comparison operators
    const twoChar = src.slice(i, i + 2);
    if (twoChar === '<=' || twoChar === '>=' || twoChar === '<>') {
      tokens.push({ type: 'op', op: twoChar });
      i += 2;
      continue;
    }

    if ('+-*/^&=<>%'.includes(ch)) {
      tokens.push({ type: 'op', op: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',' || ch === ';') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    if (ch === ':') {
      tokens.push({ type: 'colon' });
      i++;
      continue;
    }

    // Unquoted sheet reference: Sheet1!$A$1
    const unquotedSheetMatch = /^([A-Za-z_][A-Za-z0-9_.]*)!(\$?[A-Z]{1,3}\$?\d+)/i.exec(src.slice(i));
    if (unquotedSheetMatch) {
      tokens.push({
        type: 'ref',
        sheet: unquotedSheetMatch[1],
        ref: stripRefDollars(unquotedSheetMatch[2]),
        raw: unquotedSheetMatch[0],
      });
      i += unquotedSheetMatch[0].length;
      continue;
    }

    // Cell ref ($A$1, B12) vs function/boolean/identifier
    const cellRefMatch = /^(\$?[A-Z]{1,3}\$?\d+)(?![A-Za-z0-9_.(])/i.exec(src.slice(i));
    if (cellRefMatch) {
      tokens.push({
        type: 'ref',
        ref: stripRefDollars(cellRefMatch[1]),
        raw: cellRefMatch[1],
      });
      i += cellRefMatch[1].length;
      continue;
    }

    // Function name, boolean, or defined name identifier
    const identMatch = /^([A-Za-z_][A-Za-z0-9_.]*)/.exec(src.slice(i));
    if (identMatch) {
      const upper = identMatch[1].toUpperCase();
      // Check if followed by '(' (e.g. TRUE() is allowed as a function too, handled in parser)
      const after = src.slice(i + identMatch[1].length).trimStart();
      if ((upper === 'TRUE' || upper === 'FALSE') && !after.startsWith('(')) {
        tokens.push({ type: 'boolean', value: upper === 'TRUE' });
      } else {
        tokens.push({ type: 'ident', name: normalizeFormulaName(identMatch[1]) });
      }
      i += identMatch[1].length;
      continue;
    }

    // Unrecognized character (e.g. external workbook `[Book.xlsx]` or structured table ref `Table[Col]`)
    tokens.push({ type: 'error', code: '#NAME?' });
    i++;
  }

  return tokens;
}

type AstNode =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'error'; code: ExcelErrorCode }
  | { kind: 'cell'; sheet?: string; ref: string; raw: string }
  | { kind: 'range'; sheet?: string; startRef: string; endRef: string; raw: string }
  | { kind: 'unary'; op: '+' | '-'; expr: AstNode }
  | { kind: 'percent'; expr: AstNode }
  | { kind: 'binary'; op: string; left: AstNode; right: AstNode }
  | { kind: 'call'; name: string; args: AstNode[] }
  | { kind: 'name'; name: string };

class FormulaParser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token | undefined {
    return this.tokens[this.pos++];
  }

  parse(): AstNode {
    if (this.tokens.length === 0) {
      return { kind: 'number', value: 0 };
    }
    const expr = this.parseComparison();
    if (this.pos < this.tokens.length) {
      return { kind: 'error', code: '#VALUE!' };
    }
    return expr;
  }

  private parseComparison(): AstNode {
    let left = this.parseConcat();
    while (true) {
      const t = this.peek();
      if (t?.type === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.op)) {
        this.consume();
        const right = this.parseConcat();
        left = { kind: 'binary', op: t.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseConcat(): AstNode {
    let left = this.parseAdditive();
    while (true) {
      const t = this.peek();
      if (t?.type === 'op' && t.op === '&') {
        this.consume();
        const right = this.parseAdditive();
        left = { kind: 'binary', op: '&', left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative();
    while (true) {
      const t = this.peek();
      if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
        this.consume();
        const right = this.parseMultiplicative();
        left = { kind: 'binary', op: t.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): AstNode {
    let left = this.parsePower();
    while (true) {
      const t = this.peek();
      if (t?.type === 'op' && (t.op === '*' || t.op === '/')) {
        this.consume();
        const right = this.parsePower();
        left = { kind: 'binary', op: t.op, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parsePower(): AstNode {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (t?.type === 'op' && t.op === '^') {
        this.consume();
        const right = this.parseUnary();
        left = { kind: 'binary', op: '^', left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): AstNode {
    const t = this.peek();
    if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
      this.consume();
      return { kind: 'unary', op: t.op, expr: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): AstNode {
    let node = this.parsePrimary();
    while (this.peek()?.type === 'op' && (this.peek() as { type: 'op'; op: string }).op === '%') {
      this.consume();
      node = { kind: 'percent', expr: node };
    }
    return node;
  }

  private parsePrimary(): AstNode {
    const t = this.consume();
    if (!t) return { kind: 'error', code: '#VALUE!' };

    if (t.type === 'number') return { kind: 'number', value: t.value };
    if (t.type === 'string') return { kind: 'string', value: t.value };
    if (t.type === 'boolean') return { kind: 'boolean', value: t.value };
    if (t.type === 'error') return { kind: 'error', code: t.code };

    if (t.type === 'lparen') {
      const inner = this.parseComparison();
      if (this.peek()?.type === 'rparen') {
        this.consume();
      } else {
        return { kind: 'error', code: '#VALUE!' };
      }
      return inner;
    }

    if (t.type === 'ref') {
      if (this.peek()?.type === 'colon') {
        this.consume();
        const endTok = this.consume();
        if (endTok?.type === 'ref') {
          return {
            kind: 'range',
            sheet: t.sheet ?? endTok.sheet,
            startRef: t.ref,
            endRef: endTok.ref,
            raw: `${t.raw}:${endTok.raw}`,
          };
        }
        return { kind: 'error', code: '#REF!' };
      }
      return { kind: 'cell', sheet: t.sheet, ref: t.ref, raw: t.raw };
    }

    if (t.type === 'ident') {
      if (this.peek()?.type === 'lparen') {
        this.consume(); // '('
        const args: AstNode[] = [];
        if (this.peek()?.type !== 'rparen') {
          while (true) {
            if (this.peek()?.type === 'comma') {
              // Omitted argument like ROUND(A1,) -> treated as blank/0
              args.push({ kind: 'number', value: 0 });
            } else {
              args.push(this.parseComparison());
            }
            if (this.peek()?.type === 'comma') {
              this.consume();
              if (this.peek()?.type === 'rparen') {
                args.push({ kind: 'number', value: 0 });
                break;
              }
            } else {
              break;
            }
          }
        }
        if (this.peek()?.type === 'rparen') {
          this.consume();
        } else {
          return { kind: 'error', code: '#VALUE!' };
        }
        return { kind: 'call', name: t.name, args };
      }
      return { kind: 'name', name: t.name };
    }

    return { kind: 'error', code: '#VALUE!' };
  }
}

// ---------------------------------------------------------------------------
// Static Formula Inspection (for Step 4 Grounding & FX Guard)
// ---------------------------------------------------------------------------

export function inspectFormula(formula: string): FormulaInspection {
  const tokens = tokenizeFormula(formula);
  const ast = new FormulaParser(tokens).parse();
  const numericLiterals: number[] = [];
  const references: FormulaInspection['references'] = [];
  const fnSet = new Set<string>();
  const unsupportedSet = new Set<string>();

  function walk(node: AstNode): void {
    switch (node.kind) {
      case 'number':
        numericLiterals.push(node.value);
        break;
      case 'cell':
        references.push({ sheet: node.sheet, startRef: node.ref, raw: node.raw });
        break;
      case 'range':
        references.push({
          sheet: node.sheet,
          startRef: node.startRef,
          endRef: node.endRef,
          raw: node.raw,
        });
        break;
      case 'unary':
        if (node.op === '-' && node.expr.kind === 'number') {
          numericLiterals.push(-node.expr.value);
        } else {
          walk(node.expr);
        }
        break;
      case 'percent':
        walk(node.expr);
        break;
      case 'binary':
        walk(node.left);
        walk(node.right);
        break;
      case 'call':
        fnSet.add(node.name);
        if (!SUPPORTED_EXCEL_FUNCTIONS.has(node.name)) {
          unsupportedSet.add(node.name);
        }
        for (const a of node.args) walk(a);
        break;
      default:
        break;
    }
  }

  walk(ast);
  return {
    numericLiterals,
    references,
    functions: [...fnSet],
    unsupportedFunctions: [...unsupportedSet],
  };
}

// ---------------------------------------------------------------------------
// Coercion & Comparison Helpers
// ---------------------------------------------------------------------------

function parseRawCellScalar(cell: CellSnapshot | undefined): ScalarValue {
  if (!cell) return { kind: 'blank' };
  const raw = cell.value;
  if (raw === '' && !cell.hasFormula) return { kind: 'blank' };

  if (cell.cellType === 'e' || EXCEL_ERRORS.has(raw.trim().toUpperCase())) {
    const upper = raw.trim().toUpperCase();
    return {
      kind: 'error',
      code: (EXCEL_ERRORS.has(upper) ? upper : '#VALUE!') as ExcelErrorCode,
    };
  }
  if (cell.cellType === 'b') {
    return { kind: 'boolean', value: raw === '1' || raw.toUpperCase() === 'TRUE' };
  }
  if (cell.cellType === 's' || cell.cellType === 'inlineStr' || cell.cellType === 'str') {
    return { kind: 'string', value: raw };
  }

  // Default type 'n'
  if (raw.trim() === '') return { kind: 'blank' };
  const n = Number(raw);
  if (!Number.isNaN(n)) return { kind: 'number', value: n };
  return { kind: 'string', value: raw };
}

function toScalar(v: EvalValue): ScalarValue {
  if (v.kind === 'range') {
    return v.values[0]?.[0] ?? { kind: 'blank' };
  }
  return v;
}

function coerceToNumber(s: ScalarValue): ScalarValue {
  if (s.kind === 'error') return s;
  if (s.kind === 'number') return s;
  if (s.kind === 'blank') return { kind: 'number', value: 0 };
  if (s.kind === 'boolean') return { kind: 'number', value: s.value ? 1 : 0 };
  const cleaned = s.value.trim();
  if (cleaned === '') return { kind: 'error', code: '#VALUE!' };
  const n = Number(cleaned);
  if (!Number.isNaN(n)) return { kind: 'number', value: n };
  return { kind: 'error', code: '#VALUE!' };
}

function coerceToString(s: ScalarValue): ScalarValue {
  if (s.kind === 'error') return s;
  if (s.kind === 'blank') return { kind: 'string', value: '' };
  if (s.kind === 'string') return s;
  if (s.kind === 'boolean') return { kind: 'string', value: s.value ? 'TRUE' : 'FALSE' };
  return { kind: 'string', value: String(s.value) };
}

function coerceToBoolean(s: ScalarValue): ScalarValue {
  if (s.kind === 'error') return s;
  if (s.kind === 'boolean') return s;
  if (s.kind === 'blank') return { kind: 'boolean', value: false };
  if (s.kind === 'number') return { kind: 'boolean', value: s.value !== 0 };
  const upper = s.value.trim().toUpperCase();
  if (upper === 'TRUE') return { kind: 'boolean', value: true };
  if (upper === 'FALSE') return { kind: 'boolean', value: false };
  return { kind: 'error', code: '#VALUE!' };
}

function compareScalars(a: ScalarValue, b: ScalarValue): number {
  const norm = (x: ScalarValue): ScalarValue => {
    if (x.kind !== 'blank') return x;
    if (a.kind === 'string' || b.kind === 'string') return { kind: 'string', value: '' };
    if (a.kind === 'boolean' || b.kind === 'boolean') return { kind: 'boolean', value: false };
    return { kind: 'number', value: 0 };
  };
  const left = norm(a);
  const right = norm(b);

  if (left.kind === 'number' && right.kind === 'number') {
    if (Math.abs(left.value - right.value) < 1e-12) return 0;
    return left.value < right.value ? -1 : 1;
  }
  if (left.kind === 'string' && right.kind === 'string') {
    const la = left.value.toLowerCase();
    const rb = right.value.toLowerCase();
    return la === rb ? 0 : la < rb ? -1 : 1;
  }
  if (left.kind === 'boolean' && right.kind === 'boolean') {
    return left.value === right.value ? 0 : left.value ? 1 : -1;
  }

  // Excel cross-type ordering: number < string < boolean
  const rank = (x: ScalarValue): number =>
    x.kind === 'number' ? 1 : x.kind === 'string' ? 2 : 3;
  return rank(left) - rank(right);
}

function matchesCriteria(cell: ScalarValue, criteria: ScalarValue): boolean {
  if (cell.kind === 'error') return false;
  if (criteria.kind === 'number' || criteria.kind === 'boolean') {
    return compareScalars(cell, criteria) === 0;
  }
  if (criteria.kind === 'blank') {
    return cell.kind === 'blank' || (cell.kind === 'string' && cell.value === '');
  }
  if (criteria.kind === 'string') {
    const raw = criteria.value;
    const opMatch = /^(<=|>=|<>|=|<|>)(.*)$/.exec(raw);
    if (opMatch) {
      const [, op, rhsRaw] = opMatch;
      const trimmed = rhsRaw.trim();
      if (trimmed === '') {
        const isBlank = cell.kind === 'blank' || (cell.kind === 'string' && cell.value === '');
        if (op === '=') return isBlank;
        if (op === '<>') return !isBlank;
      }
      const numRhs = trimmed !== '' ? Number(trimmed) : NaN;
      const rhsScalar: ScalarValue = !Number.isNaN(numRhs)
        ? { kind: 'number', value: numRhs }
        : { kind: 'string', value: rhsRaw };
      const cmp = compareScalars(cell, rhsScalar);
      if (op === '=') return cmp === 0;
      if (op === '<>') return cmp !== 0;
      if (op === '<') return cmp < 0;
      if (op === '<=') return cmp <= 0;
      if (op === '>') return cmp > 0;
      if (op === '>=') return cmp >= 0;
    }

    // Plain criteria string: numeric strings match numbers too in Excel SUMIF/COUNTIF
    const maybeNum = raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isNaN(maybeNum) && cell.kind === 'number') {
      return Math.abs(cell.value - maybeNum) < 1e-12;
    }
    if (raw === '') {
      return cell.kind === 'blank' || (cell.kind === 'string' && cell.value === '');
    }
    return cell.kind === 'string' && cell.value.toLowerCase() === raw.toLowerCase();
  }
  return false;
}

function roundHalfAwayFromZero(val: number, digits: number): number {
  const factor = 10 ** digits;
  if (!Number.isFinite(factor) || factor === 0) return val;
  const scaled = val * factor;
  const sign = scaled < 0 ? -1 : 1;
  // Tiny epsilon avoids binary float representation misses like 1.005 * 100 = 100.49999999999999
  return (sign * Math.round(Math.abs(scaled) + 1e-12)) / factor;
}

// ---------------------------------------------------------------------------
// Workbook Formula Evaluator
// ---------------------------------------------------------------------------

export interface DefinedNameTarget {
  sheet: string;
  startRef: string;
  endRef?: string;
}

export class WorkbookFormulaEvaluator {
  private readonly sheets = new Map<string, Map<string, CellSnapshot>>();
  private readonly sheetNameLookup = new Map<string, string>();
  private readonly definedNames = new Map<string, DefinedNameTarget>();
  private readonly memo = new Map<string, EvaluatedCellResult>();
  private readonly visiting = new Set<string>();

  constructor(
    sheetsByName: Map<string, Map<string, CellSnapshot>>,
    definedNames?: Map<string, DefinedNameTarget>,
  ) {
    for (const [name, cells] of sheetsByName.entries()) {
      this.sheets.set(name, cells);
      this.sheetNameLookup.set(name.toLowerCase(), name);
    }
    if (definedNames) {
      for (const [k, v] of definedNames.entries()) {
        this.definedNames.set(k.toUpperCase(), v);
      }
    }
  }

  static async fromXlsxBytes(xlsxBytes: Uint8Array): Promise<WorkbookFormulaEvaluator> {
    const zip = await JSZip.loadAsync(xlsxBytes);
    const ssXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
    const sharedStrings = ssXml ? parseSharedStringsXml(ssXml) : [];
    const sheetEntries = await discoverWorkbookSheets(zip);
    const sheetsByName = new Map<string, Map<string, CellSnapshot>>();

    for (const entry of sheetEntries) {
      const xml = await zip.file(entry.path)?.async('string');
      if (!xml) continue;
      sheetsByName.set(entry.name, parseWorksheetCells(xml, sharedStrings));
    }

    // Parse simple workbook defined names (`<definedName name="FX_EUR_USD">'2025 Cheatsheet'!$D$5</definedName>`)
    const definedNames = new Map<string, DefinedNameTarget>();
    const wbXml = await zip.file('xl/workbook.xml')?.async('string');
    if (wbXml) {
      const dnRe = /<definedName\b([^>]*)>([\s\S]*?)<\/definedName>/g;
      let dm: RegExpExecArray | null;
      while ((dm = dnRe.exec(wbXml)) !== null) {
        const name = /\bname=["']([^"']+)["']/.exec(dm[1])?.[1];
        const body = dm[2].trim();
        if (!name || name.startsWith('_xlnm.')) continue;
        const m = /^(?:'((?:[^']|'')+)'|([A-Za-z0-9_.]+))!(\$?[A-Z]{1,3}\$?\d+)(?::(\$?[A-Z]{1,3}\$?\d+))?$/i.exec(body);
        if (m) {
          const sheet = (m[1] ? m[1].replace(/''/g, "'") : m[2]) ?? '';
          definedNames.set(name.toUpperCase(), {
            sheet,
            startRef: stripRefDollars(m[3]),
            endRef: m[4] ? stripRefDollars(m[4]) : undefined,
          });
        }
      }
    }

    return new WorkbookFormulaEvaluator(sheetsByName, definedNames);
  }

  getSheetNames(): string[] {
    return [...this.sheets.keys()];
  }

  private resolveSheetName(rawSheet: string | undefined, fallbackSheet: string): string | undefined {
    const target = rawSheet ?? fallbackSheet;
    return this.sheetNameLookup.get(target.toLowerCase());
  }

  /**
   * Evaluate an arbitrary formula string in the context of `currentSheet` (defaulting to the first sheet).
   */
  evaluateFormula(formula: string, currentSheet?: string): EvaluatedCellResult {
    const defaultSheet = currentSheet ?? this.getSheetNames()[0] ?? 'Sheet1';
    const unsupported = new Set<string>();
    const tokens = tokenizeFormula(formula);
    const ast = new FormulaParser(tokens).parse();
    const val = toScalar(this.evalNode(ast, defaultSheet, 0, unsupported));
    return {
      value: val,
      usedCachedFallback: false,
      unsupportedFunctions: [...unsupported],
    };
  }

  /**
   * Evaluate a cell at `(sheetName, cellRef)`, memoizing results and detecting circular references.
   * If a cell uses an unsupported Excel function and has a cached `<v>` value in XML, falls back
   * to the cached value and flags `usedCachedFallback: true`.
   */
  evaluateCell(sheetName: string, cellRef: string, depth = 0): EvaluatedCellResult {
    const canonicalSheet = this.resolveSheetName(sheetName, sheetName);
    if (!canonicalSheet) {
      return {
        value: { kind: 'error', code: '#REF!', detail: `Unknown sheet: ${sheetName}` },
        usedCachedFallback: false,
        unsupportedFunctions: [],
      };
    }

    const normRef = stripRefDollars(cellRef);
    const key = `${canonicalSheet}!${normRef}`;
    const cachedMemo = this.memo.get(key);
    if (cachedMemo) return cachedMemo;

    if (this.visiting.has(key)) {
      return {
        value: { kind: 'error', code: '#CYCLE!', detail: `Circular reference at ${key}` },
        usedCachedFallback: false,
        unsupportedFunctions: [],
      };
    }
    if (depth > MAX_EVAL_DEPTH) {
      return {
        value: { kind: 'error', code: '#VALUE!', detail: 'Maximum formula evaluation depth exceeded' },
        usedCachedFallback: false,
        unsupportedFunctions: [],
      };
    }

    const cell = this.sheets.get(canonicalSheet)?.get(normRef);
    if (!cell) {
      const blankRes: EvaluatedCellResult = {
        value: { kind: 'blank' },
        usedCachedFallback: false,
        unsupportedFunctions: [],
      };
      this.memo.set(key, blankRes);
      return blankRes;
    }

    if (!cell.hasFormula || !cell.formula) {
      const scalarRes: EvaluatedCellResult = {
        value: parseRawCellScalar(cell),
        usedCachedFallback: false,
        unsupportedFunctions: [],
      };
      this.memo.set(key, scalarRes);
      return scalarRes;
    }

    this.visiting.add(key);
    const unsupported = new Set<string>();
    try {
      const tokens = tokenizeFormula(cell.formula);
      const ast = new FormulaParser(tokens).parse();
      const evaluated = toScalar(this.evalNode(ast, canonicalSheet, depth + 1, unsupported));

      if (unsupported.size > 0 && cell.value.trim() !== '') {
        const fallback = parseRawCellScalar(cell);
        const res: EvaluatedCellResult = {
          value: fallback,
          usedCachedFallback: true,
          unsupportedFunctions: [...unsupported],
        };
        this.memo.set(key, res);
        return res;
      }

      const res: EvaluatedCellResult = {
        value: evaluated,
        usedCachedFallback: false,
        unsupportedFunctions: [...unsupported],
      };
      this.memo.set(key, res);
      return res;
    } finally {
      this.visiting.delete(key);
    }
  }

  private evalRange(
    rawSheet: string | undefined,
    startRef: string,
    endRef: string,
    currentSheet: string,
    depth: number,
    unsupported: Set<string>,
  ): EvalValue {
    const sheet = this.resolveSheetName(rawSheet, currentSheet);
    if (!sheet) {
      return { kind: 'error', code: '#REF!', detail: `Unknown sheet: ${rawSheet}` };
    }
    const start = splitCellRef(startRef);
    const end = splitCellRef(endRef);
    const c1 = Math.min(colLettersToIndex(start.col), colLettersToIndex(end.col));
    const c2 = Math.max(colLettersToIndex(start.col), colLettersToIndex(end.col));
    const r1 = Math.min(start.row, end.row);
    const r2 = Math.max(start.row, end.row);

    const totalCells = (r2 - r1 + 1) * (c2 - c1 + 1);
    if (totalCells > MAX_RANGE_CELLS) {
      return { kind: 'error', code: '#NUM!', detail: `Range exceeds ${MAX_RANGE_CELLS} cells` };
    }

    const values: ScalarValue[][] = [];
    for (let r = r1; r <= r2; r++) {
      const rowVals: ScalarValue[] = [];
      for (let c = c1; c <= c2; c++) {
        const ref = `${colIndexToLetters(c)}${r}`;
        const sub = this.evaluateCell(sheet, ref, depth + 1);
        for (const u of sub.unsupportedFunctions) unsupported.add(u);
        rowVals.push(sub.value);
      }
      values.push(rowVals);
    }

    return {
      kind: 'range',
      sheet,
      startRef: `${colIndexToLetters(c1)}${r1}`,
      endRef: `${colIndexToLetters(c2)}${r2}`,
      values,
    };
  }

  private evalNode(
    node: AstNode,
    currentSheet: string,
    depth: number,
    unsupported: Set<string>,
  ): EvalValue {
    switch (node.kind) {
      case 'number':
      case 'string':
      case 'boolean':
      case 'error':
        return node;

      case 'cell': {
        const res = this.evaluateCell(node.sheet ?? currentSheet, node.ref, depth + 1);
        for (const u of res.unsupportedFunctions) unsupported.add(u);
        return res.value;
      }

      case 'range':
        return this.evalRange(node.sheet, node.startRef, node.endRef, currentSheet, depth, unsupported);

      case 'name': {
        const dn = this.definedNames.get(node.name);
        if (dn) {
          if (dn.endRef) {
            return this.evalRange(dn.sheet, dn.startRef, dn.endRef, currentSheet, depth, unsupported);
          }
          const res = this.evaluateCell(dn.sheet, dn.startRef, depth + 1);
          for (const u of res.unsupportedFunctions) unsupported.add(u);
          return res.value;
        }
        return { kind: 'error', code: '#NAME?', detail: `Unknown name: ${node.name}` };
      }

      case 'unary': {
        const inner = coerceToNumber(toScalar(this.evalNode(node.expr, currentSheet, depth + 1, unsupported)));
        if (inner.kind !== 'number') return inner;
        return { kind: 'number', value: node.op === '-' ? -inner.value : inner.value };
      }

      case 'percent': {
        const inner = coerceToNumber(toScalar(this.evalNode(node.expr, currentSheet, depth + 1, unsupported)));
        if (inner.kind !== 'number') return inner;
        return { kind: 'number', value: inner.value / 100 };
      }

      case 'binary': {
        const left = toScalar(this.evalNode(node.left, currentSheet, depth + 1, unsupported));
        if (left.kind === 'error') return left;
        const right = toScalar(this.evalNode(node.right, currentSheet, depth + 1, unsupported));
        if (right.kind === 'error') return right;

        if (node.op === '&') {
          const ls = coerceToString(left);
          const rs = coerceToString(right);
          if (ls.kind !== 'string') return ls;
          if (rs.kind !== 'string') return rs;
          return { kind: 'string', value: ls.value + rs.value };
        }

        if (['=', '<>', '<', '<=', '>', '>='].includes(node.op)) {
          const cmp = compareScalars(left, right);
          const ok =
            node.op === '='
              ? cmp === 0
              : node.op === '<>'
                ? cmp !== 0
                : node.op === '<'
                  ? cmp < 0
                  : node.op === '<='
                    ? cmp <= 0
                    : node.op === '>'
                      ? cmp > 0
                      : cmp >= 0;
          return { kind: 'boolean', value: ok };
        }

        const ln = coerceToNumber(left);
        if (ln.kind !== 'number') return ln;
        const rn = coerceToNumber(right);
        if (rn.kind !== 'number') return rn;

        if (node.op === '+') return { kind: 'number', value: ln.value + rn.value };
        if (node.op === '-') return { kind: 'number', value: ln.value - rn.value };
        if (node.op === '*') return { kind: 'number', value: ln.value * rn.value };
        if (node.op === '/') {
          if (rn.value === 0) return { kind: 'error', code: '#DIV/0!' };
          return { kind: 'number', value: ln.value / rn.value };
        }
        if (node.op === '^') {
          const p = ln.value ** rn.value;
          if (!Number.isFinite(p)) return { kind: 'error', code: '#NUM!' };
          return { kind: 'number', value: p };
        }
        return { kind: 'error', code: '#VALUE!' };
      }

      case 'call':
        return this.evalCall(node.name, node.args, currentSheet, depth, unsupported);
    }
  }

  private collectNumericArgs(
    args: AstNode[],
    currentSheet: string,
    depth: number,
    unsupported: Set<string>,
  ): { numbers: number[]; error?: ScalarValue } {
    const numbers: number[] = [];
    for (const arg of args) {
      const v = this.evalNode(arg, currentSheet, depth + 1, unsupported);
      if (v.kind === 'range') {
        for (const row of v.values) {
          for (const cell of row) {
            if (cell.kind === 'error') return { numbers, error: cell };
            // In Excel ranges, booleans and text strings are ignored by SUM/AVERAGE/MIN/MAX
            if (cell.kind === 'number') numbers.push(cell.value);
          }
        }
      } else {
        if (v.kind === 'error') return { numbers, error: v };
        if (v.kind === 'blank') continue;
        const coerced = coerceToNumber(v);
        if (coerced.kind !== 'number') return { numbers, error: coerced };
        numbers.push(coerced.value);
      }
    }
    return { numbers };
  }

  private evalCall(
    fn: string,
    args: AstNode[],
    currentSheet: string,
    depth: number,
    unsupported: Set<string>,
  ): EvalValue {
    const evalScalarArg = (idx: number): ScalarValue => {
      if (idx >= args.length) return { kind: 'blank' };
      return toScalar(this.evalNode(args[idx], currentSheet, depth + 1, unsupported));
    };

    switch (fn) {
      case 'TRUE':
        return { kind: 'boolean', value: true };
      case 'FALSE':
        return { kind: 'boolean', value: false };

      // Short-circuiting logical / error handlers
      case 'IF': {
        if (args.length < 2 || args.length > 3) return { kind: 'error', code: '#VALUE!' };
        const cond = coerceToBoolean(evalScalarArg(0));
        if (cond.kind !== 'boolean') return cond;
        if (cond.value) {
          const taken = evalScalarArg(1);
          return taken.kind === 'blank' ? { kind: 'number', value: 0 } : taken;
        }
        if (args.length === 3) {
          const fallback = evalScalarArg(2);
          return fallback.kind === 'blank' ? { kind: 'number', value: 0 } : fallback;
        }
        return { kind: 'boolean', value: false };
      }

      case 'IFS': {
        if (args.length < 2 || args.length % 2 !== 0) return { kind: 'error', code: '#VALUE!' };
        for (let i = 0; i < args.length; i += 2) {
          const cond = coerceToBoolean(evalScalarArg(i));
          if (cond.kind !== 'boolean') return cond;
          if (cond.value) {
            const res = evalScalarArg(i + 1);
            return res.kind === 'blank' ? { kind: 'number', value: 0 } : res;
          }
        }
        return { kind: 'error', code: '#N/A' };
      }

      case 'IFERROR': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const primary = evalScalarArg(0);
        if (primary.kind === 'error') {
          const fb = evalScalarArg(1);
          return fb.kind === 'blank' ? { kind: 'number', value: 0 } : fb;
        }
        return primary.kind === 'blank' ? { kind: 'number', value: 0 } : primary;
      }

      case 'IFNA': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const primary = evalScalarArg(0);
        if (primary.kind === 'error' && primary.code === '#N/A') {
          const fb = evalScalarArg(1);
          return fb.kind === 'blank' ? { kind: 'number', value: 0 } : fb;
        }
        return primary;
      }

      case 'AND':
      case 'OR': {
        if (args.length === 0) return { kind: 'error', code: '#VALUE!' };
        const bools: boolean[] = [];
        for (const arg of args) {
          const v = this.evalNode(arg, currentSheet, depth + 1, unsupported);
          if (v.kind === 'range') {
            for (const row of v.values) {
              for (const cell of row) {
                if (cell.kind === 'error') return cell;
                if (cell.kind === 'boolean') bools.push(cell.value);
                else if (cell.kind === 'number') bools.push(cell.value !== 0);
              }
            }
          } else {
            const b = coerceToBoolean(v);
            if (b.kind !== 'boolean') return b;
            bools.push(b.value);
          }
        }
        if (bools.length === 0) return { kind: 'error', code: '#VALUE!' };
        return {
          kind: 'boolean',
          value: fn === 'AND' ? bools.every(Boolean) : bools.some(Boolean),
        };
      }

      case 'NOT': {
        if (args.length !== 1) return { kind: 'error', code: '#VALUE!' };
        const b = coerceToBoolean(evalScalarArg(0));
        if (b.kind !== 'boolean') return b;
        return { kind: 'boolean', value: !b.value };
      }

      case 'ISBLANK':
        return { kind: 'boolean', value: evalScalarArg(0).kind === 'blank' };
      case 'ISNUMBER':
        return { kind: 'boolean', value: evalScalarArg(0).kind === 'number' };
      case 'ISTEXT':
        return { kind: 'boolean', value: evalScalarArg(0).kind === 'string' };
      case 'ISERROR':
        return { kind: 'boolean', value: evalScalarArg(0).kind === 'error' };

      // Aggregations
      case 'SUM': {
        const { numbers, error } = this.collectNumericArgs(args, currentSheet, depth, unsupported);
        if (error) return error;
        return { kind: 'number', value: numbers.reduce((acc, n) => acc + n, 0) };
      }

      case 'PRODUCT': {
        const { numbers, error } = this.collectNumericArgs(args, currentSheet, depth, unsupported);
        if (error) return error;
        if (numbers.length === 0) return { kind: 'number', value: 0 };
        return { kind: 'number', value: numbers.reduce((acc, n) => acc * n, 1) };
      }

      case 'AVERAGE': {
        const { numbers, error } = this.collectNumericArgs(args, currentSheet, depth, unsupported);
        if (error) return error;
        if (numbers.length === 0) return { kind: 'error', code: '#DIV/0!' };
        return {
          kind: 'number',
          value: numbers.reduce((acc, n) => acc + n, 0) / numbers.length,
        };
      }

      case 'MIN': {
        const { numbers, error } = this.collectNumericArgs(args, currentSheet, depth, unsupported);
        if (error) return error;
        return { kind: 'number', value: numbers.length === 0 ? 0 : Math.min(...numbers) };
      }

      case 'MAX': {
        const { numbers, error } = this.collectNumericArgs(args, currentSheet, depth, unsupported);
        if (error) return error;
        return { kind: 'number', value: numbers.length === 0 ? 0 : Math.max(...numbers) };
      }

      case 'COUNT': {
        let count = 0;
        for (const arg of args) {
          const v = this.evalNode(arg, currentSheet, depth + 1, unsupported);
          if (v.kind === 'range') {
            for (const row of v.values) {
              for (const c of row) if (c.kind === 'number') count++;
            }
          } else if (v.kind === 'number') {
            count++;
          } else if (v.kind === 'string' && v.value.trim() !== '' && !Number.isNaN(Number(v.value))) {
            count++;
          }
        }
        return { kind: 'number', value: count };
      }

      case 'COUNTA': {
        let count = 0;
        for (const arg of args) {
          const v = this.evalNode(arg, currentSheet, depth + 1, unsupported);
          if (v.kind === 'range') {
            for (const row of v.values) {
              for (const c of row) if (c.kind !== 'blank') count++;
            }
          } else if (v.kind !== 'blank') {
            count++;
          }
        }
        return { kind: 'number', value: count };
      }

      case 'SUMIF': {
        if (args.length < 2 || args.length > 3) return { kind: 'error', code: '#VALUE!' };
        const criteriaRange = this.evalNode(args[0], currentSheet, depth + 1, unsupported);
        const criteria = evalScalarArg(1);
        if (criteria.kind === 'error') return criteria;
        const sumRange =
          args.length === 3
            ? this.evalNode(args[2], currentSheet, depth + 1, unsupported)
            : criteriaRange;

        const critMatrix =
          criteriaRange.kind === 'range' ? criteriaRange.values : [[toScalar(criteriaRange)]];
        const sumMatrix =
          sumRange.kind === 'range' ? sumRange.values : [[toScalar(sumRange)]];

        let sum = 0;
        for (let r = 0; r < critMatrix.length; r++) {
          for (let c = 0; c < critMatrix[r].length; c++) {
            if (matchesCriteria(critMatrix[r][c], criteria)) {
              const sv = sumMatrix[r]?.[c];
              if (sv?.kind === 'error') return sv;
              if (sv?.kind === 'number') sum += sv.value;
            }
          }
        }
        return { kind: 'number', value: sum };
      }

      case 'COUNTIF': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const rangeVal = this.evalNode(args[0], currentSheet, depth + 1, unsupported);
        const criteria = evalScalarArg(1);
        if (criteria.kind === 'error') return criteria;
        const matrix = rangeVal.kind === 'range' ? rangeVal.values : [[toScalar(rangeVal)]];
        let count = 0;
        for (const row of matrix) {
          for (const c of row) {
            if (matchesCriteria(c, criteria)) count++;
          }
        }
        return { kind: 'number', value: count };
      }

      // Single-value math & rounding
      case 'ABS': {
        const n = coerceToNumber(evalScalarArg(0));
        return n.kind === 'number' ? { kind: 'number', value: Math.abs(n.value) } : n;
      }

      case 'SIGN': {
        const n = coerceToNumber(evalScalarArg(0));
        return n.kind === 'number' ? { kind: 'number', value: Math.sign(n.value) } : n;
      }

      case 'INT': {
        const n = coerceToNumber(evalScalarArg(0));
        return n.kind === 'number' ? { kind: 'number', value: Math.floor(n.value) } : n;
      }

      case 'TRUNC': {
        const n = coerceToNumber(evalScalarArg(0));
        if (n.kind !== 'number') return n;
        const digitsScalar = args.length >= 2 ? coerceToNumber(evalScalarArg(1)) : { kind: 'number' as const, value: 0 };
        if (digitsScalar.kind !== 'number') return digitsScalar;
        const factor = 10 ** Math.trunc(digitsScalar.value);
        return { kind: 'number', value: Math.trunc(n.value * factor) / factor };
      }

      case 'ROUND': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const n = coerceToNumber(evalScalarArg(0));
        if (n.kind !== 'number') return n;
        const d = coerceToNumber(evalScalarArg(1));
        if (d.kind !== 'number') return d;
        return { kind: 'number', value: roundHalfAwayFromZero(n.value, Math.trunc(d.value)) };
      }

      case 'ROUNDUP':
      case 'ROUNDDOWN': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const n = coerceToNumber(evalScalarArg(0));
        if (n.kind !== 'number') return n;
        const d = coerceToNumber(evalScalarArg(1));
        if (d.kind !== 'number') return d;
        const factor = 10 ** Math.trunc(d.value);
        const absScaled = Math.abs(n.value) * factor;
        const rounded =
          fn === 'ROUNDUP'
            ? Math.ceil(absScaled - 1e-12)
            : Math.floor(absScaled + 1e-12);
        const sign = n.value < 0 ? -1 : 1;
        return { kind: 'number', value: (sign * rounded) / factor };
      }

      case 'MOD': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const n = coerceToNumber(evalScalarArg(0));
        if (n.kind !== 'number') return n;
        const d = coerceToNumber(evalScalarArg(1));
        if (d.kind !== 'number') return d;
        if (d.value === 0) return { kind: 'error', code: '#DIV/0!' };
        // Excel MOD takes the sign of the divisor: n - d * INT(n / d)
        return { kind: 'number', value: n.value - d.value * Math.floor(n.value / d.value) };
      }

      case 'POWER': {
        if (args.length !== 2) return { kind: 'error', code: '#VALUE!' };
        const base = coerceToNumber(evalScalarArg(0));
        if (base.kind !== 'number') return base;
        const exp = coerceToNumber(evalScalarArg(1));
        if (exp.kind !== 'number') return exp;
        const p = base.value ** exp.value;
        return Number.isFinite(p) ? { kind: 'number', value: p } : { kind: 'error', code: '#NUM!' };
      }

      case 'SQRT': {
        const n = coerceToNumber(evalScalarArg(0));
        if (n.kind !== 'number') return n;
        if (n.value < 0) return { kind: 'error', code: '#NUM!' };
        return { kind: 'number', value: Math.sqrt(n.value) };
      }

      // Excel 1900 Date functions
      case 'DATE': {
        if (args.length !== 3) return { kind: 'error', code: '#VALUE!' };
        const y = coerceToNumber(evalScalarArg(0));
        if (y.kind !== 'number') return y;
        const m = coerceToNumber(evalScalarArg(1));
        if (m.kind !== 'number') return m;
        const d = coerceToNumber(evalScalarArg(2));
        if (d.kind !== 'number') return d;
        return { kind: 'number', value: dateToExcelSerial(y.value, m.value, d.value) };
      }

      case 'YEAR':
      case 'MONTH':
      case 'DAY': {
        const s = coerceToNumber(evalScalarArg(0));
        if (s.kind !== 'number') return s;
        if (s.value < 0) return { kind: 'error', code: '#NUM!' };
        const ymd = excelSerialToYmd(s.value);
        return {
          kind: 'number',
          value: fn === 'YEAR' ? ymd.year : fn === 'MONTH' ? ymd.month : ymd.day,
        };
      }

      default:
        unsupported.add(fn);
        return { kind: 'error', code: '#NAME?', detail: `Unsupported function: ${fn}` };
    }
  }
}

/**
 * Compare two cell expressions (raw number/string or `=...` formula) for equivalence
 * inside `WorkbookFormulaEvaluator` (e.g., `=85000+43400` vs. `128400`).
 */
export function areCellExpressionsEquivalent(
  exprA: string,
  exprB: string,
  evaluatorA?: WorkbookFormulaEvaluator,
  evaluatorB?: WorkbookFormulaEvaluator,
  sheetName?: string,
  tolerance = 0.005,
): { equivalent: boolean; valA: ScalarValue; valB: ScalarValue } {
  const evalSingle = (raw: string, ev?: WorkbookFormulaEvaluator): ScalarValue => {
    const trimmed = raw.trim();
    if (trimmed === '') return { kind: 'blank' };
    if (trimmed.startsWith('=')) {
      const ctx = ev ?? new WorkbookFormulaEvaluator(new Map());
      return ctx.evaluateFormula(trimmed, sheetName).value;
    }
    const strippedCurrency = trimmed.replace(/^[$€]\s*/, '').replace(/,/g, '');
    if (strippedCurrency !== '' && !Number.isNaN(Number(strippedCurrency))) {
      return { kind: 'number', value: Number(strippedCurrency) };
    }
    return { kind: 'string', value: trimmed };
  };

  const valA = evalSingle(exprA, evaluatorA);
  const valB = evalSingle(exprB, evaluatorB);

  if (valA.kind === 'number' && valB.kind === 'number') {
    return { equivalent: Math.abs(valA.value - valB.value) <= tolerance, valA, valB };
  }
  if (valA.kind === 'error' || valB.kind === 'error') {
    return {
      equivalent: valA.kind === 'error' && valB.kind === 'error' && valA.code === valB.code,
      valA,
      valB,
    };
  }
  return { equivalent: compareScalars(valA, valB) === 0, valA, valB };
}
