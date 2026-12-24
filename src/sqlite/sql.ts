/**
 * A small SQLite tokenizer: enough to split a script into statements and to
 * normalise schema SQL without touching string literals or quoted names.
 */

export interface Token {
  readonly kind: "word" | "string" | "quoted" | "number" | "punct" | "param";
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/** Tokens of `sql`, without whitespace and comments. Throws on an unterminated literal. As in SQLite, a /* comment may run to the end. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const push = (kind: Token["kind"], start: number) => tokens.push({ kind, text: sql.slice(start, i), start, end: i });
  while (i < sql.length) {
    const c = sql[i]!;
    const start = i;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      i = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close < 0 ? sql.length : close + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      i++;
      for (;;) {
        if (i >= sql.length) throw new Error(`unterminated ${c} literal`);
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue; } // doubled quote escapes itself
          i++;
          break;
        }
        i++;
      }
      push(c === "'" ? "string" : "quoted", start);
      continue;
    }
    if (c === "[") {
      const close = sql.indexOf("]", i);
      if (close < 0) throw new Error("unterminated [identifier]");
      i = close + 1;
      push("quoted", start);
      continue;
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      while (i < sql.length && /[\w$\u0080-￿]/.test(sql[i]!)) i++;
      push("word", start);
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      while (i < sql.length && /[\w.]/.test(sql[i]!)) i++;
      push("number", start);
      continue;
    }
    if (c === "?" || c === ":" || c === "@" || c === "$") {
      i++;
      while (i < sql.length && /[\w]/.test(sql[i]!)) i++;
      push("param", start);
      continue;
    }
    const two = sql.slice(i, i + 2);
    i += ["||", "<=", ">=", "==", "!=", "<>", "<<", ">>", "->"].includes(two) ? (sql.slice(i, i + 3) === "->>" ? 3 : 2) : 1;
    push("punct", start);
  }
  return tokens;
}

const keyword = (token: Token | undefined, ...words: string[]) =>
  token?.kind === "word" && words.includes(token.text.toUpperCase());

/**
 * Splits a script into complete statements (without trailing semicolons).
 * SQLite's grammar ends every command in a trigger body with ";" and the body
 * itself with "END", so inside CREATE [TEMP] TRIGGER a semicolon only ends
 * the statement right after "; END". That holds even when END or BEGIN are
 * used as names, and CASE ... END needs no special handling.
 */
export function splitStatements(sql: string): string[] {
  const tokens = tokenize(sql);
  const statements: string[] = [];
  let first = 0;
  const isSemicolon = (token: Token | undefined) => token?.kind === "punct" && token.text === ";";
  for (let t = 0; t < tokens.length; t++) {
    if (!isSemicolon(tokens[t])) continue;
    const a = tokens[first + 1];
    const trigger = keyword(tokens[first], "CREATE") && (keyword(a, "TRIGGER") || (keyword(a, "TEMP", "TEMPORARY") && keyword(tokens[first + 2], "TRIGGER")));
    if (trigger && !(keyword(tokens[t - 1], "END") && isSemicolon(tokens[t - 2]))) continue;
    if (t > first) statements.push(sql.slice(tokens[first]!.start, tokens[t - 1]!.end));
    first = t + 1;
  }
  if (first < tokens.length) statements.push(sql.slice(tokens[first]!.start, tokens.at(-1)!.end));
  return statements;
}

/** A short label from a statement's leading words, never its literals: "INSERT INTO notes". */
export function statementLabel(sql: string, words = 4): string {
  try {
    return tokenize(sql)
      .slice(0, words)
      .map((token) => (token.kind === "string" || token.kind === "number" ? "?" : token.text))
      .join(" ");
  } catch {
    return "statement";
  }
}

/**
 * Normalises schema SQL: drops comments, collapses whitespace outside
 * literals and unquotes plain names (SQLite writes `"notes"` when it renames a
 * table), so formatting differences vanish but `DEFAULT 'a  b'` and
 * `DEFAULT 'a b'` stay different.
 */
export function normalizeSql(sql: string | null): string | null {
  if (sql === null) return null;
  let tokens: Token[];
  try {
    tokens = tokenize(sql);
  } catch {
    return sql.trim(); // unparseable: compare as written
  }
  if (tokens.at(-1)?.text === ";") tokens = tokens.slice(0, -1);
  return render(tokens);
}

/** Words that mean something else without quotes. */
const LITERAL_WORDS = /^(true|false|null|current_(time|date|timestamp))$/i;

function render(tokens: readonly Token[]): string {
  let out = "";
  // As before: no space around ( ) and commas, one space elsewhere.
  const tight = (token: Token | undefined) => token?.kind === "punct" && ["(", ")", ","].includes(token.text);
  tokens.forEach((token, i) => {
    const previous = tokens[i - 1];
    out += (!previous || tight(previous) || tight(token) ? "" : " ") + (keyword(previous, "DEFAULT") ? token.text : plainName(token));
  });
  return out;
}

/** A quoted name without its quotes when it does not need them; any other token as written. */
function plainName(token: Token): string {
  const name = token.kind === "quoted" ? token.text.slice(1, -1) : "";
  return /^[A-Za-z_][\w$]*$/.test(name) && !LITERAL_WORDS.test(name) ? name : token.text;
}

export interface Definitions {
  /** The comma-separated items inside a CREATE statement's first parentheses, normalised. */
  readonly items: readonly string[];
  /** Every CHECK (...) in the statement, normalised. */
  readonly checks: readonly string[];
  /** Per item: what the pragmas do not report (collation, generated expression, deferral). */
  readonly extras: readonly string[];
  /** What follows the parentheses: table options, or a partial index's WHERE. */
  readonly tail: string;
  readonly autoincrement: boolean;
}

/** Reads the parts of CREATE TABLE and CREATE INDEX that SQLite's pragmas leave out. */
export function definitions(sql: string | null): Definitions {
  let tokens: Token[] = [];
  try { tokens = tokenize(sql ?? ""); } catch { /* compared by the pragmas alone */ }
  /** Index just past the group that opens at `open`. */
  const groupEnd = (list: readonly Token[], open: number) => {
    let depth = 0;
    for (let i = open; i < list.length; i++) {
      if (list[i]!.kind !== "punct") continue;
      if (list[i]!.text === "(") depth++;
      if (list[i]!.text === ")" && --depth === 0) return i + 1;
    }
    return list.length;
  };
  const isOpen = (token: Token | undefined) => token?.kind === "punct" && token.text === "(";
  const open = tokens.findIndex(isOpen);
  if (open < 0) return { items: [], checks: [], extras: [], tail: "", autoincrement: false };
  const end = groupEnd(tokens, open);
  const items: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens.slice(open + 1, end - 1)) {
    if (token.kind === "punct" && token.text === "(") depth++;
    if (token.kind === "punct" && token.text === ")") depth--;
    if (depth === 0 && token.kind === "punct" && token.text === ",") items.push([]);
    else items.at(-1)!.push(token);
  }
  const checks: string[] = [];
  const extras = items.map((item) => {
    const found: string[] = [];
    for (let i = 1; i < item.length; i++) {
      if (keyword(item[i], "CHECK") && isOpen(item[i + 1])) i = groupEnd(item, i + 1) - 1; // its inside is not the column's
      else if (keyword(item[i], "COLLATE")) found.push(`COLLATE ${plainName(item[i + 1]!).toUpperCase()}`);
      else if (keyword(item[i], "AS") && isOpen(item[i + 1])) {
        const close = groupEnd(item, i + 1);
        found.push(`AS ${render(item.slice(i + 1, close))}`);
        i = close - 1;
      } else if (keyword(item[i], "DEFERRABLE")) {
        found.push(render(item.slice(keyword(item[i - 1], "NOT") ? i - 1 : i, i + 3)));
      }
    }
    item.forEach((token, i) => {
      if (keyword(token, "CHECK") && isOpen(item[i + 1])) checks.push(render(item.slice(i + 1, groupEnd(item, i + 1))));
    });
    return found.length ? `${plainName(item[0]!)} ${found.join(" ")}` : "";
  }).filter(Boolean);
  return {
    items: items.map((item) => render(item)),
    checks: checks.sort(),
    extras: extras.sort(),
    tail: render(tokens.slice(end).filter((token) => token.text !== ";")),
    autoincrement: tokens.some((token) => keyword(token, "AUTOINCREMENT")),
  };
}

/**
 * For a PRAGMA statement: its label when it sets a value ("PRAGMA
 * foreign_keys"), null when it only reads. Undefined for any other statement.
 * Some pragmas take effect while SQLite compiles them, so callers must not
 * compile a pragma just to find out whether it writes.
 */
export function pragmaWrite(sql: string): string | null | undefined {
  let tokens: Token[];
  try { tokens = tokenize(sql); } catch { return undefined; }
  if (!keyword(tokens[0], "PRAGMA")) return undefined;
  let i = 1;
  if (tokens[i + 1]?.text === ".") i += 2; // schema.name
  const name = tokens[i];
  const next = tokens[i + 1];
  return next && (next.text === "=" || next.text === "(") ? `PRAGMA ${name?.text ?? ""}` : null;
}
