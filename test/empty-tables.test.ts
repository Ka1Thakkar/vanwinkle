import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { formatMarkdown, formatReport, jsonReport } from "../src/index.ts";
import { app, cleanUp, run, show } from "./subject/tiny.ts";

after(cleanUp);

// Schema 1 has notes with rows, and three tables without: the upgrade rebuilds one, drops one and leaves one alone.
const APP = app(`
  if (ver(db) < v) {
    db.exec("BEGIN");
    if (ver(db) < 1) db.exec(m1 + "CREATE TABLE tags (name TEXT); CREATE TABLE drafts (body TEXT); CREATE TABLE same (id INTEGER);");
    if (ver(db) < 2 && v >= 2) db.exec(m2 + "ALTER TABLE tags ADD COLUMN colour TEXT; DROP TABLE drafts;");
    db.exec("PRAGMA user_version = " + v + "; COMMIT");
  }`);
const CHECKS = { checks: ["upgrade"] } as const;

describe("tables without rows", () => {
  it("lists those the upgrade changes, and does not fail for them", async () => {
    const report = await run(APP, CHECKS);
    assert.deepEqual(report.emptyTables, [{ table: "drafts", schemaVersions: [1] }, { table: "tags", schemaVersions: [1] }]);
    assert.deepEqual(report.findings, [], show(report));
    assert.equal(jsonReport(report, { strict: true }).passed, true);
    assert.match(formatReport(report), /every check passed[^]*not tested with data, because .*: drafts, tags \(schema 1\)/);
    assert.match(formatMarkdown(report), /✅ passed[^]*Not tested with data, because .*: drafts, tags \(schema 1\)\. \[What to do\]/);
  });

  it("does not list one that has rows in another database of the same version", async () => {
    const report = await run(APP, { ...CHECKS, extra: `fixtures: { dir: "./fixtures", synthesize: true }` });
    assert.deepEqual(report.emptyTables, []);
  });

  it("leaves out what expect.empty names, and says when that is out of date", async () => {
    const report = await run(APP, { ...CHECKS, extra: `expect: { empty: { drafts: "never written", same: "not changed" } }` });
    assert.deepEqual(report.emptyTables.map(({ table }) => table), ["tags"]);
    assert.deepEqual(report.notes.map(({ message }) => message), ["expect.empty names same, but there is no such table that the upgrade changes and that has no rows"]);
  });

  it("says nothing when it runs one finding again", async () => {
    assert.deepEqual((await run(APP, { only: { check: "upgrade", fixture: "schema-1" } })).emptyTables, []);
  });

  it("shortens a long list of versions", async () => {
    const report = await run(APP, CHECKS);
    const text = formatReport({ ...report, emptyTables: [{ table: "a", schemaVersions: [1, 2, 4, 9] }, { table: "b", schemaVersions: [1, 2, 4, 9] }, { table: "c", schemaVersions: [4, 9] }] });
    assert.match(text, /: a, b \(4 versions, schema 1 to 9\); c \(schema 4, 9\)$/);
  });
});
