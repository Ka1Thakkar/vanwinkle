import { variant } from "../variant.ts";

// Subset matching must still catch data the old release showed and the new one lost.
const base = variant({ dropPinned: true });
export default variant({ dropPinned: true }, {
  probeMatch: "subset",
  runtime: { ...base.runtime, probe: (handle: { db: import("node:sqlite").DatabaseSync }) => handle.db.prepare("SELECT id, body, pinned FROM notes ORDER BY id").all() },
});
