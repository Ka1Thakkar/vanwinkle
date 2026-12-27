/**
 * Lets a config `import { defineConfig } from "vanwinkle"` without vanwinkle
 * being installed in the app's repo, as when the GitHub Action runs it from
 * its own checkout. The specifier always resolves to this copy of vanwinkle,
 * so the config and the CLI share one module instance. Imported first by the
 * CLI and by each child process, before any config is loaded.
 */
import { registerHooks } from "node:module";
import { OWN_FORMAT, ownFile } from "./own.ts";

const self = new URL(ownFile("./index"), import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "vanwinkle") return { url: self, format: OWN_FORMAT, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
