/**
 * `calc(…)` expressions of generated columns: arithmetic, comparisons, logic and a few functions on
 * the row's values.
 *
 * - Values: numbers (`2`, `0.5`, `1e-3`), `"text"` or `'text'`, `true`, `false`, `null`, and columns by
 *   name (`stability`); a column whose name has a `-` is written in backticks (`` `heart-rate` ``).
 * - Operators, from the loosest: `or`, `and`, `not`, comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`),
 *   `+` `-`, `*` `/`, unary `-`, `^` (power, right to left: `2^3^2` is `2^9`). Parentheses group.
 * - Functions: `exp`, `ln`, `log(x)` (base 10) or `log(x, base)`, `sqrt`, `pow(x, y)`, `abs`,
 *   `round(x)` or `round(x, digits)`, `floor`, `ceil`, `min(…)`, `max(…)`, `clamp(x, low, high)`,
 *   `if(condition, then, else)`, `coalesce(…)` (the first non-empty value), `empty(x)` (true when x
 *   has no value), `days(from, to)` (the days from one date or date-time to another, with fractions
 *   between date-times), `add_days(date, n)` (the date n days later, n rounded to a whole number).
 * - Empty values: arithmetic, comparisons and most functions give an empty value when an operand is
 *   empty, so a row without its inputs has an empty result; `if` takes the `else` branch when the
 *   condition is empty or false; `and`, `or` and `not` read an empty value as false; `coalesce` and
 *   `empty` exist to handle them. A division by zero, or any result that is not a finite number,
 *   is empty too.
 */

import { GuidedError, guide, type Guidance } from "./hints";

export class CalcExpressionError extends GuidedError {
  override readonly name = "CalcExpressionError";
}

/** How to write a calc expression, for every malformed one. */
export const CALC_GUIDANCE: Guidance = guide(
  `calc(…) holds one expression on the row's columns: numbers, "text", true, false, columns (a name with a - in backticks), + - * / ^, = != < <= > >=, and, or, not, parentheses, and the functions ${"exp, ln, log, sqrt, pow, abs, round, floor, ceil, min, max, clamp, if, coalesce, empty, days, add_days"}. Example: calc(round(weight_kg / (height_m ^ 2), 1)).`,
  "calc",
);

export type CalcValue = number | string | boolean | null;

/** A parsed expression. */
export type CalcNode =
  | { kind: "num"; value: number }
  | { kind: "str"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "null" }
  | { kind: "col"; name: string }
  | { kind: "neg"; arg: CalcNode }
  | { kind: "not"; arg: CalcNode }
  | { kind: "bin"; op: BinOp; left: CalcNode; right: CalcNode }
  | { kind: "call"; fn: string; args: CalcNode[] };

type BinOp = "+" | "-" | "*" | "/" | "^" | "=" | "!=" | "<" | "<=" | ">" | ">=" | "and" | "or";

/** What a function accepts: the fewest and the most arguments (Infinity: any number). */
const FUNCTIONS: Record<string, [number, number]> = {
  exp: [1, 1],
  ln: [1, 1],
  log: [1, 2],
  sqrt: [1, 1],
  pow: [2, 2],
  abs: [1, 1],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  min: [1, Infinity],
  max: [1, Infinity],
  clamp: [3, 3],
  if: [3, 3],
  coalesce: [1, Infinity],
  empty: [1, 1],
  days: [2, 2],
  add_days: [2, 2],
};

const KEYWORDS = new Set(["and", "or", "not", "true", "false", "null"]);

type Token =
  | { t: "num"; v: number; at: number }
  | { t: "str"; v: string; at: number }
  | { t: "id"; v: string; quoted: boolean; at: number }
  | { t: "op"; v: string; at: number };

const CALC_EXPR = /^calc\(([\s\S]*)\)$/;

/** Whether an expression is `calc(…)`. */
export function isCalcExpression(expr: string): boolean {
  return CALC_EXPR.test(expr.trim());
}

function fail(expr: string, message: string): CalcExpressionError {
  return new CalcExpressionError(`"${expr}": ${message}`, CALC_GUIDANCE);
}

function tokenize(src: string, expr: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: "num", v: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw fail(expr, `the text starting at ${c}${src.slice(i + 1, i + 11)} has no closing ${c}`);
      out.push({ t: "str", v: src.slice(i + 1, end), at: i });
      i = end + 1;
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end < 0 || end === i + 1) throw fail(expr, "a column name in backticks needs its closing backtick, like `heart-rate`");
      out.push({ t: "id", v: src.slice(i + 1, end), quoted: true, at: i });
      i = end + 1;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: "id", v: id[0], quoted: false, at: i });
      i += id[0].length;
      continue;
    }
    const op = /^(?:!=|<=|>=|[-+*/^=<>(),])/.exec(src.slice(i));
    if (op) {
      out.push({ t: "op", v: op[0], at: i });
      i += op[0].length;
      continue;
    }
    throw fail(expr, `"${c}" is not part of an expression (operators: + - * / ^ = != < <= > >=)`);
  }
  return out;
}

const PARSED = new Map<string, CalcNode>();

/** Parse `calc(…)` (or the bare inside of it), once per expression. Throws a {@link CalcExpressionError} when malformed. */
export function parseCalc(expr: string): CalcNode {
  const hit = PARSED.get(expr);
  if (hit) return hit;
  const node = parseUncached(expr);
  if (PARSED.size > 1000) PARSED.clear();
  PARSED.set(expr, node);
  return node;
}

function parseUncached(expr: string): CalcNode {
  const m = expr.trim().match(CALC_EXPR);
  const src = m ? m[1]! : expr;
  if (src.trim() === "") throw fail(expr, "calc() needs an expression inside the parentheses");
  const tokens = tokenize(src, expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => {
    const tk = peek();
    return tk !== undefined && ((tk.t === "op" && tk.v === v) || (tk.t === "id" && !tk.quoted && tk.v === v));
  };
  const expect = (v: string, what: string) => {
    if (!isOp(v)) throw fail(expr, `expected ${what}${describeAt(peek())}`);
    pos++;
  };
  const describeAt = (tk: Token | undefined) => (tk ? ` before "${src.slice(tk.at, tk.at + 12).trim()}"` : " at the end");

  const binary = (ops: string[], next: () => CalcNode) => (): CalcNode => {
    let left = next();
    while (ops.some(isOp)) {
      const op = peek()!.v as BinOp;
      pos++;
      left = { kind: "bin", op, left, right: next() };
    }
    return left;
  };

  const primary = (): CalcNode => {
    const tk = peek();
    if (!tk) throw fail(expr, "the expression ends where a value is expected");
    pos++;
    if (tk.t === "num") return { kind: "num", value: tk.v };
    if (tk.t === "str") return { kind: "str", value: tk.v };
    if (tk.t === "op") {
      if (tk.v === "(") {
        const inner = or();
        expect(")", "a closing )");
        return inner;
      }
      throw fail(expr, `expected a value${describeAt(tk)}`);
    }
    if (!tk.quoted) {
      if (tk.v === "true" || tk.v === "false") return { kind: "bool", value: tk.v === "true" };
      if (tk.v === "null") return { kind: "null" };
      if (KEYWORDS.has(tk.v)) throw fail(expr, `expected a value${describeAt(tk)}`);
      if (isOp("(")) {
        const fn = tk.v.toLowerCase();
        const arity = FUNCTIONS[fn];
        if (!arity) throw fail(expr, `${tk.v}() is not a function of calc (functions: ${Object.keys(FUNCTIONS).join(", ")})`);
        pos++;
        const args: CalcNode[] = [];
        if (!isOp(")")) {
          args.push(or());
          while (isOp(",")) {
            pos++;
            args.push(or());
          }
        }
        expect(")", `a closing ) of ${fn}()`);
        if (args.length < arity[0] || args.length > arity[1]) {
          const want = arity[0] === arity[1] ? `${arity[0]}` : arity[1] === Infinity ? `at least ${arity[0]}` : `${arity[0]} or ${arity[1]}`;
          throw fail(expr, `${fn}() takes ${want} argument${/(^| )1$/.test(want) ? "" : "s"}, not ${args.length}`);
        }
        return { kind: "call", fn, args };
      }
    }
    return { kind: "col", name: tk.v };
  };

  // ^ binds tighter than unary minus (-2^2 is -4) and groups right to left (2^3^2 is 2^9)
  const power = (): CalcNode => {
    const base = primary();
    if (isOp("^")) {
      pos++;
      return { kind: "bin", op: "^", left: base, right: unary() };
    }
    return base;
  };
  const unary = (): CalcNode => {
    if (isOp("-")) {
      pos++;
      return { kind: "neg", arg: unary() };
    }
    if (isOp("+")) {
      pos++;
      return unary();
    }
    return power();
  };
  const product = binary(["*", "/"], unary);
  const sum = binary(["+", "-"], product);
  const comparison = (): CalcNode => {
    const left = sum();
    const op = ["!=", "<=", ">=", "=", "<", ">"].find(isOp);
    if (!op) return left;
    pos++;
    const node: CalcNode = { kind: "bin", op: op as BinOp, left, right: sum() };
    if (["!=", "<=", ">=", "=", "<", ">"].some(isOp)) throw fail(expr, "comparisons do not chain: write a < b and b < c");
    return node;
  };
  const negation = (): CalcNode => {
    if (isOp("not")) {
      pos++;
      return { kind: "not", arg: negation() };
    }
    return comparison();
  };
  const and = binary(["and"], negation);
  const or = binary(["or"], and);

  const root = or();
  if (pos < tokens.length) throw fail(expr, `unexpected "${src.slice(tokens[pos]!.at).trim().slice(0, 12)}" (a missing operator or comma?)`);
  return root;
}

/** Columns an expression reads, in the order they appear. */
export function calcRefs(node: CalcNode): string[] {
  const out: string[] = [];
  const walk = (n: CalcNode) => {
    if (n.kind === "col") {
      if (!out.includes(n.name)) out.push(n.name);
    } else if (n.kind === "neg" || n.kind === "not") walk(n.arg);
    else if (n.kind === "bin") {
      walk(n.left);
      walk(n.right);
    } else if (n.kind === "call") n.args.forEach(walk);
  };
  walk(node);
  return out;
}

/** The kind of value an expression makes, when it can be told without the row: for the column's type. */
export type CalcType = "number" | "boolean" | "date" | "text" | "any";

export function calcType(node: CalcNode): CalcType {
  switch (node.kind) {
    case "num":
    case "neg":
      return "number";
    case "str":
      return "text";
    case "bool":
    case "not":
      return "boolean";
    case "null":
    case "col":
      return "any";
    case "bin":
      return ["+", "-", "*", "/", "^"].includes(node.op) ? "number" : "boolean";
    case "call": {
      if (node.fn === "empty") return "boolean";
      if (node.fn === "add_days") return "date";
      if (node.fn === "if" || node.fn === "coalesce") {
        const branches = node.fn === "if" ? node.args.slice(1) : node.args;
        const known = [...new Set(branches.map(calcType).filter((t) => t !== "any"))];
        return known.length === 1 ? known[0]! : "any";
      }
      return "number";
    }
  }
}

const finite = (n: number): number | null => (Number.isFinite(n) ? Number(n.toPrecision(15)) : null);
const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** A number from a value: numbers, and text that is a number; null otherwise. */
function toNumber(v: CalcValue): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^\s*-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(v)) return Number(v);
  return null;
}

/** The truth of a value: true, a non-zero number, or non-empty text other than "false". */
function truthy(v: CalcValue): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return typeof v === "string" && v !== "" && v !== "false";
}

const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

/** Milliseconds of a date (UTC midnight) or date-time (its offset, or UTC); null when not one. */
function toTime(v: CalcValue): number | null {
  if (typeof v !== "string" || !DATE_PREFIX.test(v)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return Date.UTC(Number(v.slice(0, 4)), Number(v.slice(5, 7)) - 1, Number(v.slice(8, 10)));
  const t = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v}Z`);
  return Number.isNaN(t) ? null : t;
}

function addDays(v: CalcValue, n: CalcValue): string | null {
  const m = typeof v === "string" ? v.match(DATE_PREFIX) : null;
  const days = toNumber(n);
  if (!m || days === null) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.round(days))).toISOString().slice(0, 10);
}

/** A link's value reads as its note name; a list as its single item (or empty). */
function plain(v: unknown): CalcValue {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v)) return v.length === 1 ? plain(v[0]) : null;
  if (typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v;
  return null;
}

function compare(op: BinOp, a: CalcValue, b: CalcValue): boolean | null {
  if (a === null || b === null) return null;
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== null && nb !== null) {
    if (op === "=") return na === nb;
    if (op === "!=") return na !== nb;
    return op === "<" ? na < nb : op === "<=" ? na <= nb : op === ">" ? na > nb : na >= nb;
  }
  if (op === "=") return a === b;
  if (op === "!=") return a !== b;
  // dates and date-times compare in time; other text compares as text
  const ta = toTime(a);
  const tb = toTime(b);
  const [x, y] = ta !== null && tb !== null ? [ta, tb] : [String(a), String(b)];
  return op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
}

/** Evaluate a parsed expression against a row (`get` reads a column). */
export function evalCalc(node: CalcNode, get: (column: string) => unknown): CalcValue {
  const ev = (n: CalcNode): CalcValue => evalCalc(n, get);
  const num = (n: CalcNode) => toNumber(ev(n));
  switch (node.kind) {
    case "num":
    case "str":
    case "bool":
      return node.value;
    case "null":
      return null;
    case "col":
      return plain(get(node.name));
    case "neg": {
      const v = num(node.arg);
      return v === null ? null : finite(-v);
    }
    case "not":
      return !truthy(ev(node.arg));
    case "bin": {
      if (node.op === "and") return truthy(ev(node.left)) && truthy(ev(node.right));
      if (node.op === "or") return truthy(ev(node.left)) || truthy(ev(node.right));
      if (!["+", "-", "*", "/", "^"].includes(node.op)) return compare(node.op, ev(node.left), ev(node.right));
      const a = num(node.left);
      const b = num(node.right);
      if (a === null || b === null) return null;
      if (node.op === "+") return finite(a + b);
      if (node.op === "-") return finite(a - b);
      if (node.op === "*") return finite(a * b);
      if (node.op === "/") return b === 0 ? null : finite(a / b);
      return finite(Math.pow(a, b));
    }
    case "call":
      return evalCall(node.fn, node.args, ev);
  }
}

function evalCall(fn: string, args: CalcNode[], ev: (n: CalcNode) => CalcValue): CalcValue {
  if (fn === "if") return truthy(ev(args[0]!)) ? ev(args[1]!) : ev(args[2]!);
  if (fn === "coalesce") {
    for (const a of args) {
      const v = ev(a);
      if (!isEmpty(v)) return v;
    }
    return null;
  }
  if (fn === "empty") return isEmpty(ev(args[0]!));
  if (fn === "days") {
    const from = toTime(ev(args[0]!));
    const to = toTime(ev(args[1]!));
    return from === null || to === null ? null : finite((to - from) / 86_400_000);
  }
  if (fn === "add_days") return addDays(ev(args[0]!), ev(args[1]!));
  const nums = args.map((a) => toNumber(ev(a)));
  if (nums.some((n) => n === null)) return null;
  const [x, y, z] = nums as number[];
  switch (fn) {
    case "exp":
      return finite(Math.exp(x!));
    case "ln":
      return x! > 0 ? finite(Math.log(x!)) : null;
    case "log":
      return x! > 0 && (y === undefined || (y > 0 && y !== 1)) ? finite(Math.log(x!) / Math.log(y ?? 10)) : null;
    case "sqrt":
      return x! >= 0 ? finite(Math.sqrt(x!)) : null;
    case "pow":
      return finite(Math.pow(x!, y!));
    case "abs":
      return Math.abs(x!);
    case "round": {
      const f = Math.pow(10, Math.trunc(y ?? 0));
      // round half away from zero, on the decimal value (2.675 → 2.68, not 2.67)
      return finite((Math.sign(x!) * Math.round(Number((Math.abs(x!) * f).toPrecision(15)))) / f);
    }
    case "floor":
      return Math.floor(x!);
    case "ceil":
      return Math.ceil(x!);
    case "min":
      return Math.min(...(nums as number[]));
    case "max":
      return Math.max(...(nums as number[]));
    case "clamp":
      return Math.min(Math.max(x!, y!), z!);
    /* v8 ignore next 2 -- the parser accepts only the functions of FUNCTIONS */
    default:
      return null;
  }
}
