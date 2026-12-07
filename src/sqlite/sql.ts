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

/** Tokens of `sql`, without whitespace and comments. Throws on an unterminated literal or comment. */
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
      if (close < 0) throw new Error("unterminated comment");
      i = close + 2;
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
 * Semicolons inside a trigger body (BEGIN ... END, with CASE ... END inside)
 * do not end the statement.
 */
export function splitStatements(sql: string): string[] {
  const tokens = tokenize(sql);
  const statements: string[] = [];
  let first = 0;
  let trigger = false;
  let depth = 0;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    if (t === first || (t === first + 1 && keyword(tokens[first], "CREATE"))) {
      // CREATE [TEMP|TEMPORARY] TRIGGER
      const a = tokens[first + 1];
      const b = tokens[first + 2];
      trigger = keyword(tokens[first], "CREATE") && (keyword(a, "TRIGGER") || (keyword(a, "TEMP", "TEMPORARY") && keyword(b, "TRIGGER")));
    }
    if (trigger && keyword(token, "BEGIN", "CASE")) depth++;
    else if (trigger && keyword(token, "END")) depth--;
    if (token.text === ";" && token.kind === "punct" && (!trigger || depth <= 0)) {
      if (t > first) statements.push(sql.slice(tokens[first]!.start, tokens[t - 1]!.end));
      first = t + 1;
      trigger = false;
      depth = 0;
    }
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
 * Normalises schema SQL: drops comments and collapses whitespace outside
 * literals, so formatting differences vanish but `DEFAULT 'a  b'` and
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
  let out = "";
  // As before: no space around ( ) and commas, one space elsewhere.
  const tight = (token: Token | undefined) => token?.kind === "punct" && ["(", ")", ","].includes(token.text);
  tokens.forEach((token, i) => {
    const previous = tokens[i - 1];
    out += (!previous || tight(previous) || tight(token) ? "" : " ") + token.text;
  });
  return out;
}
