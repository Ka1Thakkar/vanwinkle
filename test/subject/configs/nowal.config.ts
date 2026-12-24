import { variant } from "../variant.ts";

// The app switches to WAL on open; this seed switches it back first.
const base = variant({}, { fixtures: { dir: "unused", walPending: 1 } });
export default {
  ...base,
  runtime: {
    ...base.runtime,
    seed(handle: { db: import("node:sqlite").DatabaseSync }, release: Parameters<NonNullable<typeof base.runtime.seed>>[1], module: unknown) {
      handle.db.exec("PRAGMA journal_mode = DELETE");
      return base.runtime.seed!(handle, release, module);
    },
  },
};
