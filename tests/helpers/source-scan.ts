/**
 * Source-text scanning for the guards that read `.ts` files as text.
 *
 * Two earlier guards each carried a private comment stripper
 * (`interface-optionality.test.ts`, `typesenseFieldCoverage.test.ts`) and
 * neither handled strings, so a quoted `//` or a prose "as the" read as code.
 * This is the one copy. Everything here REPLACES with spaces and keeps newlines,
 * so a byte offset in the result is the same offset in the original and a line
 * number never moves.
 *
 * ⚠️ It is a scanner, not a parser. Known limits, stated rather than hidden:
 *  - a `${…}` interpolation inside a template literal is blanked with the rest
 *    of the template, so a cast written inside one is not seen;
 *  - a regex literal is recognised only by the character before its `/`
 *    (an operator, an open bracket, `,`, `;`, or the start of the file).
 */

/** Characters after which a `/` begins a regex literal rather than a division. */
const REGEX_PRECEDERS = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "~",
  "^",
]);

function blankRange(src: string, from: number, to: number): string {
  return src.slice(from, to).replace(/[^\n]/g, " ");
}

function scan(src: string, blankStrings: boolean): string {
  let out = "";
  let i = 0;
  let lastSignificant = "";
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === "//") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += blankRange(src, i, stop);
      i = stop;
      continue;
    }
    if (two === "/*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += blankRange(src, i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      let depth = 0; // `${` nesting, template literals only
      while (j < src.length) {
        const d = src[j];
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (c === "`" && d === "$" && src[j + 1] === "{") {
          depth += 1;
          j += 2;
          continue;
        }
        if (c === "`" && depth > 0 && d === "}") {
          depth -= 1;
          j += 1;
          continue;
        }
        if (d === c && depth === 0) break;
        if (c !== "`" && d === "\n") break; // unterminated: stop at the line
        j += 1;
      }
      const stop = Math.min(j + 1, src.length);
      if (blankStrings) {
        out += c + blankRange(src, i + 1, Math.max(i + 1, stop - 1)) +
          (stop - 1 > i ? src[stop - 1] : "");
      } else out += src.slice(i, stop);
      lastSignificant = c;
      i = stop;
      continue;
    }
    if (
      c === "/" &&
      (lastSignificant === "" || REGEX_PRECEDERS.has(lastSignificant))
    ) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        const d = src[j];
        if (d === "\\") j += 1;
        else if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j += 1;
      }
      if (src[j] === "/") {
        // a regex literal: its body can hold quotes and `as`, so blank it too
        const stop = j + 1;
        out += blankStrings
          ? "/" + blankRange(src, i + 1, stop - 1) + "/"
          : src.slice(i, stop);
        lastSignificant = "/";
        i = stop;
        continue;
      }
    }
    out += c;
    if (!/\s/.test(c)) lastSignificant = c;
    i += 1;
  }
  return out;
}

/** Blank comments only. Strings are left intact. */
export function blankComments(src: string): string {
  return scan(src, false);
}

/**
 * Blank comments, string/template/regex contents (delimiters stay), and the
 * `import … from` / `export { … }` / `export * as x from` clauses, whose `as`
 * is a rename and not a cast.
 */
export function blankCommentsAndStrings(src: string): string {
  const blanked = scan(src, true);
  return blanked
    .replace(
      /\b(?:import|export)\b(?:\s+type)?\s*(?:\*\s*as\s+\w+|\{[^}]*\}|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s*as\s+\w+))?)\s*from\s*["'`]\s*["'`]/g,
      (m) => m.replace(/[^\n]/g, " "),
    )
    .replace(
      /\bexport\s*(?:type\s*)?\{[^}]*\}/g,
      (m) => m.replace(/[^\n]/g, " "),
    );
}

export type CastKind = "unknownAs" | "record" | "never" | "any" | "other";

export interface CastCounts {
  unknownAs: number;
  record: number;
  never: number;
  any: number;
  other: number;
  /** Lines carrying a `// cast: <reason>` marker. Casts on or just below one are not counted above. */
  marked: number;
  /** Calls to `getInitialValues(`. */
  getInitialValues: number;
}

export const CAST_KINDS: readonly (keyof CastCounts)[] = [
  "unknownAs",
  "record",
  "never",
  "any",
  "other",
  "marked",
  "getInitialValues",
];

/** Count the casts and form seeds in one source file. */
export function countCasts(raw: string): CastCounts {
  const code = blankCommentsAndStrings(raw);
  const counts: CastCounts = {
    unknownAs: 0,
    record: 0,
    never: 0,
    any: 0,
    other: 0,
    marked: 0,
    getInitialValues: 0,
  };

  const markedLines = new Set<number>();
  raw.split("\n").forEach((line, idx) => {
    // a marker is a line comment; a doc or block comment that quotes one is prose
    if (!/^\s*(\*|\/\*)/.test(line) && /\/\/\s*cast:\s*\S/.test(line)) {
      markedLines.add(idx + 1); // the marker's own line
      markedLines.add(idx + 2); // and the line below it
    }
  });

  // A cast is `as` between whitespace/closer and a type. `.as(` and `as:` never match.
  const re =
    /(?<=[\s)\]}>"'`\w])\bas\s+(?!const\b)(unknown\s+as\b|never\b|any\b|Record\s*<\s*string\s*,\s*unknown\s*>|[A-Za-z_{[(])/g;
  let lineCursor = 1;
  let offsetCursor = 0;
  for (const m of code.matchAll(re)) {
    // incremental line number: matches arrive in order
    for (let k = offsetCursor; k < m.index; k++) {
      if (code[k] === "\n") lineCursor += 1;
    }
    offsetCursor = m.index;
    if (markedLines.has(lineCursor)) {
      counts.marked += 1; // one per excused CAST, so a marker over two casts counts two
      continue;
    }
    const t = m[1];
    if (t.startsWith("unknown")) counts.unknownAs += 1;
    else if (t === "never") counts.never += 1;
    else if (t === "any") counts.any += 1;
    else if (t.startsWith("Record")) counts.record += 1;
    else counts.other += 1;
  }

  counts.getInitialValues =
    [...code.matchAll(/\bgetInitialValues\s*\(/g)].length;
  return counts;
}
