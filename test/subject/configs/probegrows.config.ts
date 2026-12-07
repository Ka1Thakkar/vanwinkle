import { variant } from "../variant.ts";

// The probe shows more as releases gain features: tags arrive in schema 3.
const base = variant();
export const growingProbe = {
  ...base.runtime,
  probe: (handle: { db: import("node:sqlite").DatabaseSync }, release: { schemaVersion: number }) =>
    handle.db.prepare(`SELECT id, body${release.schemaVersion >= 3 ? ", tag_id" : ""} FROM notes ORDER BY id`).all(),
};
export default { ...base, runtime: growingProbe };
