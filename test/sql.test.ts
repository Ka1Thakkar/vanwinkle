import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { splitStatements } from "../src/sqlite/sql.ts";

describe("splitStatements", () => {
  const cases: [string, string, number][] = [
    ["plain statements and a trailing comment", "CREATE TABLE t (x); INSERT INTO t VALUES (';'); -- done;", 2],
    ["a trigger with nested CASE", "CREATE TABLE t (x); CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = CASE WHEN x > 1 THEN 1 ELSE 2 END; DELETE FROM t WHERE x = 3; END; INSERT INTO t VALUES (1)", 3],
    ["END and BEGIN used as names in a TEMP trigger", "CREATE TABLE t (\"end\", \"begin\"); CREATE TABLE u (\"end\"); CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO u(end) VALUES (new.end); INSERT INTO u(end) VALUES (new.begin); END; INSERT INTO t VALUES (1, 2)", 4],
    ["a CTE write", "WITH c AS (SELECT 1 AS v) SELECT v FROM c; CREATE TABLE t (x); WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c", 3],
  ];
  for (const [name, script, count] of cases) {
    it(`splits ${name} the way SQLite runs it`, () => {
      const statements = splitStatements(script);
      assert.equal(statements.length, count, statements.join("\n---\n"));
      // Running the pieces one by one must succeed, like the whole script.
      const db = new DatabaseSync(":memory:");
      for (const statement of statements) db.exec(statement);
      db.close();
    });
  }
});
