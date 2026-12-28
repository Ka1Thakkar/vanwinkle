import { variant } from "../variant.ts";

export default variant({}, {
  expect: { leftovers: { "notes.sqlite.before-*.<uuid>.tmp": { reason: "another copy may be writing it", goneAfterMinutes: 61 } } },
});
