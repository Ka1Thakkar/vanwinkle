import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { build, version as esbuildVersion } from "esbuild";
import { releasePath, trackPath } from "./cleanup.ts";
import type { CommandRuntime, Release } from "./config.ts";
import { applyPatch, archiveTree, resolveCommit } from "./git.ts";
import { commandEnvironment, execute, resolveCommand } from "./runtime/command.ts";

/** A release taken from a commit of a git repository. */
export interface GitSource {
  /** Path to the repository. Relative paths resolve from the config file's directory. */
  readonly repo: string;
  /** Commit (or any ref; it is resolved to a commit). Prefer full commit hashes. */
  readonly commit: string;
  /** The release's database module, as a path inside the tree. TypeScript is fine. The node runtime needs it. */
  readonly entry?: string;
  /** Bare import specifiers mapped to paths inside the tree, for workspace packages. */
  readonly alias?: Readonly<Record<string, string>>;
  /**
   * Files or folders the module reads while it runs, such as a migrations
   * folder. They are put next to the built module under the same paths, in
   * `release.directory`.
   */
  readonly assets?: readonly string[];
  /** Only extract these paths from the tree (faster for large repositories). Default: everything. */
  readonly include?: readonly string[];
  /** Directories to resolve third-party packages from, relative to the config file. */
  readonly nodePaths?: readonly string[];
  /**
   * Unified diffs (relative to the config file) applied to the tree before
   * building, in order: a candidate migration not committed yet, or a
   * deliberately broken one to see which check catches it.
   */
  readonly patches?: readonly string[];
}

/** Bump when the output of a build changes for the same inputs. */
const BUILD_FORMAT = 1;

export function defaultCacheDirectory(): string {
  if (process.env.VANWINKLE_CACHE_DIR) return process.env.VANWINKLE_CACHE_DIR;
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vanwinkle");
}

/**
 * Bundles a release's entry module from a commit into one ES module, cached by
 * content. Node built-ins (node:sqlite, node:fs) stay external so the crash
 * instrumentation sees every call the release makes.
 */
export async function materialize(source: GitSource, baseDirectory: string, cacheDirectory: string): Promise<string> {
  const { repo, commit, include, patches } = resolveSource(source, baseDirectory);
  const nodePaths = (source.nodePaths ?? []).map((path) => resolve(baseDirectory, path));
  // Undefined without assets, so builds cached before they existed stay valid.
  const assets = source.assets?.length ? [...source.assets].sort() : undefined;
  const key = createHash("sha256")
    .update(JSON.stringify({ BUILD_FORMAT, esbuildVersion, commit, entry: source.entry, alias: sortKeys(source.alias ?? {}), include, nodePaths, patches: patches.map((p) => p.digest), assets }))
    .digest("hex")
    .slice(0, 24);
  const output = join(cacheDirectory, "builds", key, "release.mjs");
  if (existsSync(output)) return output;

  const tree = patches.length
    ? patchedTree(extractTree(repo, commit, include, cacheDirectory), patches, cacheDirectory)
    : extractTree(repo, commit, include, cacheDirectory);
  const inTree = (path: string) => {
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new Error(`${path} must be a relative path inside the repository`);
    return join(tree, path);
  };
  const entry = inTree(source.entry!);
  if (!existsSync(entry)) throw new Error(`${source.entry} does not exist at ${commit.slice(0, 12)} in ${repo}`);

  for (const asset of assets ?? []) {
    if (!existsSync(inTree(asset))) throw new Error(`The asset ${asset} does not exist at ${commit.slice(0, 12)} in ${repo}${include.length ? " (or include leaves it out)" : ""}`);
  }

  mkdirSync(join(cacheDirectory, "builds"), { recursive: true });
  const staging = mkdtempSync(join(cacheDirectory, "builds", `.${key}-`));
  try {
    const result = await build({
      entryPoints: [entry],
      outfile: join(staging, "release.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      alias: Object.fromEntries(Object.entries(source.alias ?? {}).map(([specifier, path]) => [specifier, inTree(path)])),
      nodePaths,
      // Some dependencies are CommonJS and call require() for built-ins.
      banner: { js: "import { createRequire as __vanwinkleRequire } from 'node:module'; const require = __vanwinkleRequire(import.meta.url);" },
      sourcemap: "inline",
      logLevel: "silent",
      absWorkingDir: tree,
    });
    if (result.errors.length) throw new Error(result.errors.map((e) => e.text).join("\n"));
    for (const asset of assets ?? []) cpSync(inTree(asset), join(staging, asset), { recursive: true });
    // Module and assets appear together, or another run got there first.
    try {
      renameSync(staging, dirname(output));
    } catch (error) {
      if (!existsSync(output)) throw error;
    }
  } catch (error) {
    const messages = (error as { errors?: { text: string; location?: { file: string; line: number } }[] }).errors;
    const detail = messages?.length
      ? messages.map((m) => (m.location ? `${m.location.file}:${m.location.line}: ${m.text}` : m.text)).join("\n  ")
      : (error as Error).message;
    throw new Error(`Building ${source.entry} at ${commit.slice(0, 12)} failed:\n  ${detail}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return output;
}

function resolveSource(source: GitSource, baseDirectory: string) {
  const repo = resolve(baseDirectory, source.repo);
  const patches = (source.patches ?? []).map((path) => {
    const absolute = resolve(baseDirectory, path);
    if (!existsSync(absolute)) throw new Error(`Patch ${path} does not exist`);
    return { path: absolute, digest: digestFile(absolute) };
  });
  return { repo, commit: resolveCommit(repo, source.commit), include: [...(source.include ?? [])].sort(), patches };
}

const digestFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** How long a release's `build` command may run: it may install dependencies. */
const BUILD_TIMEOUT_MS = 30 * 60_000;

/**
 * Checks a release out for the command runtime and runs its `build` command
 * there, once per commit and command. Builds write absolute paths into their
 * output, so the directory is never moved: a pointer file, published last,
 * names the one that is finished.
 */
export async function checkOut(baseDirectory: string, release: Release, runtime: CommandRuntime, cacheDirectory: string): Promise<string> {
  const { repo, commit, include, patches } = resolveSource(release.source!, baseDirectory);
  const values = { config: baseDirectory, release: release.id, version: String(release.schemaVersion) };
  // The key has the command as written, with {directory} still in it, since each checkout has its own.
  const command = runtime.command.build && resolveCommand(runtime.command.build, release, { ...values, directory: "{directory}" });
  // A build script beside the config is part of the build.
  const scripts = (command ?? []).filter((part) => isAbsolute(part) && statSync(part, { throwIfNoEntry: false })?.isFile()).map(digestFile);
  const key = createHash("sha256")
    .update(JSON.stringify({ commit, include, patches: patches.map((p) => p.digest), command, scripts, env: command && runtime.command.env, platform: command && [process.platform, process.arch] }))
    .digest("hex")
    .slice(0, 24);
  const parent = join(cacheDirectory, "checkouts", key);
  const pointer = join(parent, "ready");
  const ready = () => {
    if (!existsSync(pointer)) return undefined;
    const directory = join(parent, readFileSync(pointer, "utf8").trim());
    if (!existsSync(directory)) throw new Error(`The cached checkout ${directory} is gone; delete ${parent} to make it again`);
    return directory;
  };
  const existing = ready();
  if (existing) return existing;

  mkdirSync(parent, { recursive: true });
  const directory = trackPath(mkdtempSync(join(parent, "tree-")));
  const staged = `${directory}.ready`;
  let published = false;
  try {
    archiveTree(repo, commit, directory, include);
    for (const patch of patches) applyPatch(directory, patch.path);
    if (command) {
      const run = await execute(command.map((part) => part.replaceAll("{directory}", directory)), directory, commandEnvironment(runtime, { ...values, directory }), BUILD_TIMEOUT_MS);
      if (run.code !== 0) {
        const lines = `${run.stdout}\n${run.stderr}`.trim().split("\n").slice(-20).join("\n  ");
        throw new Error(`Building ${release.id} failed (${run.timedOut ? "timed out" : run.signal ?? `exit code ${run.code}`}): ${command.join(" ")}\n  ${lines}`);
      }
    }
    writeFileSync(staged, directory.slice(parent.length + 1));
    try {
      linkSync(staged, pointer); // fails if another run published its checkout first
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(staged, { force: true });
    releasePath(directory, published);
  }
  return ready()!;
}

/** Moves a finished tree into the cache, unless another run put the same one there first. */
function publishTree(staging: string, tree: string): void {
  try {
    if (!existsSync(tree)) renameSync(staging, tree);
  } catch (error) {
    if (!existsSync(tree)) throw error;
  }
}

function extractTree(repo: string, commit: string, include: readonly string[], cacheDirectory: string): string {
  const suffix = include.length ? `-${createHash("sha256").update(include.join("\0")).digest("hex").slice(0, 8)}` : "";
  const tree = join(cacheDirectory, "trees", `${commit}${suffix}`);
  if (existsSync(tree)) return tree;
  mkdirSync(join(cacheDirectory, "trees"), { recursive: true });
  const staging = mkdtempSync(join(cacheDirectory, "trees", `.${commit.slice(0, 12)}-`));
  try {
    archiveTree(repo, commit, staging, include);
    publishTree(staging, tree);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return tree;
}

/** A copy of `tree` with the patches applied, cached by the patches' content. */
function patchedTree(tree: string, patches: readonly { path: string; digest: string }[], cacheDirectory: string): string {
  const suffix = createHash("sha256").update(patches.map((p) => p.digest).join("\0")).digest("hex").slice(0, 12);
  const patched = `${tree}+${suffix}`;
  if (existsSync(patched)) return patched;
  const staging = mkdtempSync(`${patched}.`);
  try {
    cpSync(tree, staging, { recursive: true });
    for (const patch of patches) applyPatch(staging, patch.path);
    publishTree(staging, patched);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return patched;
}

function sortKeys(record: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}
