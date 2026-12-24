import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureFixtures, check, type CheckReport } from "../../src/index.ts";

/**
 * Two-release apps written inline, for bugs that need code of their own.
 * `body` runs after the database opens, with `db`, the path `p` and the
 * release's version `v` in scope, and these helpers:
 *
 *   ver(db)       the schema version
 *   good(db, v)   migrates in one transaction
 *   bad(db, v)    migrates statement by statement, so a crash after the ALTER
 *                 leaves a column the next start tries to add again
 */
export const HEAD = `
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
const ver = (db) => Number(db.prepare("PRAGMA user_version").get().user_version);
const guard = (db, v) => { if (ver(db) > v) { db.close(); throw new Error("newer"); } };
const wrap = (db) => ({ db, close: () => db.close(), seed: () => db.exec("INSERT INTO notes (id, body) VALUES (1, 'a'), (2, 'b'), (3, 'c')") });
const m1 = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);";
const m2 = "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;";
const good = (db, v) => { const c = ver(db); if (c >= v) return; db.exec("BEGIN"); if (c < 1) db.exec(m1); if (c < 2 && v >= 2) db.exec(m2); db.exec("PRAGMA user_version = " + v); db.exec("COMMIT"); };
const bad = (db, v) => { const c = ver(db); if (c < 1) { db.exec(m1); db.exec("PRAGMA user_version = 1"); } if (c < 2 && v >= 2) { db.exec(m2); db.exec("PRAGMA user_version = 2"); } };
`;

export const app = (body: string) => `${HEAD}
export async function open(p, v) { const db = new DatabaseSync(p); guard(db, v); ${body} return wrap(db); }`;

const scratch: string[] = [];
export const cleanUp = () => { for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true }); };

/** Writes the app and a config (`extra` overrides its fields, with `base` in scope). */
export function write(module: string, extra = ""): string {
  const directory = mkdtempSync(join(tmpdir(), "vanwinkle-tiny-"));
  scratch.push(directory);
  writeFileSync(join(directory, "app.mjs"), module);
  const configPath = join(directory, "tiny.config.mjs");
  writeFileSync(configPath, `const base = {
  subject: "tiny", database: "tiny.sqlite", refusal: /newer/, fixtures: { dir: "./fixtures" },
  releases: [1, 2].map((v) => ({ id: "r" + v, schemaVersion: v, module: "./app.mjs" })),
  runtime: { open: (app, path, release) => app.open(path, release.schemaVersion), close: (handle) => handle.close(), seed: (handle) => handle.seed() },
};
export default { ...base, ${extra} };
`);
  return configPath;
}

export async function run(module: string, options: { extra?: string } & Omit<Parameters<typeof check>[0], "configPath"> = {}): Promise<CheckReport> {
  const { extra, ...checkOptions } = options;
  const configPath = write(module, extra);
  await captureFixtures({ configPath });
  return check({ configPath, ...checkOptions });
}

export const show = (report: CheckReport) => report.findings.map((f) => `${f.severity} ${f.id}: ${f.message}`).join("\n");
export const messages = (report: CheckReport, severity: "fail" | "warn" = "fail") => report.findings.filter((f) => f.severity === severity).map((f) => f.message);
