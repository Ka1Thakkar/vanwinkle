// A tiny notes app that ships a SQLite database, used as vanwinkle's own test
// subject. Each option switches on one realistic bug so every check has
// something to catch:
//
//   transactional: false  migrations run statement by statement (autocommit),
//                         so a crash mid-migration leaves a half-applied schema
//   refuseNewer: false    an old release happily opens a newer database
//   backup: true          a pre-upgrade backup via VACUUM INTO + rename, which
//                         leaves a temp file behind if killed in between
//   backupOnce: true      like backup, but skips it when one for this version
//                         seems to exist already, counting a leftover temp
//                         file as one, so leftovers never multiply
//   sweepAfter: 60        removes leftover temp files of the backup when opening,
//                         once they are that many minutes old (not a bug)
//   dropPinned: true      migration 3 forgets to copy one column
//   doubleIds: true       migration 3 copies ids through a double, as code
//                         that moves rows through JavaScript numbers does, so
//                         ids above 2^53 change
//   freshSchema: true     new installs use a hand-written schema that is
//                         missing an index the migrations create
//   stamp: true           records each schema version it reaches with a random
//                         id and a timestamp, in its own write after the
//                         migrations (not a bug: values differ on every run)
//   clearStaleWal: true   deletes a leftover -wal file before opening, as
//                         "stale", which throws away committed data that a
//                         killed app never checkpointed
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const migrations = [
  { version: 1, sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);" },
  {
    version: 2,
    sql: `ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX notes_pinned ON notes(pinned);`,
  },
  {
    version: 3,
    sql: (dropPinned, doubleIds) => `
      CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      ALTER TABLE notes RENAME TO notes_v2;
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY,
        body TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        tag_id INTEGER REFERENCES tags(id)
      );
      ${dropPinned
        ? "INSERT INTO notes (id, body) SELECT id, body FROM notes_v2;"
        : `INSERT INTO notes (id, body, pinned) SELECT ${doubleIds ? "CAST(CAST(id AS REAL) AS INTEGER)" : "id"}, body, pinned FROM notes_v2;`}
      DROP TABLE notes_v2;
      CREATE INDEX notes_pinned ON notes(pinned);`,
  },
];

const freshSchemaV3 = `
  CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
  CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    body TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    tag_id INTEGER REFERENCES tags(id)
  );`;

export function makeApp(options) {
  const {
    version,
    transactional = true,
    refuseNewer = true,
    backup = false,
    backupOnce = false,
    sweepAfter,
    dropPinned = false,
    doubleIds = false,
    freshSchema = false,
    stamp = false,
    clearStaleWal = false,
  } = options;
  const available = migrations.filter((migration) => migration.version <= version);
  const sqlFor = (migration) => (typeof migration.sql === "function" ? migration.sql(dropPinned, doubleIds) : migration.sql);

  function migrate(db, path) {
    const current = Number(db.prepare("PRAGMA user_version").get().user_version);
    if (current > version) {
      if (refuseNewer) throw new Error(`Database schema ${current} is newer than this build supports`);
      return current;
    }
    if (current === version) return current;
    if (current === 0 && freshSchema && version === 3) {
      db.exec(`BEGIN; ${freshSchemaV3} PRAGMA user_version = 3; COMMIT;`);
      return 3;
    }
    const alreadyBackedUp = () => backupOnce
      && readdirSync(dirname(path)).some((name) => name.startsWith(`${basename(path)}.before-${current}`));
    if ((backup || backupOnce) && current > 0 && path !== ":memory:" && !alreadyBackedUp()) {
      const temporary = `${path}.before-${current}.${randomUUID()}.tmp`;
      db.prepare("VACUUM INTO ?").run(temporary);
      renameSync(temporary, `${path}.before-${current}`);
    }
    const pending = available.filter((migration) => migration.version > current);
    if (transactional) db.exec("BEGIN IMMEDIATE");
    try {
      for (const migration of pending) {
        if (transactional) {
          db.exec(sqlFor(migration));
        } else {
          for (const statement of splitStatements(sqlFor(migration))) db.exec(statement);
        }
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
      if (transactional) db.exec("COMMIT");
    } catch (error) {
      if (transactional) db.exec("ROLLBACK");
      throw error;
    }
    return version;
  }

  return {
    open(path) {
      const isNew = path === ":memory:" || !existsSync(path);
      if (clearStaleWal && path !== ":memory:") rmSync(`${path}-wal`, { force: true });
      if (sweepAfter !== undefined && path !== ":memory:") {
        for (const name of readdirSync(dirname(path)).filter((entry) => entry.endsWith(".tmp"))) {
          const file = join(dirname(path), name);
          if (Date.now() - statSync(file).ctimeMs > sweepAfter * 60_000) rmSync(file);
        }
      }
      const db = new DatabaseSync(path);
      try {
        db.exec("PRAGMA foreign_keys = ON");
        const schemaVersion = migrate(db, path);
        if (stamp) {
          db.exec("CREATE TABLE IF NOT EXISTS upgrades (version INTEGER PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL)");
          db.prepare("INSERT OR IGNORE INTO upgrades (version, id, at) VALUES (?, ?, ?)").run(schemaVersion, randomUUID(), Date.now());
        }
        if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
        return { db, schemaVersion, isNew, close: () => db.close() };
      } catch (error) {
        db.close();
        throw error;
      }
    },
  };
}

// Good enough for this subject's migrations: no triggers, no semicolons in strings.
function splitStatements(sql) {
  return sql.split(";").map((statement) => statement.trim()).filter(Boolean).map((statement) => `${statement};`);
}
