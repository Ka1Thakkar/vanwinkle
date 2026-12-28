/**
 * Extends the crash instrumentation and the frozen clock to worker threads:
 * patches made in one thread do not reach another, so every Worker the
 * release starts loads `worker.ts` before its own code.
 */
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import threads, { type WorkerOptions } from "node:worker_threads";
import { ownFile } from "../own.ts";
import type { CrashMode } from "../crash/instrument.ts";
import type { DeterminismOptions } from "./determinism.ts";

export interface ThreadSetup {
  readonly crash?: {
    readonly workDir: string;
    readonly mode: CrashMode;
    readonly resultPath: string;
    /** Numbers events across threads. */
    readonly counter: Int32Array;
    /** Where worker threads append their events. */
    readonly log: string;
  };
  readonly deterministic?: DeterminismOptions;
  readonly laterMs?: number;
}

export const SETUP_KEY = "vanwinkle:setup";

export function instrumentWorkers(setup: ThreadSetup): void {
  threads.setEnvironmentData(SETUP_KEY, setup as never);
  const preload = join(import.meta.dirname, ownFile("worker"));
  const RealWorker = threads.Worker;
  threads.Worker = class Worker extends RealWorker {
    constructor(filename: string | URL, options: WorkerOptions = {}) {
      super(filename, { ...options, execArgv: [...(options.execArgv ?? []), "--require", preload] });
    }
  };
  syncBuiltinESMExports();
}
