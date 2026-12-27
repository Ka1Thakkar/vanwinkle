/**
 * vanwinkle's own modules, for code that starts or loads them by path. They
 * are TypeScript in the repository, which the GitHub Action runs directly, and
 * JavaScript in the npm package, because Node does not run TypeScript from
 * node_modules.
 */
const typescript = import.meta.url.endsWith(".ts");

/** The file name of a module given without its extension. */
export const ownFile = (name: string): string => name + (typescript ? ".ts" : ".js");

/** What a resolve hook says such a module is. */
export const OWN_FORMAT = typescript ? "module-typescript" : "module";
