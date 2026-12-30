import { join } from "node:path";
import { isCommandRuntime, prepareRelease, type LoadedConfig, type Release } from "../config.ts";
import { recordingEnvironment, type Recording } from "../crash/writes.ts";
import { runCommands } from "./command.ts";
import { DEFAULT_TIMEOUT_MS, runChild, type ChildOutcome } from "./node.ts";
import type { Hold } from "./hold.ts";
import type { ChildJob } from "./protocol.ts";
import type { Engine } from "../sqlite/engines.ts";

export type RunOptions = Partial<Pick<ChildJob, "op" | "seed" | "probe" | "crash" | "abandon" | "laterMs">> & {
  /** Record what the release writes (see `crash/writes.ts`). */
  readonly record?: Recording;
  /** Another SQLite to run it on. */
  readonly engine?: Engine;
  /** With `op: "use"`: when the release goes on from having the database open to writing. */
  readonly hold?: Hold;
  /** Added to the time it may take, for a run that has to wait. */
  readonly extraMs?: number;
};

/** Runs one release against the database in `workDir`, with whichever runtime the config uses. */
export async function runRelease(loaded: LoadedConfig, release: Release, workDir: string, options: RunOptions = {}): Promise<ChildOutcome> {
  const timeoutMs = (loaded.config.timeoutMs ?? DEFAULT_TIMEOUT_MS) + (options.extraMs ?? 0);
  const { module, directory } = await prepareRelease(loaded, release);
  const { runtime } = loaded.config;
  if (isCommandRuntime(runtime)) {
    if (options.crash || options.abandon) throw new Error("The command runtime cannot stop a release partway");
    if (options.laterMs) throw new Error("The command runtime cannot move a release's clock");
    return runCommands({ loaded, runtime, release, directory, workDir, op: options.op ?? "open", seed: options.seed, probe: options.probe, hold: options.hold, record: options.record, env: options.engine?.env, timeoutMs });
  }
  const { record, engine, hold, extraMs: _, ...job } = options;
  const env = { ...process.env, ...engine?.env };
  return runChild({
    configPath: loaded.path, releaseId: release.id, modulePath: module!, directory,
    dbPath: join(workDir, loaded.database), workDir, op: "open", ...job,
  }, timeoutMs, { node: engine?.node, hold, env: record ? recordingEnvironment(record, workDir, env) : env });
}
