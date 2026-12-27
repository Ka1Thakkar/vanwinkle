import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { makeReadOnly } from "../src/files.ts";
import { captureFixtures, check } from "../src/index.ts";
import { app, cleanUp, HEAD, messages, run, show, write } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-read-only-"));
after(() => { cleanUp(); rmSync(root, { recursive: true, force: true }); });

it("takes write permission away and gives back what was there", () => {
  mkdirSync(join(root, "d"));
  for (const name of ["db", "db-wal", "other", "d/in"]) writeFileSync(join(root, name), "");
  chmodSync(join(root, "other"), 0o640);
  const modes = () => ["", "db", "db-wal", "other", "d", "d/in"].map((name) => (statSync(join(root, name)).mode & 0o777).toString(8)).join(" ");
  const before = modes();
  for (const [what, during] of [["database", "700 444 444 640 755 644"], ["directories", "500 644 644 640 555 644"], ["everything", "500 444 444 440 555 444"]] as const) {
    const restore = makeReadOnly(root, "db", what);
    try { assert.equal(modes(), during); } finally { restore(); }
    assert.equal(modes(), before);
  }
});

const upgrade = (body: string, options: { extra?: string } = {}) => run(app(body), { checks: ["read-only"], ...options });
/** An app whose release 2 opens the database through `body`, which sets `db`. */
const opening = (body: string) => `${HEAD}
export async function open(p, v) { let db = new DatabaseSync(p); guard(db, v); if (v === 1) good(db, v); else { ${body} } return wrap(db); }`;

describe("the read-only check", { skip: process.getuid?.() === 0 && "root may write anyway" }, () => {
  it("passes an upgrade that fails, whatever the journal mode", async () => {
    for (const mode of ["delete", "wal"]) {
      const report = await upgrade(`db.exec("PRAGMA journal_mode = ${mode}"); good(db, v);`);
      assert.deepEqual(report.findings, [], show(report));
      // Two fixtures, three ways each.
      assert.equal(report.stats.crashPoints, 6);
    }
  });

  it("passes with data still in the WAL", async () => {
    const report = await upgrade(`db.exec("PRAGMA journal_mode = wal"); good(db, v);`, { extra: `fixtures: { dir: "./fixtures", walPending: 1 }` });
    assert.ok(report.fixtures.some((fixture) => fixture.includes("wal-pending")));
    assert.deepEqual(report.findings, [], show(report));
  });

  it("catches an app that starts over when it cannot write, and explain finds it again", async () => {
    const configPath = write(opening(`try { good(db, v); } catch { db.close(); fs.rmSync(p); db = new DatabaseSync(p); good(db, v); }`));
    await captureFixtures({ configPath });
    const report = await check({ configPath, checks: ["read-only"] });
    const finding = report.findings.find(({ message }) => /^the database was read-only, but r2 reported no error, and the upgrade is not complete: .*notes: 3 rows → 0/.test(message));
    assert.ok(finding, show(report));
    assert.equal(finding.id, "read-only/schema-1/0");
    assert.equal(finding.point!.label, "only the database is read-only");
    assert.ok(messages(report).some((message) => /^after it was read-only for a while and reopen, .*notes: 3 rows → 0/.test(message)), show(report));
    const again = await check({ configPath, only: { check: "read-only", fixture: "schema-1", point: 0 } });
    assert.ok(again.findings.some(({ id }) => id === finding.id), show(again));
  });

  it("catches an app that says it worked", async () => {
    const report = await upgrade("try { good(db, v); } catch {}");
    const points = report.findings.filter(({ message }) => /reported no error, and the upgrade is not complete/.test(message)).map(({ point }) => point!.index);
    assert.deepEqual([...new Set(points)].sort(), [0, 1, 2], show(report));
  });

  it("passes an app that makes its files writable again", async () => {
    const report = await run(`${HEAD}
export async function open(p, v) { fs.chmodSync(dirname(p), 0o700); if (fs.existsSync(p)) fs.chmodSync(p, 0o600); const db = new DatabaseSync(p); guard(db, v); good(db, v); return wrap(db); }`, { checks: ["read-only"] });
    assert.deepEqual(report.findings, [], show(report));
  });

  it("runs only when it is asked for", async () => {
    assert.ok(!(await run(app("good(db, v);"))).checks.includes("read-only"));
    assert.ok((await run(app("good(db, v);"), { extra: "crash: { readOnly: true }" })).checks.includes("read-only"));
  });
});
