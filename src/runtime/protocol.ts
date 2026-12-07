import type { CrashEvent, CrashMode } from "../crash/instrument.ts";

export interface ChildJob {
  readonly configPath: string;
  readonly releaseId: string;
  readonly dbPath: string;
  readonly workDir: string;
  readonly resultPath: string;
  readonly op: "open" | "seed";
  readonly probe?: boolean;
  readonly crash?: CrashMode;
}

export type ChildResult =
  | { readonly status: "ok"; readonly probe?: unknown; readonly events?: CrashEvent[] }
  | { readonly status: "refused" | "error"; readonly message: string; readonly events?: CrashEvent[] }
  | { readonly status: "killed"; readonly event: CrashEvent };
