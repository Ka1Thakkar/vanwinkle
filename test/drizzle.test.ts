import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, discoverReleases, drizzle } from "../src/index.ts";
import { messages, show } from "./subject/tiny.ts";

// Follows what Drizzle's own migrators do on SQLite: `journal` as in 0.45
// (runs migrations newer than the last applied one, in one transaction) and
// `folders` as in the 1.0 betas (runs migrations whose name is not recorded).
const APP = `
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function read(folder) {
  const journal = join(folder, "meta/_journal.json");
  const list = existsSync(journal)
    ? JSON.parse(readFileSync(journal, "utf8")).entries.map((entry) => ({ when: entry.when, file: entry.tag + ".sql" }))
    : readdirSync(folder).sort().map((name) => ({ name, when: Date.UTC(+name.slice(0, 4), +name.slice(4, 6) - 1, +name.slice(6, 8)), file: name + "/migration.sql" }));
  return list.map((item) => ({ ...item, sql: readFileSync(join(folder, item.file), "utf8") }));
}

export function open(path, folder) {
  const migrations = read(folder);
  const db = new DatabaseSync(path);
  const v1 = migrations.every((migration) => migration.name);
  if (!v1) db.exec('CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
  else if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = '__drizzle_migrations'").get()) db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)');
  else if (!db.prepare("SELECT 1 FROM pragma_table_info('__drizzle_migrations') WHERE name = 'name'").get()) {
    db.exec("BEGIN; ALTER TABLE __drizzle_migrations ADD COLUMN name text; ALTER TABLE __drizzle_migrations ADD COLUMN applied_at TEXT");
    for (const migration of migrations) db.prepare("UPDATE __drizzle_migrations SET name = ? WHERE created_at = ?").run(migration.name, migration.when);
    db.exec("COMMIT");
  }
  const rows = db.prepare("SELECT * FROM __drizzle_migrations ORDER BY created_at DESC").all();
  const names = new Set(rows.map((row) => row.name));
  const pending = migrations.filter((migration) => v1 ? !names.has(migration.name) : !rows.length || Number(rows[0].created_at) < migration.when);
  db.exec("BEGIN");
  for (const migration of pending) {
    for (const statement of migration.sql.split("--> statement-breakpoint")) db.exec(statement);
    const hash = createHash("sha256").update(migration.sql).digest("hex");
    if (v1) db.prepare("INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES (?, ?, ?, ?)").run(hash, migration.when, migration.name, new Date().toISOString() + Math.random());
    else db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)").run(hash, migration.when);
  }
  db.exec("COMMIT");
  return db;
}
`;

const SQL = [
  "CREATE TABLE `notes` (`id` integer PRIMARY KEY NOT NULL, `body` text NOT NULL);",
  "ALTER TABLE `notes` ADD `pinned` integer DEFAULT 0 NOT NULL;--> statement-breakpoint\nCREATE INDEX `notes_pinned` ON `notes` (`pinned`);",
  "CREATE TABLE `tags` (`id` integer PRIMARY KEY NOT NULL, `name` text NOT NULL);",
];
const DAYS = ["20260101", "20260201", "20260301"];
const when = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8));

const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

function project(extra = "") {
  const directory = mkdtempSync(join(tmpdir(), "vanwinkle-drizzle-"));
  scratch.push(directory);
  const repo = join(directory, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const put = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  put("src/db.mjs", APP);
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(configPath, `import { drizzle, gitReleases } from ${JSON.stringify(join(import.meta.dirname, "../src/index.ts"))};
export default {
  subject: "drizzle", migrations: drizzle({ folder: "./db/drizzle/" }), fixtures: { dir: "./fixtures" }, cacheDir: "./cache",
  discover: { sources: [{ repo: "./repo", ref: "main" }] },
  releases: gitReleases(new URL("./releases.json", import.meta.url), { entry: "src/db.mjs", assets: ["db/drizzle"] }).map((release) => ({ ...release, opensNewer: true })),
  runtime: {
    open: (app, path, release) => app.open(path, release.directory + "/db/drizzle"), close: (db) => db.close(),
    seed: (db) => db.exec("INSERT INTO notes (id, body) VALUES (1, 'a'), (2, 'b')"),
    probe: (db) => db.prepare("SELECT id, body FROM notes ORDER BY id").all(),
  },
  ${extra}
};
`);
  return {
    directory, repo, configPath, put,
    commit(message: string) { git("add", "-A"); git("commit", "-q", "--no-verify", "-m", message); },
    journal(count: number, days = DAYS, sql = SQL) {
      const entries = sql.slice(0, count).map((text, idx) => { put(`db/drizzle/000${idx}_m.sql`, text); return { idx, version: "6", when: when(days[idx]!), tag: `000${idx}_m`, breakpoints: true }; });
      put("db/drizzle/meta/_journal.json", JSON.stringify({ version: "7", dialect: "sqlite", entries }));
    },
    discover: () => discoverReleases({ sources: [{ repo: "./repo", ref: "main" }] }, directory, drizzle({ folder: "db/drizzle" })),
  };
}

describe("Drizzle", () => {
  it("finds releases in the folder's history, tests them, and allows for its bookkeeping table", async () => {
    const app = project("fixtures: { dir: './fixtures', synthesize: true },");
    for (const count of [1, 2, 3]) { app.journal(count); app.commit(`migration ${count}`); }
    app.put("db/drizzle/meta/0002_snapshot.json", "{}");
    app.commit("only a snapshot");
    const { releases } = app.discover();
    assert.deepEqual(releases.map((r) => [r.schemaVersion, r.role]), [[1, "introduces"], [2, "introduces"], [3, "introduces"], [3, "head"]]);
    const manifest = await captureFixtures({ configPath: app.configPath });
    const report = await check({ configPath: app.configPath });
    assert.deepEqual(report.findings, [], show(report));
    assert.ok(report.stats.crashPoints > 0);
    const synthesized = manifest.fixtures.filter((fixture) => fixture.synthesized);
    assert.equal(synthesized.length, 3);
    for (const fixture of synthesized) assert.ok(!("__drizzle_migrations" in fixture.synthesized!.rows));
  });

  it("catches a migration that Drizzle skips because it is dated before the last applied one", async () => {
    const app = project();
    app.journal(2);
    app.commit("two");
    // Generated earlier on another branch, merged later.
    app.journal(3, ["20260101", "20260201", "20260115"]);
    app.commit("merged late");
    app.discover();
    await captureFixtures({ configPath: app.configPath });
    const report = await check({ configPath: app.configPath, checks: ["upgrade", "fresh-equivalence"] });
    assert.ok(messages(report).some((m) => /__drizzle_migrations records schema version 2 after upgrading, expected 3; did Drizzle skip a migration\?/.test(m)), show(report));
    assert.ok(messages(report).some((m) => /missing table tags/.test(m)), show(report));
  });

  it("notices a migration edited after it shipped", async () => {
    const app = project();
    app.journal(2);
    app.commit("two");
    app.put("db/drizzle/0001_m.sql", `${SQL[1]}--> statement-breakpoint\nCREATE INDEX \`notes_body\` ON \`notes\` (\`body\`);`);
    app.commit("edit it");
    app.journal(3, DAYS, [SQL[0]!, `${SQL[1]}--> statement-breakpoint\nCREATE INDEX \`notes_body\` ON \`notes\` (\`body\`);`, SQL[2]!]);
    app.commit("three");
    assert.deepEqual(app.discover().releases.map((r) => [r.schemaVersion, r.role]), [[2, "introduces"], [2, "last"], [3, "introduces"]]);
    await captureFixtures({ configPath: app.configPath });
    const report = await check({ configPath: app.configPath, checks: ["same-version", "fresh-equivalence"] });
    assert.ok(messages(report).some((m) => /both create schema 2, but differently/.test(m)), show(report));
    assert.ok(messages(report).some((m) => /missing index notes_body/.test(m)), show(report));
  });

  it("follows the move to v1's folders without calling it an edit, and accepts its new table", async () => {
    const app = project();
    app.journal(2);
    app.commit("two");
    for (const index of [0, 1]) {
      mkdirSync(join(app.repo, `db/drizzle/${DAYS[index]}000000_m`));
      renameSync(join(app.repo, `db/drizzle/000${index}_m.sql`), join(app.repo, `db/drizzle/${DAYS[index]}000000_m/migration.sql`));
    }
    rmSync(join(app.repo, "db/drizzle/meta"), { recursive: true });
    app.commit("drizzle-kit up");
    app.put(`db/drizzle/${DAYS[2]}000000_m/migration.sql`, SQL[2]!);
    app.commit("three");
    assert.deepEqual(app.discover().releases.map((r) => [r.schemaVersion, r.role]), [[2, "introduces"], [3, "introduces"]]);
    await captureFixtures({ configPath: app.configPath });
    const report = await check({ configPath: app.configPath });
    assert.deepEqual(report.findings.filter((f) => f.severity === "fail"), [], show(report));
  });
});

describe("build assets", () => {
  it("must exist in the release", async () => {
    const app = project(`releases: [{ id: "x", schemaVersion: 1, source: { repo: "./repo", commit: "main", entry: "src/db.mjs", assets: ["nope"] } }],`);
    app.journal(1);
    app.commit("one");
    await assert.rejects(captureFixtures({ configPath: app.configPath }), /The asset nope does not exist at/);
  });
});
