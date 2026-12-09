/**
 * Generated columns with `calc(…)`: arithmetic, comparisons, logic and functions on the row's values.
 * The expression is parsed and checked when the table is defined (columns, the column's type),
 * computed on every write, reported stale by check_table after a hand edit and fixed by
 * recompute_columns. The FSRS-6 spaced-repetition formulas, written with calc(…), reproduce py-fsrs.
 */

import { describe, expect, it } from "vitest";
import { CALC_GUIDANCE, CalcExpressionError, calcType, parseCalc } from "../src/core/calc";
import { createTable, INDEX_RETRY } from "../src/core/engine";
import { readOrderedFromMarkdown } from "../src/core/frontmatter";
import { evalGenerated, generatedRefs, isTemplateExpression } from "../src/core/generated";
import { docsUrl } from "../src/core/hints";
import { checkTable, insertRow, recomputeColumns, updateRow } from "../src/core/rows";
import { MalformedColumnError } from "../src/core/table-loader";
import { createDbVault, type DbVault } from "./helpers/db-vault";
import { described } from "./helpers/descriptions";

INDEX_RETRY.delayMs = 1;

const ev = (expr: string, values: Record<string, unknown> = {}) => evalGenerated(`calc(${expr})`, (c) => values[c], "datanotes/main/public/t/x.md");

describe("calc: arithmetic", () => {
  it.each([
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["10 / 4", 2.5],
    ["10 - 4 - 3", 3],
    ["2 ^ 3 ^ 2", 512],
    ["-2 ^ 2", -4],
    ["(-2) ^ 2", 4],
    ["2 ^ -1", 0.5],
    ["+3 - -2", 5],
    ["0.1 + 0.2", 0.3],
    ["1e3 / .5", 2000],
  ])("%s = %j", (expr, want) => {
    expect(ev(expr)).toBe(want);
  });

  it("reads columns, text that is a number, and a column with a - in backticks", () => {
    expect(ev("weight_kg / height_m ^ 2", { weight_kg: 80, height_m: 2 })).toBe(20);
    expect(ev("a * 2", { a: "1.5" })).toBe(3);
    expect(ev("`heart-rate` - 60", { "heart-rate": 72 })).toBe(12);
    expect(ev("x + 1", { x: [4] })).toBe(5);
  });

  it("an empty operand, a division by zero or a result that is not finite gives an empty value", () => {
    expect(ev("a + 1", {})).toBeNull();
    expect(ev("a + 1", { a: "" })).toBeNull();
    expect(ev("a + 1", { a: "ten" })).toBeNull();
    expect(ev("a + 1", { a: [1, 2] })).toBeNull();
    expect(ev("-a", {})).toBeNull();
    expect(ev("1 / 0")).toBeNull();
    expect(ev("10 ^ 400")).toBeNull();
    expect(ev("(-8) ^ 0.5")).toBeNull();
  });
});

describe("calc: functions", () => {
  it.each([
    ["exp(0)", 1],
    ["ln(exp(2))", 2],
    ["log(1000)", 3],
    ["log(8, 2)", 3],
    ["sqrt(16)", 4],
    ["pow(2, 10)", 1024],
    ["abs(-3)", 3],
    ["round(2.5)", 3],
    ["round(-2.5)", -3],
    ["round(2.675, 2)", 2.68],
    ["round(1234, -2)", 1200],
    ["floor(-1.5)", -2],
    ["ceil(1.2)", 2],
    ["min(3, 1, 2)", 1],
    ["max(3, 1, 2)", 3],
    ["clamp(12, 1, 10)", 10],
    ["clamp(-1, 1, 10)", 1],
    ["clamp(5, 1, 10)", 5],
    ["if(1 < 2, \"yes\", \"no\")", "yes"],
    ["coalesce(null, \"\", 7)", 7],
    ["coalesce(null)", null],
    ["empty(null)", true],
    ["empty(0)", false],
  ])("%s = %j", (expr, want) => {
    expect(ev(expr)).toBe(want);
  });

  it("logarithms and roots outside their domain are empty", () => {
    expect([ev("ln(0)"), ev("log(-1)"), ev("log(8, 1)"), ev("log(8, -2)"), ev("sqrt(-1)")]).toEqual([null, null, null, null, null]);
  });

  it("an empty argument makes a numeric function empty", () => {
    expect([ev("exp(a)"), ev("min(1, a)"), ev("round(a, 1)"), ev("clamp(a, 1, 2)")]).toEqual([null, null, null, null]);
  });

  it("if takes the else branch when the condition is empty; empty() sees empty text and lists", () => {
    expect(ev("if(a > 1, 1, 2)", {})).toBe(2);
    expect(ev("if(a, 1, 2)", { a: "false" })).toBe(2);
    expect(ev("if(a, 1, 2)", { a: "yes" })).toBe(1);
    expect(ev("empty(a)", { a: "" })).toBe(true);
    expect(ev("empty(a)", { a: [] })).toBe(true);
    expect(ev("coalesce(a, b)", { b: "x" })).toBe("x");
  });

  it("days() counts days between dates, with fractions between date-times and their offsets", () => {
    expect(ev("days(a, b)", { a: "2026-02-27", b: "2026-03-02" })).toBe(3);
    expect(ev("days(a, b)", { a: "2026-01-01T09:00:00Z", b: "2026-01-02T21:00:00Z" })).toBe(1.5);
    expect(ev("days(a, b)", { a: "2026-01-01T09:00+01:00", b: "2026-01-01T09:00Z" })).toBe(0.0416666666666667);
    expect(ev("days(a, b)", { a: "2026-01-01T09:00", b: "2026-01-01T21:00" })).toBe(0.5);
    expect(ev("days(a, b)", { a: "2026-01-03", b: "2026-01-01" })).toBe(-2);
    expect([ev("days(a, b)", { b: "2026-01-01" }), ev("days(a, b)", { a: "soon", b: "2026-01-01" }), ev("days(a, b)", { a: "2026-13-45T99:00", b: "2026-01-01" })]).toEqual([null, null, null]);
  });

  it("add_days() gives the date n days later, n rounded, across month and year ends", () => {
    expect(ev("add_days(a, 7)", { a: "2026-11-29" })).toBe("2026-12-06");
    expect(ev("add_days(a, 2.6)", { a: "2026-12-30T22:15+01:00" })).toBe("2027-01-02");
    expect(ev("add_days(a, -1)", { a: "2026-03-01" })).toBe("2026-02-28");
    expect([ev("add_days(a, 1)", {}), ev("add_days(a, n)", { a: "2026-01-01" }), ev("add_days(a, 1)", { a: 5 })]).toEqual([null, null, null]);
  });
});

describe("calc: comparisons and logic", () => {
  it.each([
    ["2 = 2", true],
    ["2 != 2", false],
    ["2 < 3", true],
    ["3 <= 3", true],
    ["3 > 4", false],
    ["4 >= 5", false],
    ["\"a\" = \"a\"", true],
    ["\"a\" != \"b\"", true],
    ["\"b\" > \"a\"", true],
    ["\"10\" = 10", true],
    ["1 < 2 and 2 < 3", true],
    ["1 > 2 or 2 < 3", true],
    ["not 1 > 2", true],
    ["not (1 < 2 and 3 < 2)", true],
    ["true and false", false],
    ["1 > 2 or 2 > 3 or 3 = 3", true],
  ])("%s is %j", (expr, want) => {
    expect(ev(expr)).toBe(want);
  });

  it("text compares with = as written; dates and date-times compare in time", () => {
    expect(ev("grade = \"again\"", { grade: "again" })).toBe(true);
    expect(ev("a < b", { a: "2026-01-01T23:00+01:00", b: "2026-01-01T22:30Z" })).toBe(true);
    expect(ev("a <= b", { a: "2026-01-02", b: "2026-01-02" })).toBe(true);
    expect(ev("a >= b", { a: "2026-01-01", b: "2026-01-02" })).toBe(false);
  });

  it("a comparison with an empty side is empty; and, or, not read it as false", () => {
    expect(ev("a = 1", {})).toBeNull();
    expect(ev("a > 1 or true", {})).toBe(true);
    expect(ev("a > 1 and true", {})).toBe(false);
    expect(ev("not a", {})).toBe(true);
    expect(ev("not a", { a: 3 })).toBe(false);
  });

  it("a link reads as its value, so it compares with the note it names", () => {
    expect(ev("a = \"[[People/Ada]]\"", { a: "[[People/Ada]]" })).toBe(true);
  });
});

describe("calc: parsing", () => {
  it("generatedRefs lists the columns, never the functions or keywords", () => {
    expect(generatedRefs("calc(if(empty(stability), 1, stability * 2) + `heart-rate` + stability)")).toEqual(["stability", "heart-rate"]);
    expect(generatedRefs("calc(true and not false or null = 1)")).toEqual([]);
    expect(generatedRefs("calc(path)")).toEqual(["path"]);
  });

  it("a calc expression is not a template, even with braces in its text", () => {
    expect(isTemplateExpression("calc(\"{a}\")")).toBe(false);
    expect(ev("\"{a}\"")).toBe("{a}");
  });

  it("parses each expression once and reads `path` as the row's path", () => {
    expect(parseCalc("calc(1 + 1)")).toBe(parseCalc("calc(1 + 1)"));
    expect(ev("path")).toBe("datanotes/main/public/t/x.md");
    expect(ev("'single' = \"single\"")).toBe(true);
    expect(ev("null")).toBeNull();
    expect(ev("ABS(-1)")).toBe(1);
  });

  const refusal = (expr: string) => {
    try {
      generatedRefs(expr);
    } catch (e) {
      const g = e as CalcExpressionError;
      expect(g).toBeInstanceOf(CalcExpressionError);
      expect([g.hint, g.docs]).toEqual([CALC_GUIDANCE.hint, docsUrl("calc")]);
      return g.message;
    }
    throw new Error(`${expr} should be refused`);
  };

  it.each([
    ["calc()", `"calc()": calc() needs an expression inside the parentheses`],
    ["calc(1 +)", `"calc(1 +)": the expression ends where a value is expected`],
    ["calc((1 + 2)", `"calc((1 + 2)": expected a closing ) at the end`],
    ["calc(1 2)", `"calc(1 2)": unexpected "2" (a missing operator or comma?)`],
    ["calc(1 < 2 < 3)", `"calc(1 < 2 < 3)": comparisons do not chain: write a < b and b < c`],
    ["calc(foo(1))", `"calc(foo(1))": foo() is not a function of calc (functions: exp, ln, log, sqrt, pow, abs, round, floor, ceil, min, max, clamp, if, coalesce, empty, days, add_days)`],
    ["calc(if(1, 2))", `"calc(if(1, 2))": if() takes 3 arguments, not 2`],
    ["calc(exp())", `"calc(exp())": exp() takes 1 argument, not 0`],
    ["calc(min())", `"calc(min())": min() takes at least 1 argument, not 0`],
    ["calc(round(1, 2, 3))", `"calc(round(1, 2, 3))": round() takes 1 or 2 arguments, not 3`],
    ["calc(min(1, 2)", `"calc(min(1, 2)": expected a closing ) of min() at the end`],
    ["calc(\"open)", `"calc("open)": the text starting at "open has no closing "`],
    ["calc(`open)", `"calc(\`open)": a column name in backticks needs its closing backtick, like \`heart-rate\``],
    ["calc(a # b)", `"calc(a # b)": "#" is not part of an expression (operators: + - * / ^ = != < <= > >=)`],
    ["calc(and 1)", `"calc(and 1)": expected a value before "and 1"`],
    ["calc(1 * )", `"calc(1 * )": the expression ends where a value is expected`],
    ["calc(1 + ,)", `"calc(1 + ,)": expected a value before ","`],
  ])("%s is refused", (expr, message) => {
    expect(refusal(expr)).toBe(message);
  });

  it("the kind of result, for the column's type", () => {
    const kind = (e: string) => calcType(parseCalc(`calc(${e})`));
    expect(["1 + a", "-a", "round(a)", "days(a, b)", "\"x\"", "a < 1", "not a", "empty(a)", "add_days(a, 1)", "a", "null", "if(a, 1, 2)", "if(a, 1, \"x\")", "coalesce(a, 1)", "coalesce(a, b)", "true"].map(kind)).toEqual([
      "number", "number", "number", "number", "text", "boolean", "boolean", "boolean", "date", "any", "any", "number", "any", "number", "any", "boolean",
    ]);
  });
});

const fm = (v: DbVault, p: string) => Object.fromEntries(readOrderedFromMarkdown(v.read(p)).ordered);
const BODY = "datanotes/main/public/body";

/** Body measurements: the body mass index, its band and the day of the next weigh-in. */
const BODY_TABLE = {
  name: "body",
  options: { filename: "{measured_on}" },
  columns: [
    { name: "measured_on", type: "date", required: true },
    { name: "weight_kg", type: "number" },
    { name: "height_m", type: "number" },
    { name: "bmi", type: "number", generated: "calc(round(weight_kg / height_m ^ 2, 1))" },
    { name: "overweight", type: "boolean", generated: "calc(bmi >= 25)" },
    { name: "next_weigh_in", type: "date", generated: "calc(add_days(measured_on, if(overweight, 7, 30)))" },
  ],
};

async function bodies(): Promise<DbVault> {
  const v = createDbVault({}, { databaseFolder: "datanotes" });
  const r = await createTable(v.app, v.settings, described(BODY_TABLE));
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return v;
}

const computed = (v: DbVault, day: string) => {
  const f = fm(v, `${BODY}/${day}.md`);
  return { bmi: f.bmi, overweight: f.overweight, next_weigh_in: f.next_weigh_in };
};

describe("calc columns on writes", () => {
  it("are computed on insert and on every update, each reading the ones declared before it", async () => {
    const v = await bodies();
    const ins = await insertRow(v.app, v.settings, { table: "body", values: { measured_on: "2026-12-09", weight_kg: 82, height_m: 1.8 } });
    expect(ins.ok, JSON.stringify(ins.violations)).toBe(true);
    expect(computed(v, "2026-12-09")).toEqual({ bmi: 25.3, overweight: true, next_weigh_in: "2026-12-16" });
    const up = await updateRow(v.app, v.settings, { table: "body", path: `${BODY}/2026-12-09.md`, set: { weight_kg: 78 } });
    expect(up.ok, JSON.stringify(up.violations)).toBe(true);
    expect(computed(v, "2026-12-09")).toEqual({ bmi: 24.1, overweight: false, next_weigh_in: "2027-01-08" });
  });

  it("a row without its inputs leaves the results empty", async () => {
    const v = await bodies();
    expect((await insertRow(v.app, v.settings, { table: "body", values: { measured_on: "2026-12-10" } })).ok).toBe(true);
    // no bmi: overweight is empty, so if() takes the else branch
    expect(computed(v, "2026-12-10")).toEqual({ bmi: undefined, overweight: undefined, next_weigh_in: "2027-01-09" });
  });

  it("check_table reports a stale result after a hand edit and recompute_columns fixes it", async () => {
    const v = await bodies();
    expect((await insertRow(v.app, v.settings, { table: "body", values: { measured_on: "2026-12-09", weight_kg: 82, height_m: 1.8 } })).ok).toBe(true);
    const p = `${BODY}/2026-12-09.md`;
    v.write(p, v.read(p).replace("weight_kg: 82", "weight_kg: 70"));
    const c = await checkTable(v.app, v.settings, { table: "body" });
    expect(c.violations.flatMap((x) => x.violations.map((y) => [x.path, y.column, y.code, y.message]))).toEqual([
      [p, "bmi", "generated", "should be 21.6 (computed)"],
      [p, "overweight", "generated", "should be false (computed)"],
      [p, "next_weigh_in", "generated", "should be \"2027-01-08\" (computed)"],
    ]);
    expect((await recomputeColumns(v.app, v.settings, { table: "body" })).ok).toBe(true);
    expect(computed(v, "2026-12-09")).toEqual({ bmi: 21.6, overweight: false, next_weigh_in: "2027-01-08" });
    expect((await checkTable(v.app, v.settings, { table: "body" })).violations).toEqual([]);
  });
});

describe("calc columns are checked when the table is defined", () => {
  const define = async (columns: Record<string, unknown>[]) => {
    const v = createDbVault({});
    try {
      await createTable(v.app, v.settings, described({ name: "t", options: { filename: "{day}" }, columns: [{ name: "day", type: "date", required: true }, { name: "n", type: "number" }, ...columns] }));
    } catch (e) {
      const m = e as MalformedColumnError & { hint?: string; docs?: string };
      expect(m).toBeInstanceOf(MalformedColumnError);
      return [m.message, m.hint, m.docs];
    }
    return null;
  };

  it("a malformed expression: its message, hint and docs", async () => {
    const [message, hint, docs] = (await define([{ name: "x", type: "number", generated: "calc(n +)" }]))!;
    expect(message).toContain(`"calc(n +)": the expression ends where a value is expected`);
    expect([hint, docs]).toEqual([CALC_GUIDANCE.hint, docsUrl("calc")]);
  });

  it("an unknown column, the column itself, or a generated column declared later", async () => {
    expect((await define([{ name: "x", type: "number", generated: "calc(nope + 1)" }]))![0]).toContain(`"generated" reads unknown column "nope"`);
    expect((await define([{ name: "x", type: "number", generated: "calc(x + 1)" }]))![0]).toContain(`"generated" cannot read the column itself`);
    expect((await define([{ name: "x", type: "number", generated: "calc(y + 1)" }, { name: "y", type: "number", generated: "calc(n)" }]))![0]).toContain(`"generated" reads generated column "y", declared after it`);
  });

  it.each([
    [{ name: "x", type: "date", generated: "calc(n + 1)" }, `calc(…) makes a number here: "x" has type date`, `Give "x" type "number" or "integer", or change the expression.`],
    [{ name: "x", type: "number", generated: "calc(n > 1)" }, `calc(…) makes true or false here: "x" has type number`, `Give "x" type "boolean", or change the expression.`],
    [{ name: "x", type: "integer", generated: "calc(add_days(day, 1))" }, `calc(…) makes a date here: "x" has type integer`, `Give "x" type "date", or change the expression.`],
    [{ name: "x", type: "boolean", generated: "calc(\"yes\")" }, `calc(…) makes text here: "x" has type boolean`, `Give "x" type "enum", or change the expression.`],
  ])("a result that does not fit the column's type: %j", async (column, message, hint) => {
    const [m, h, docs] = (await define([column]))!;
    expect(m).toContain(message);
    expect(h).toContain(hint);
    expect(docs).toBe(docsUrl("calc"));
  });

  it("a result whose kind depends on the row, or text in a string column, is accepted", async () => {
    expect(await define([{ name: "x", type: "date", generated: "calc(coalesce(n, day))" }, { name: "y", type: "string", generated: "calc(n * 2)" }])).toBeNull();
  });
});

/**
 * FSRS-6 with its default parameters, as a review log would compute it: the state before the review
 * (empty on the first one), the grade and the time give the stability, difficulty and due date after.
 * Same scheduler as py-fsrs 6 `Scheduler(learning_steps=(), relearning_steps=(), enable_fuzzing=False)`.
 */
const FSRS: Record<string, string> = {
  rating: `calc(if(grade = "again", 1, if(grade = "hard", 2, if(grade = "good", 3, 4))))`,
  elapsed_days: "calc(floor(days(last_review_before, occurred_at)))",
  retrievability: "calc((1 + (0.9 ^ (1 / -0.1542) - 1) * max(elapsed_days, 0) / stability_before) ^ -0.1542)",
  stability_after:
    "calc(max(0.001, if(empty(stability_before), if(rating = 1, 0.212, if(rating = 2, 1.2931, if(rating = 3, 2.3065, 8.2956))), " +
    "if(elapsed_days < 1, stability_before * if(rating >= 2, max(1, exp(0.5425 * (rating - 3 + 0.0912)) * stability_before ^ -0.0658), exp(0.5425 * (rating - 3 + 0.0912)) * stability_before ^ -0.0658), " +
    "if(rating = 1, min(1.4835 * difficulty_before ^ -0.0614 * ((stability_before + 1) ^ 0.2629 - 1) * exp((1 - retrievability) * 1.6483), stability_before / exp(0.5425 * 0.0912)), " +
    "stability_before * (1 + exp(1.8722) * (11 - difficulty_before) * stability_before ^ -0.1666 * (exp((1 - retrievability) * 0.796) - 1) * if(rating = 2, 0.6014, 1) * if(rating = 4, 1.8729, 1)))))))",
  difficulty_after:
    "calc(clamp(if(empty(difficulty_before), 6.4133 - exp(0.8334 * (rating - 1)) + 1, 0.001 * (6.4133 - exp(0.8334 * 3) + 1) + 0.999 * (difficulty_before + (10 - difficulty_before) * (-3.0194 * (rating - 3)) / 9)), 1, 10))",
  interval_days: "calc(clamp(round(stability_after), 1, 36500))",
  due: "calc(add_days(occurred_at, interval_days))",
};

/** Reviews scheduled by py-fsrs 6.3: the state before, the review, and the state after. */
const PY_FSRS = [
  { stability_before: null, difficulty_before: null, last_review_before: null, occurred_at: "2026-01-01T09:00:00Z", grade: "hard", stability_after: 1.2931, difficulty_after: 5.112170705601056, due: "2026-01-02" },
  { stability_before: 1.2931, difficulty_before: 5.112170705601056, last_review_before: "2026-01-01T09:00:00Z", occurred_at: "2026-01-01T09:00:00Z", grade: "again", stability_after: 0.4514029154253082, difficulty_after: 8.378632117467106, due: "2026-01-02" },
  { stability_before: 0.4514029154253082, difficulty_before: 8.378632117467106, last_review_before: "2026-01-01T09:00:00Z", occurred_at: "2026-01-02T12:00:00Z", grade: "good", stability_after: 1.6688549074585044, difficulty_after: 8.365481854646477, due: "2026-01-04" },
  { stability_before: 1.1868037424672997, difficulty_before: 9.433753765569717, last_review_before: "2026-01-05T15:00:00Z", occurred_at: "2026-01-06T15:00:00Z", grade: "again", stability_after: 0.3416587358325812, difficulty_after: 9.799107082513999, due: "2026-01-07" },
  { stability_before: 46.218346682041464, difficulty_before: 7.808046038002015, last_review_before: "2026-02-19T18:00:00Z", occurred_at: "2026-02-19T18:00:00Z", grade: "hard", stability_after: 46.218346682041464, difficulty_after: 8.530107184267946, due: "2026-04-06" },
  { stability_before: 1.2931, difficulty_before: 5.112170705601056, last_review_before: "2026-01-01T09:00:00Z", occurred_at: "2026-01-01T09:00:00Z", grade: "good", stability_after: 1.3358997622047517, difficulty_after: 5.102286904192293, due: "2026-01-02" },
  { stability_before: 11.687482913582336, difficulty_before: 1.0, last_review_before: "2026-01-02T09:00:00Z", occurred_at: "2026-01-26T09:00:00Z", grade: "good", stability_after: 78.58252904092515, difficulty_after: 1.0, due: "2026-04-15" },
  { stability_before: 0.212, difficulty_before: 6.4133, last_review_before: "2026-01-01T09:00:00Z", occurred_at: "2026-01-01T12:00:00Z", grade: "easy", stability_after: 0.42437996387663374, difficulty_after: 5.200020369516838, due: "2026-01-02" },
];

describe("calc: FSRS-6 written as generated columns matches py-fsrs", () => {
  it.each(PY_FSRS.map((c) => [c.grade, c.occurred_at, c]))("%s at %s", (_g, _t, c) => {
    const row: Record<string, unknown> = { ...c };
    for (const [name, expr] of Object.entries(FSRS)) row[name] = evalGenerated(expr, (k) => row[k], "x.md");
    expect(row.stability_after as number).toBeCloseTo(c.stability_after, 10);
    expect(row.difficulty_after as number).toBeCloseTo(c.difficulty_after, 10);
    expect(row.due).toBe(c.due);
  });
});
