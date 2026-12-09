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
| `same-version` | Do releases that declare the same schema version create the same schema? (Catches migrations edited after they shipped.) |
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

### Releases from git history

Without release builds or tags, vanwinkle can find releases in git: for each
schema version, the first commit whose migrations file declares it. It builds
each one from that commit with esbuild (TypeScript and workspace packages are
fine) without touching your checkout.

```ts
import { defineConfig, gitReleases } from "vanwinkle";

export default defineConfig({
  // ...
  discover: {
    sources: [{ repo: "../app", ref: "main" }],
    file: "packages/db/src/migrations.ts",   // the largest `version: N` is the schema version
  },
  releases: gitReleases(new URL("./releases.json", import.meta.url), {
    entry: "packages/db/src/index.ts",
    alias: { "@app/shared": "packages/shared/src/index.ts" },
  }),
  sidecars: ["app.sqlite.device-id"],   // files next to the database that belong to it
  deterministic: true,                  // tag generated ids, freeze the clock
});
```

### Real databases

`captured` adds databases from real installs, such as a copy of your own
library, without copying them anywhere. vanwinkle opens each one read-only
(as immutable when it has no WAL content, so nothing is written next to it),
copies it with SQLite's backup API, runs every check on the copy, and fails
if the source changed. They are private by default: findings show counts,
table and column names, and where a probe differs, never the values.

```ts
captured: [{
  id: "my-library",
  path: "../snapshots/library.sqlite",
  release: "v20@99d3dbb",               // its user_version must match this release
  sha256: "d976…",                      // optional pin
}],
```

`vanwinkle releases discover` writes `releases.json` for review. If a migration
was edited after it was introduced, the last commit at that version becomes a
release too, and `same-version` compares the two. Discovering again reports any
change, and fails if history was rewritten under an existing fixture.

```sh
vanwinkle releases discover  # find releases in git history (config.discover)
vanwinkle releases build     # build them all, to check they bundle
vanwinkle fixtures capture   # one frozen fixture per schema version, written by that release
vanwinkle fixtures verify    # hashes intact, no schema version missing a fixture
vanwinkle check              # every check; --checks crash,retreat for a subset
```

## Research basis

Pillai et al., [*All File Systems Are Not Created Equal: On the Complexity of
Crafting Crash-Consistent Applications* (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/pillai)
introduces ALICE, a framework for finding application crash-consistency bugs.
Its trace-and-replay approach informs vanwinkle's planned later stages:
syscall trace replay to construct migration crash states, followed by opt-in
power-loss testing that explores dropped or reordered unsynced writes.
Neither is implemented yet. Today's logical-event instrumentation reruns
migrations with SIGKILL at selected points; it tests process crashes, not
power loss or filesystem persistence guarantees.

## Development

```sh
npm install
npm run check    # typecheck + tests
```

The tests drive a small synthetic notes app (`test/subject/app.mjs`) with one
switchable bug per check, and a TypeScript workspace version of it committed
to throwaway git repositories (`test/git-releases.test.ts`).

Licensed under Apache-2.0.
