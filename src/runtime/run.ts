import { join } from "node:path";
import { isCommandRuntime, prepareRelease, type LoadedConfig, type Release } from "../config.ts";
import type { Recording } from "../crash/writes.ts";
import { runCommands } from "./command.ts";
import { DEFAULT_TIMEOUT_MS, runChild, type ChildOutcome } from "./node.ts";
import type { ChildJob } from "./protocol.ts";

export type RunOptions = Partial<Pick<ChildJob, "op" | "probe" | "crash" | "abandon">> & {
  /** Record the writes of a command (see `crash/writes.ts`). */
  readonly record?: Recording;
};

/** Runs one release against the database in `workDir`, with whichever runtime the config uses. */
export async function runRelease(loaded: LoadedConfig, release: Release, workDir: string, options: RunOptions = {}): Promise<ChildOutcome> {
  const timeoutMs = loaded.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { module, directory } = await prepareRelease(loaded, release);
  const { runtime } = loaded.config;
  if (isCommandRuntime(runtime)) {
    if (options.crash || options.abandon) throw new Error("The command runtime cannot stop a release partway");
    return runCommands({ loaded, runtime, release, directory, workDir, op: options.op ?? "open", probe: options.probe, record: options.record, timeoutMs });
  }
  const { record, ...job } = options;
  if (record) throw new Error("Only commands are recorded; the node runtime is instrumented instead");
  return runChild({
    configPath: loaded.path, releaseId: release.id, modulePath: module!, directory,
    dbPath: join(workDir, loaded.database), workDir, op: "open", ...job,
  }, timeoutMs);
}
