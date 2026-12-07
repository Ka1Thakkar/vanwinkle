import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const work = mkdtempSync(join(tmpdir(), "vanwinkle-instrument-"));
const outside = mkdtempSync(join(tmpdir(), "vanwinkle-instrument-outside-"));
after(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Records the crash events of `body` (which gets `db`) in a fresh process. */
function record(body: string): { kind: string; label: string }[] {
  const script = `
    const { installCrashInstrumentation } = await import(${JSON.stringify(join(import.meta.dirname, "../src/crash/instrument.ts"))});
    const collect = installCrashInstrumentation(${JSON.stringify(work)}, { mode: "record" }, () => {});
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(join(work, `${Math.random()}.sqlite`))});
    ${body}
    db.close();
    console.log(JSON.stringify(collect().map(({ kind, label }) => ({ kind, label }))));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8" }));
}

describe("crash instrumentation", () => {
  it("gives each writing statement in an exec script one crash point, and reads none", () => {
    const events = record(`db.exec("CREATE TABLE a (x); SELECT * FROM a; WITH c AS (SELECT 1) INSERT INTO a SELECT * FROM c; ALTER TABLE a ADD COLUMN y; PRAGMA user_version; PRAGMA user_version = 2;");`);
    assert.deepEqual(events.map((e) => `${e.kind} ${e.label}`), [
      "sql CREATE TABLE a", "sql INSERT a", "sql ALTER TABLE a", "sql PRAGMA user_version", "close close database",
    ]);
  });

  it("gives prepared writes, including CTE writes, a crash point on every run", () => {
    const events = record(`
      db.exec("CREATE TABLE a (x)");
      const write = db.prepare("WITH c AS (SELECT ? AS v) INSERT INTO a SELECT v FROM c");
      write.run(1); write.run(2);
      db.prepare("SELECT count(*) FROM a").get();
    `);
    assert.deepEqual(events.map((e) => `${e.kind} ${e.label}`), ["sql CREATE TABLE a", "run run INSERT a", "run run INSERT a", "close close database"]);
  });

  it("covers sync, callback, promise and descriptor file writes inside the work directory", () => {
    const events = record(`
      const fs = await import("node:fs");
      const { writeFile } = await import("node:fs/promises");
      const dir = ${JSON.stringify(work)};
      fs.writeFileSync(dir + "/a", "1");
      await writeFile(dir + "/b", "2");
      await new Promise((done) => fs.rename(dir + "/b", dir + "/c", done));
      const fd = fs.openSync(dir + "/d", "w"); fs.writeSync(fd, "x"); fs.fsyncSync(fd); fs.closeSync(fd);
      fs.writeFileSync(${JSON.stringify(join(outside, "ignored"))}, "outside");
    `).filter((e) => e.kind === "fs");
    assert.deepEqual(events.map((e) => e.label), [
      "fs.writeFile /a", "fs.promises.writeFile /b", "fs.rename /b → /c", "fs.open /d w", "fs.write (descriptor)", "fs.fsync (descriptor)",
    ]);
  });

  it("keeps literals out of labels", () => {
    const events = record(`db.exec("CREATE TABLE a (x); INSERT INTO a VALUES ('secret');"); db.prepare("INSERT INTO a VALUES ('also secret')").run();`);
    assert.ok(!JSON.stringify(events).includes("secret"), JSON.stringify(events));
  });
});
