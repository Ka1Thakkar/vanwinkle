import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

export interface SharedLibrary {
  /** For errors: "<what> needs a C compiler". */
  readonly what: string;
  readonly source: string;
  readonly cacheDirectory: string;
  /** Subdirectory of the cache. */
  readonly folder: string;
  readonly flags: Partial<Record<NodeJS.Platform, readonly string[]>>;
  /** What to link with, after the source. */
  readonly libraries?: Partial<Record<NodeJS.Platform, readonly string[]>>;
}

const SHARED: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  // Both architectures, for programs running under Rosetta.
  darwin: ["-dynamiclib", "-arch", "arm64", "-arch", "x86_64"],
  linux: ["-shared", "-fPIC"],
};

/** Compiles one C file to a shared library, once per cache directory. Throws with the reason when it cannot. */
export async function compileLibrary({ what, source, cacheDirectory, folder, flags, libraries }: SharedLibrary): Promise<string> {
  const { platform, arch } = process;
  const shared = SHARED[platform];
  if (!shared) throw new Error(`${what} works on Linux and macOS, not on ${platform}`);
  const compiler = (process.env.CC || "cc").trim().split(/\s+/);
  const before = ["-O2", ...shared, ...(flags[platform] ?? [])];
  const after = libraries?.[platform] ?? [];
  const key = createHash("sha256").update(JSON.stringify([before, after, compiler, platform, arch])).update(readFileSync(source)).digest("hex").slice(0, 24);
  const directory = join(cacheDirectory, folder);
  const library = join(directory, `${key}.${platform === "darwin" ? "dylib" : "so"}`);
  if (existsSync(library)) return library;
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, ".build-"));
  try {
    const output = join(staging, "library");
    await promisify(execFile)(compiler[0]!, [...compiler.slice(1), ...before, "-o", output, source, ...after]);
    renameSync(output, library);
  } catch (error) {
    const { code, stderr, message } = error as NodeJS.ErrnoException & { stderr?: string };
    throw new Error(code === "ENOENT"
      ? `${what} needs a C compiler, and there is no ${compiler[0]} (CC names another)`
      : `${what} failed: ${(stderr?.trim() || message).split("\n").slice(0, 5).join(" | ")}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return library;
}
