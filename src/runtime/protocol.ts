import type { CrashEvent, CrashMode } from "../crash/instrument.ts";

export interface ChildJob {
  readonly configPath: string;
  readonly releaseId: string;
  /** The release's database module, already built if it came from git. */
  readonly modulePath: string;
  /** `Release.directory`, resolved. */
  readonly directory: string;
  readonly dbPath: string;
  readonly workDir: string;
  readonly resultPath: string;
  readonly op: "open" | "seed" | "use";
  /** With `seed`: which of `fixtures.seeds` to write. */
  readonly seed?: string;
  readonly probe?: boolean;
  /** With `use`: the file to make once the database is open, and the one to wait for before writing. */
  readonly hold?: { readonly ready: string; readonly go: string };
  readonly crash?: CrashMode;
  /** How far ahead of the real time the release's clock runs. Replaces the frozen clock. */
  readonly laterMs?: number;
  /** After seeding, die by SIGKILL without closing, leaving the journal as a killed app would. */
  readonly abandon?: boolean;
}

export type ChildResult =
  | {
    readonly status: "ok";
    readonly probe?: unknown;
    readonly events?: CrashEvent[];
    /** Work was still running long after `runtime.close`, so it was cut off. */
    readonly lingering?: boolean;
  }
  | { readonly status: "refused" | "error"; readonly message: string; readonly events?: CrashEvent[] }
  | { readonly status: "killed"; readonly event: CrashEvent };
