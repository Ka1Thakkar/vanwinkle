/**
 * What a release gets for `import ... from "node:sqlite"` while it is
 * instrumented (see the resolve hook in `instrument.ts`). Everything is the
 * real module, except that `backup` is looked up on each call: Node copies the
 * exports of node:sqlite once, so replacing `backup` there would not reach
 * code that imports it by name.
 */
import sqlite from "node:sqlite";

export * from "node:sqlite";
export { sqlite as default };
export const backup: typeof sqlite.backup = (...args) => sqlite.backup(...args);
