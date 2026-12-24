import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const work = mkdtempSync(join(tmpdir(), "vanwinkle-instrument-"));
const outside = mkdtempSync(join(tmpdir(), "vanwinkle-instrument-outside-"));
after(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Records the crash events of `body` (which gets `db`) in a fresh process, or kills it at event `killAt`. */
function record(body: string, options: { killAt?: number; path?: string; directory?: string } = {}): { kind: string; label: string }[] {
  const mode = options.killAt === undefined ? { mode: "record" } : { mode: "kill", at: options.killAt };
  const script = `
    const { installCrashInstrumentation } = await import(${JSON.stringify(join(import.meta.dirname, "../src/crash/instrument.ts"))});
    const collect = installCrashInstrumentation(${JSON.stringify(options.directory ?? work)}, ${JSON.stringify(mode)}, () => {});
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(options.path ?? join(work, `${Math.random()}.sqlite`))});
    ${body}
    db.close();
    console.log(JSON.stringify(collect().map(({ kind, label }) => ({ kind, label }))));
  `;
  if (options.killAt !== undefined) {
    try { execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { stdio: "ignore" }); } catch { /* killed */ }
    return [];
  }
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
      const fd2 = await new Promise((done) => fs.open(dir + "/e", "w", (error, fd) => done(fd)));
      await new Promise((done) => fs.write(fd2, "y", done));
      await new Promise((done) => fs.close(fd2, done));
      const handle = await fs.promises.open(dir + "/f", "w");
      await handle.write("z"); await handle.sync(); await handle.close();
      fs.writeFileSync(${JSON.stringify(join(outside, "ignored"))}, "outside");
    `).filter((e) => e.kind === "fs");
    assert.deepEqual(events.map((e) => e.label), [
      "fs.writeFile /a", "fs.promises.writeFile /b", "fs.rename /b → /c", "fs.open /d w", "fs.write (descriptor)", "fs.fsync (descriptor)",
      "fs.open /e w", "fs.write (descriptor)", "fs.promises.open /f w", "filehandle.write (descriptor)", "filehandle.sync (descriptor)",
    ]);
  });

  it("puts a pragma's crash point before anything compiles it", async () => {
    const body = `db.exec("CREATE TABLE a (x); PRAGMA user_version = 7;"); db.prepare("PRAGMA foreign_keys = ON");`;
    const events = record(body);
    assert.deepEqual(events.map((e) => `${e.kind} ${e.label}`), ["sql CREATE TABLE a", "sql PRAGMA user_version", "run run PRAGMA foreign_keys", "close close database"]);
    const path = join(work, "pragma.sqlite");
    record(body, { killAt: 1, path });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 0);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'a'").get());
    db.close();
  });

  it("covers descriptors handed to writeFile, file handles, backup() and disposal", () => {
    const events = record(`
      const fs = await import("node:fs");
      const { backup } = await import("node:sqlite");
      const dir = ${JSON.stringify(work)};
      const fd = fs.openSync(dir + "/g", "w"); fs.writeFileSync(fd, "x"); fs.closeSync(fd);
      const handle = await fs.promises.open(dir + "/h", "w"); await fs.promises.writeFile(handle, "y"); await handle.close();
      db.exec("CREATE TABLE a (x)");
      await backup(db, dir + "/copy.sqlite");
      const other = new DatabaseSync(dir + "/other.sqlite"); other.exec("PRAGMA user_version = 1"); other[Symbol.dispose]();
    `);
    const labels = events.map((e) => e.label);
    for (const label of ["fs.writeFile (descriptor)", "fs.promises.writeFile (descriptor)", "sqlite.backup /copy.sqlite"]) assert.ok(labels.includes(label), labels.join("\n"));
    assert.equal(labels.filter((label) => label === "close database").length, 2, labels.join("\n"));
  });

  it("gives a path the same label whichever way the work directory is spelled", () => {
    const real = realpathSync(work);
    const link = join(outside, "a-shorter-or-longer-name-for-the-same-directory");
    symlinkSync(real, link);
    const labels = [link, real].map((directory) => record(`(await import("node:fs")).writeFileSync(${JSON.stringify(join(real, "file"))}, "x");`, { directory }).find((e) => e.kind === "fs")?.label);
    assert.deepEqual(labels, ["fs.writeFile /file", "fs.writeFile /file"]);
  });

  it("keeps literals out of labels", () => {
    const events = record(`db.exec("CREATE TABLE a (x); INSERT INTO a VALUES ('secret');"); db.prepare("INSERT INTO a VALUES ('also secret')").run();`);
    assert.ok(!JSON.stringify(events).includes("secret"), JSON.stringify(events));
  });
});
