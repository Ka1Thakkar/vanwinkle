import { variant } from "../variant.ts";

export default variant({ backup: true }, {
  expect: { leftovers: { "notes.sqlite.before-*.<uuid>.tmp": "removed by hand" } },
});
