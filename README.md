# vanwinkle

Upgrade-path testing for apps that ship a database to their users.

Like Rip Van Winkle, your users fall asleep on an old version and wake up years
later. vanwinkle checks that their data survives: every old release upgrading
straight to the current one, migrations interrupted partway, and older apps
opening databases a newer version already touched.

Status: early. SQLite only, apps whose database code runs on Node (`node:sqlite`).

## What it checks

| Check | Question |
|---|---|
| `upgrade` | Does every old release's database open with the target release, at the right schema version, healthy, with invariants holding? |
| `fresh-equivalence` | Is an upgraded database's schema the same as a fresh install's? |
| `preservation` | Did user data survive, both in the tables and through the app's own reads? |
| `reopen` | Does opening an upgraded database again change nothing? |
| `path-independence` | Does skipping releases give the same result as installing every one? |
| `retreat` | Does every older release refuse a newer database without touching it? |
| `crash` | If the upgrade is killed at any point, can the target finish it, and can the old release still open the file safely? |

Crash points are every SQL action outside a transaction, every write the app
makes to files next to the database, every close, and a sample of points
inside each transaction. vanwinkle records one upgrade run, then reruns it
once per point in a fresh process that kills itself (SIGKILL) at that point.
This tests process crashes, not power loss.

## Usage

```ts
// vanwinkle.config.ts
import { defineConfig } from "vanwinkle";

export default defineConfig({
  subject: "notes",
  database: "notes.sqlite",
  releases: [
    { id: "1.0", schemaVersion: 1, module: "./releases/1.0/db.js" },
    { id: "1.1", schemaVersion: 2, module: "./releases/1.1/db.js" },
  ],
  refusal: /newer than this build/,
  runtime: {
    open: (db, path) => db.open(path),
    close: (handle) => handle.close(),
    seed: (handle) => handle.addNote("hello"),
    probe: (handle) => handle.listNotes(),
  },
  fixtures: { dir: "./fixtures" },
});
```

```sh
vanwinkle fixtures capture   # one frozen fixture per schema version, written by that release
vanwinkle fixtures verify    # hashes intact, no schema version missing a fixture
vanwinkle check              # every check; --checks crash,retreat for a subset
```

## Development

```sh
npm install
npm run check    # typecheck + tests
```

The tests drive a small synthetic notes app (`test/subject/app.mjs`) with one
switchable bug per check.

Licensed under Apache-2.0.
