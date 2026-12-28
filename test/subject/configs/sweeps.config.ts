import { variant } from "../variant.ts";

export default variant({ backup: true, sweepAfter: 60 }, { deterministic: true,
  expect: { leftovers: { "notes.sqlite.before-*.<uuid>.tmp": { reason: "another copy may be writing it", goneAfterMinutes: 61 } } },
});
