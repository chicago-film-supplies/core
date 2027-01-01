/**
 * Lint rule `cfs/no-datetime-text-order`: a stored datetime is never ordered as
 * text (api-cloudrun#911). Loaded by `lint.plugins` in `deno.json`, so
 * `deno task lint` and the editor both report it.
 *
 * Stored datetimes are Chicago-offset strings. Comparing two of them as text is
 * silently wrong in four ways, and no storage audit can see it, because both
 * values are correct:
 *
 * 1. Offset form against `Z` form (`toISOString()`).
 * 2. A start-of-day bound against an instant on the same day. 163 of 1,759 prod
 *    settlements carry a time of day (2027-01-01).
 * 3. A bare `YYYY-MM-DD` against a full datetime.
 * 4. The hour that repeats in November: `01:30-05:00` is before `01:10-06:00`.
 *
 * To compare instants use `Date.parse` on both sides, or date-fns `compareAsc`
 * in a sort. To compare days use `chicagoDaysBetween` (`src/utils/dates.ts`).
 *
 * ## What it matches
 *
 * A property read whose name is in {@link DATETIME_FIELDS}, as EITHER side of
 * `<` `>` `<=` `>=`, as the receiver or argument of `.localeCompare()`, or
 * mapped out and sorted with no comparator (`.map((x) => x.date).sort()`). A
 * value inside a call (`Date.parse(x.date)`) is not a property read, so it passes.
 *
 * ⚠️ **What it does NOT see:** a date copied to a local variable first, one run
 * through `.slice(0, 10)`, and `===`. It has no types, so a NUMBER or a
 * `YYYY-MM-DD` field of the same name reports too; silence those with
 * `// deno-lint-ignore cfs/no-datetime-text-order -- <reason>`.
 *
 * api-cloudrun carries a copy, at the same path. Change both together. Each
 * repo's own test checks the name list against the stored schemas.
 *
 * @module
 */

/** Every stored ISO datetime field name, then the names our folds give a derived one. */
export const DATETIME_FIELDS: ReadonlySet<string> = new Set([
  "applied_from",
  "applied_to",
  "at",
  "collection_end",
  "collection_start",
  "date",
  "delivery_end",
  "delivery_start",
  "due_at",
  "due_date",
  "effective_from",
  "end",
  "observed_at",
  "resets_at",
  "start",
  // Derived: never stored under these names, always a datetime.
  "anchor_date",
  "as_of",
  "asOfPaymentDate",
  "billed_end",
  "billed_start",
  "fromDate",
  "toDate",
]);

const ORDER_OPERATORS: ReadonlySet<string> = new Set(["<", ">", "<=", ">="]);

const MESSAGE = "A stored datetime is compared as text, which is silently wrong across offsets and times of day.";
const HINT = "Instants: `Date.parse(a) < Date.parse(b)`, or date-fns `compareAsc` in a sort. " +
  "Days: `chicagoDaysBetween(a, b)` from `@cfs/core/utils/dates`.";

/** The expression under `!`, `as`, `satisfies`, `?.`, parentheses, and the left of `??`. */
function bare(node: Deno.lint.Node): Deno.lint.Node {
  switch (node.type) {
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ChainExpression":
      return bare(node.expression);
    case "LogicalExpression":
      return bare(node.left);
    default:
      return node;
  }
}

function isDatetimeRead(node: Deno.lint.Node): boolean {
  const n = bare(node);
  return n.type === "MemberExpression" && !n.computed && n.property.type === "Identifier" &&
    DATETIME_FIELDS.has(n.property.name);
}

/** A number literal or arithmetic: `now - hit.at < TTL`, `row.start < 3`. */
function isNumeric(node: Deno.lint.Node): boolean {
  const n = bare(node);
  return n.type === "BinaryExpression" || (n.type === "Literal" && typeof n.value === "number");
}

/** `xs.map((x) => x.date)` */
function mapsToDatetime(node: Deno.lint.Node): boolean {
  const n = bare(node);
  if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression") return false;
  if (n.callee.property.type !== "Identifier" || n.callee.property.name !== "map") return false;
  const fn = n.arguments[0];
  return fn?.type === "ArrowFunctionExpression" && isDatetimeRead(fn.body);
}

const plugin: Deno.lint.Plugin = {
  name: "cfs",
  rules: {
    "no-datetime-text-order": {
      create(context) {
        const report = (node: Deno.lint.Node) => context.report({ node, message: MESSAGE, hint: HINT });
        return {
          BinaryExpression(node) {
            if (!ORDER_OPERATORS.has(node.operator)) return;
            if (isNumeric(node.left) || isNumeric(node.right)) return;
            if (isDatetimeRead(node.left) || isDatetimeRead(node.right)) report(node);
          },
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return;
            const method = callee.property.name;
            if (method === "localeCompare") {
              if (isDatetimeRead(callee.object) || node.arguments.some(isDatetimeRead)) report(node);
            } else if ((method === "sort" || method === "toSorted") && node.arguments.length === 0) {
              if (mapsToDatetime(callee.object)) report(node);
            }
          },
        };
      },
    },
  },
};

export default plugin;
