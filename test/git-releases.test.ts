import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { resolveCommit } from "../src/git.ts";
import { captureFixtures, check, discoverReleases, schemaVersionIn, type DiscoverConfig } from "../src/index.ts";

// A TypeScript workspace version of the notes app, committed to two
// repositories the way a project might move to a fresh public repo: `a` holds
// schemas 1 and 2, and `b` starts again at 2 and adds 3. The release code uses
// extensionless imports and a workspace package, so it only runs once bundled.

const MIGRATIONS = [
  `  { version: 1, sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);" },`,
  `  { version: 2, sql: "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0; CREATE INDEX notes_pinned ON notes(pinned);" },`,
  `  { version: 3, sql: "CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE); ALTER TABLE notes ADD COLUMN tag_id INTEGER REFERENCES tags(id);" },`,
];

const migrationsFile = (count: number, comment = "", edit?: (lines: string[]) => string[]) =>
  `${comment}export const migrations: { version: number; sql: string }[] = [\n${(edit ?? ((l) => l))(MIGRATIONS.slice(0, count)).join("\n")}\n];\n`;

// Migration 2 edited after it was introduced: an extra index.
const editMigration2 = (lines: string[]) => lines.map((line, i) => (i === 1 ? line.replace(`pinned);" }`, `pinned); CREATE INDEX notes_body ON notes(body);" }`) : line));

const SHARED = `export const newerMessage = (found: number, supported: number): string =>
  \`Database schema \${found} is newer than this build supports (\${supported})\`;
`;

// A pre-upgrade backup through VACUUM INTO and a rename, both through named
// imports, so the test also proves crash instrumentation reaches bundled code.
const DB = `import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { newerMessage } from "@notes/shared";
import { migrations } from "./migrations";

export const latestSchemaVersion = migrations[migrations.length - 1]!.version;

export function openNotes(path: string) {
  const db = new DatabaseSync(path);
  try {
    const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (current > latestSchemaVersion) throw new Error(newerMessage(current, latestSchemaVersion));
    if (current > 0 && current < latestSchemaVersion) {
      const temporary = \`\${path}.\${randomUUID()}.tmp\`;
      db.prepare("VACUUM INTO ?").run(temporary);
      renameSync(temporary, \`\${path}.before-\${current}\`);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const migration of migrations.filter((m) => m.version > current)) {
        db.exec(migration.sql);
        db.exec(\`PRAGMA user_version = \${migration.version}\`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    // A device identity that lives in a file next to the database.
    // Without it the app thinks it is on a new device and rewrites the row.
    const identity = \`\${path}.device-id\`;
    if (!existsSync(identity)) writeFileSync(identity, randomUUID());
    db.exec("CREATE TABLE IF NOT EXISTS device (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL)");
    db.prepare("INSERT INTO device (singleton, id) VALUES (1, ?) ON CONFLICT DO UPDATE SET id = excluded.id").run(readFileSync(identity, "utf8"));
    db.exec("PRAGMA journal_mode = WAL");
    return { db, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
`;

const CONFIG = (vanwinkle: string) => `import { defineConfig, gitReleases } from ${JSON.stringify(vanwinkle)};

export default defineConfig({
  subject: "notes-git",
  database: "notes.sqlite",
  discover: {
    sources: [{ repo: "./a", ref: "main" }, { repo: "./b", ref: "main" }],
    file: "packages/db/src/migrations.ts",
  },
  releases: gitReleases(new URL("./releases.json", import.meta.url), {
    entry: "packages/db/src/index.ts",
    alias: { "@notes/shared": "packages/shared/src/index.ts" },
    include: ["packages"],
  }),
  sidecars: ["notes.sqlite.device-id"],
  cacheDir: "./cache",
  fixtures: { dir: "./fixtures" },
  refusal: /newer than this build/,
  runtime: {
    open: (app, path) => app.openNotes(path),
    close: (handle) => handle.close(),
    seed(handle, release) {
      handle.db.exec("INSERT INTO notes (id, body) VALUES (1, 'alpha'), (2, 'beta')");
      if (release.schemaVersion >= 2) handle.db.exec("UPDATE notes SET pinned = 1 WHERE id = 2");
      if (release.schemaVersion >= 3) handle.db.exec("INSERT INTO tags (id, name) VALUES (1, 'work'); UPDATE notes SET tag_id = 1 WHERE id = 1");
    },
    probe: (handle) => handle.db.prepare("SELECT id, body FROM notes ORDER BY id").all(),
  },
});
`;

let root: string;
let configPath: string;
let discover: DiscoverConfig;

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), contents);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const workspace = (count: number, comment?: string, edit?: (lines: string[]) => string[]) => ({
  "packages/shared/src/index.ts": SHARED,
  "packages/db/src/index.ts": DB,
  "packages/db/src/migrations.ts": migrationsFile(count, comment, edit),
});

const commits: Record<string, string> = {};

before(() => {
  root = mkdtempSync(join(tmpdir(), "vanwinkle-git-"));
  for (const name of ["a", "b"]) {
    mkdirSync(join(root, name));
    git(join(root, name), "init", "-q", "-b", "main");
  }
  const a = join(root, "a");
  const b = join(root, "b");
  commits.a1 = commit(a, workspace(1), "schema 1");
  commit(a, { "README.md": "notes" }, "docs");
  commits.a2 = commit(a, workspace(2), "schema 2");
  commits.a2edit = commit(a, workspace(2, "", editMigration2), "edit migration 2 in place");
  commits.b2 = commit(b, workspace(2), "initial public source");
  commits.b3 = commit(b, workspace(3), "schema 3");
  commits.bHead = commit(b, workspace(3, "// Tidied, same schema.\n"), "tidy migrations");
  configPath = join(root, "vanwinkle.config.ts");
  writeFileSync(configPath, CONFIG(join(import.meta.dirname, "../src/index.ts")));
  discover = { sources: [{ repo: "./a", ref: "main" }, { repo: "./b", ref: "main" }], file: "packages/db/src/migrations.ts" };
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("releases from git history", () => {
  it("reads the schema version as the largest match", () => {
    assert.equal(schemaVersionIn(migrationsFile(3)), 3);
    assert.equal(schemaVersionIn("nothing here"), undefined);
  });

  it("discovers the first commit for each schema version across histories, plus the head", () => {
    const result = discoverReleases(discover, root);
    assert.deepEqual(result.releases.map((r) => [r.schemaVersion, r.commit, r.role, r.repo]), [
      [1, commits.a1, "introduces", "a"],
      [2, commits.a2, "introduces", "a"],
      [2, commits.a2edit, "last", "a"],
      [3, commits.b3, "introduces", "b"],
      [3, commits.bHead, "head", "b"],
    ]);
    assert.deepEqual(result.changes, []);
    // Discovering again is stable.
    const again = discoverReleases(discover, root);
    assert.deepEqual(again.changes, []);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "releases.json"), "utf8")).releases, result.releases);
  });

  it("builds each release from its commit and runs every check against it", async () => {
    discoverReleases(discover, root);
    const manifest = await captureFixtures({ configPath });
    assert.deepEqual(manifest.fixtures.map((f) => [f.id, f.release]), [
      ["schema-1", `v1@${commits.a1!.slice(0, 7)}`],
      ["schema-2", `v2@${commits.a2!.slice(0, 7)}`],
      ["schema-3", `v3@${commits.b3!.slice(0, 7)}`],
    ]);
    assert.ok(manifest.fixtures.every((f) => f.sidecars?.[0]?.name === "notes.sqlite.device-id"));
    const report = await check({ configPath });
    assert.equal(report.target, `head@${commits.bHead!.slice(0, 7)}`);
    const failures = report.findings.filter((f) => f.severity === "fail");
    const describe = failures.map((f) => `${f.check} ${f.fixture}: ${f.message}`).join("\n");
    // The planted problem: migration 2 was edited after v2 shipped.
    const others = failures.filter((f) => f.check !== "crash");
    assert.equal(others.length, 1, describe);
    assert.equal(others[0]!.check, "same-version", describe);
    assert.match(others[0]!.message, new RegExp(`v2@${commits.a2!.slice(0, 7)} and v2-last@${commits.a2edit!.slice(0, 7)}.*notes_body`, "s"));
    // The backup's uuid-named temp file piles up across interrupted upgrades. Seeing it
    // also shows fs calls in the bundle were instrumented.
    const crashes = failures.filter((f) => f.check === "crash");
    assert.ok(crashes.length > 0 && crashes.every((f) => /files pile up: .*\.tmp/.test(f.message)), describe);
    assert.ok(report.stats.crashPoints > 0);
  });

  it("says how to fix a shallow clone when a release's commit is missing", () => {
    const shallow = join(root, "shallow");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${join(root, "b")}`, shallow]);
    assert.equal(resolveCommit(shallow, "HEAD"), commits.bHead);
    assert.throws(() => resolveCommit(shallow, commits.b2!), /shallow clone.*fetch-depth: 0/s);
    assert.throws(() => resolveCommit(join(root, "b"), "0".repeat(40)), (error: Error) => !error.message.includes("shallow"));
  });

  it("applies patches before building, so a broken migration can be tested without committing it", async () => {
    discoverReleases(discover, root);
    // Make the patch from a working-tree edit in b, then undo the edit.
    const b = join(root, "b");
    const file = join(b, "packages/db/src/migrations.ts");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace(`REFERENCES tags(id);" }`, `REFERENCES tags(id); UPDATE notes SET pinned = 0;" }`));
    writeFileSync(join(root, "break.patch"), `${git(b, "diff")}\n`);
    git(b, "checkout", "--", ".");
    const broken = join(root, "broken.config.ts");
    writeFileSync(broken, readFileSync(configPath, "utf8")
      .replace(`include: ["packages"],\n  }),`, `include: ["packages"],\n  }).map((r) => r.id.startsWith("head@") ? { ...r, source: { ...r.source, patches: ["./break.patch"] } } : r),`)
      .replace(`dir: "./fixtures"`, `dir: "./fixtures-broken"`));
    await captureFixtures({ configPath: broken });
    const report = await check({ configPath: broken, checks: ["preservation"] });
    assert.ok(report.findings.some((f) => f.check === "preservation" && f.fixture === "schema-2" && /notes\.pinned/.test(f.message)), JSON.stringify(report.findings));
  });

  it("keeps an edited migration that was restored later, whatever repository the environment names", () => {
    const repo = join(root, "restored");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "Test");
    for (const [edit, message] of [[undefined, "schema 2"], [editMigration2, "edit"], [undefined, "restore"]] as const) commit(repo, workspace(2, "", edit), message);
    const script = `import { discoverReleases } from ${JSON.stringify(join(import.meta.dirname, "../src/releases.ts"))};
      console.log(JSON.stringify(discoverReleases({ sources: [{ repo: "./restored", ref: "main" }], file: ${JSON.stringify(discover.file)}, out: "restored.json" }, ${JSON.stringify(root)}).releases.map((r) => [r.role, r.subject])));`;
    const out = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, GIT_DIR: join(root, "a", ".git") } });
    assert.deepEqual(JSON.parse(out), [["introduces", "schema 2"], ["last", "edit"], ["head", "restore"]]);
  });

  describe("with tags", () => {
    let repo: string;
    let config: string;
    const made: Record<string, string> = {};
    const found = () => discoverReleases({ sources: [{ repo: "./tagged", ref: "HEAD" }], tags: "v*", file: discover.file!, out: "tagged.json" }, root);
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/cli.ts"), ...args, "--config", config], { encoding: "utf8" });

    before(() => {
      repo = join(root, "tagged");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      made.one = commit(repo, workspace(1), "schema 1");
      git(repo, "tag", "v1.0");
      git(repo, "tag", "-a", "v1.1", "-m", "the same commit");
      commit(repo, workspace(2), "schema 2, edited before it shipped");
      made.two = commit(repo, workspace(2, "", editMigration2), "schema 2");
      git(repo, "tag", "nightly-1");
      git(repo, "tag", "-a", "v2.0", "-m", "annotated");
      config = join(root, "tagged.config.ts");
      writeFileSync(config, readFileSync(configPath, "utf8")
        .replace(`sources: [{ repo: "./a", ref: "main" }, { repo: "./b", ref: "main" }],`, `sources: [{ repo: "./tagged", ref: "HEAD" }], tags: "v*", out: "tagged.json",`)
        .replace("./releases.json", "./tagged.json").replace(`dir: "./fixtures"`, `dir: "./fixtures-tagged"`));
    });

    it("takes the first tag of each schema version, and a target that follows its ref", () => {
      assert.deepEqual(found().releases.map((r) => [r.id, r.schemaVersion, r.commit, r.role]), [
        ["v1.0", 1, made.one, "introduces"],
        ["v2.0", 2, made.two, "introduces"],
        ["head", 2, "HEAD", "head"],
      ]);
      assert.throws(() => discoverReleases({ sources: [{ repo: "./tagged", ref: "HEAD" }], tags: "x*", file: discover.file!, out: "none.json" }, root), /No tag matches x\*.*fetch-depth: 0/s);
    });

    it("tests the checked-out commit, without a fixture for a schema nobody has yet", () => {
      found();
      assert.equal(cli("releases", "discover", "--check").status, 0);
      // In its own process each time, since a config is only imported once.
      const checked = (...checks: string[]) => JSON.parse(cli("check", "--checks", checks.join(), "--format", "json").stdout) as Awaited<ReturnType<typeof check>>;
      assert.equal(cli("fixtures", "capture").status, 0);

      // The next commit adds schema 3. Nothing has to be captured, but the file has to say so.
      commit(repo, workspace(3), "schema 3");
      const before = readFileSync(join(root, "tagged.json"), "utf8");
      const stale = cli("releases", "discover", "--check");
      assert.equal(stale.status, 1, stale.stderr);
      assert.match(stale.stdout, /the release being tested has schema 3, not 2/);
      assert.equal(readFileSync(join(root, "tagged.json"), "utf8"), before);
      found();
      assert.equal(cli("releases", "discover", "--check").status, 0);
      const report = checked("upgrade", "preservation", "retreat");
      assert.deepEqual([report.target, report.fixtures, report.findings], ["head", ["schema-1", "schema-2"], []]);

      // Once it ships, it needs a fixture like the others.
      git(repo, "tag", "v3.0");
      const shipped = cli("releases", "discover", "--check");
      assert.equal(shipped.status, 1);
      assert.match(shipped.stdout, /schema 3 is missing \(v3\.0\)/);
      found();
      assert.match(checked("upgrade").findings.map((f) => f.message).join(), /schema version 3 \(v3\.0\) has no fixture/);
    });
  });

  it("flags a schema version whose introducing commit changed", () => {
    discoverReleases(discover, root);
    const a = join(root, "a");
    git(a, "reset", "-q", "--hard", commits.a1!);
    const rewritten = commit(a, workspace(2, "// rewritten\n"), "schema 2, rewritten");
    const result = discoverReleases(discover, root);
    assert.ok(result.changes.some((line) => line.includes("schema 2") && line.includes(rewritten.slice(0, 12)) && line.includes("history changed")), result.changes.join("\n"));
  });
});
