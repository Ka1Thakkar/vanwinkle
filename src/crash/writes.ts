import {
  chmodSync, closeSync, copyFileSync, existsSync, fstatSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { compileLibrary } from "../compile.ts";
import { firstDifferentFile, type Scratch } from "../files.ts";
import { stableLabel, type CrashEvent } from "./instrument.ts";

/**
 * Stage B: crash states of a program in any language. `native/recorder.c`,
 * preloaded into the program, writes down each change it makes to the work
 * directory. A killed process loses nothing it already handed to the kernel,
 * so replaying the first N changes gives what a crash after change N leaves.
 */

export interface Recording {
  readonly library: string;
  readonly trace: string;
  /** Also record the writes that need more room on the disk, and let only this many succeed. */
  readonly room?: number;
  /** Also record the moments where another process can come in between, and wait at this one. See `Gate`. */
  readonly gate?: number;
}

const SOURCE = join(import.meta.dirname, "../../native/recorder.c");

/** Compiles the recorder once per cache directory. Throws with the reason when it cannot. */
export const recorderLibrary = (cacheDirectory: string): Promise<string> => compileLibrary({
  what: "recording what a release writes", source: SOURCE, cacheDirectory, folder: "recorder",
  flags: { linux: ["-U_FORTIFY_SOURCE"] }, libraries: { linux: ["-ldl"] },
});

/** What separates libraries in LD_PRELOAD (both) and DYLD_INSERT_LIBRARIES (the colon). There is no way to quote them. */
const UNLOADABLE = /[\s:]/;

/** Whether a program failed because it could not load the recorder, rather than by itself. */
export function recorderRejected(recording: Recording, stderr: string): boolean {
  return process.platform === "darwin" && stderr.includes("could not be loaded") && stderr.includes(basename(recording.library));
}

/** The library is copied next to the trace when its own path cannot be used. */
export function recordingEnvironment(recording: Recording, workDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const preload = process.platform === "darwin" ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD";
  closeSync(openSync(recording.trace, "a"));
  let { library } = recording;
  if (UNLOADABLE.test(library)) {
    library = join(dirname(recording.trace), basename(library));
    if (UNLOADABLE.test(library)) throw new Unrecorded(`the recorder cannot be loaded from a path with a space or a colon, and both the cache and ${tmpdir()} have one`);
    copyFileSync(recording.library, library);
  }
  const place = (value: number) => (Number.isFinite(value) ? BigInt(value) : 2n ** 64n - 1n);
  const room = `${recording.trace}.room`;
  if (recording.room !== undefined) writeFileSync(room, new BigUint64Array([place(recording.room), 0n]));
  const gate = gatePath(recording.trace);
  if (recording.gate !== undefined) writeFileSync(gate, new BigUint64Array([place(recording.gate), 0n, 0n, 0n]));
  return {
    ...env,
    ...(recording.room === undefined ? {} : { VANWINKLE_RECORD_ROOM: realpathSync(room) }),
    ...(recording.gate === undefined ? {} : { VANWINKLE_RECORD_GATE: realpathSync(gate) }),
    [preload]: [library, ...(env[preload] ? [env[preload]] : [])].join(":"),
    VANWINKLE_RECORD_ROOT: realpathSync(workDir),
    VANWINKLE_RECORD_TRACE: realpathSync(recording.trace),
  };
}

const gatePath = (trace: string) => `${trace}.gate`;

/** The other side of `Recording.gate`: knows when the run waits there, and lets it go on. */
export class Gate {
  readonly #path: string;

  constructor(trace: string) {
    this.#path = gatePath(trace);
  }

  reached(): boolean {
    return existsSync(this.#path) && readFileSync(this.#path).readBigUInt64LE(16) !== 0n;
  }

  resume(): void {
    if (!existsSync(this.#path)) return;
    const fd = openSync(this.#path, "r+");
    try { writeSync(fd, new BigUint64Array([1n]), 0, 8, 24); } finally { closeSync(fd); }
  }
}

/** One recorded change. Paths start with a slash, below the work directory. */
export interface Change {
  /**
   * C created, T size set, W data written, P whole file replaced, M mode,
   * R renamed, E two names exchanged, L hard link, S symbolic link,
   * U removed, D directory made, F file or directory synced, A all synced,
   * N about to write past the end of a file (`mode` counts these, and
   * `second` is how many bytes), G where another process can come in between
   * (`mode` counts these, and `second` is the lock or the change).
   */
  readonly op: string;
  readonly mode: number;
  /** W: synced as it was written. P: a new file whose data was complete elsewhere. */
  readonly durable: boolean;
  readonly path: string;
  /** Where to, for R, E and L; what a symbolic link says. */
  readonly second: string;
  readonly offset: number;
  /** Where the data is in the trace file. */
  readonly at: number;
  readonly length: number;
}

const HEADER = 40;
const MAGIC = 0x564e574b;

function readFully(fd: number, buffer: Buffer, position: number): boolean {
  for (let done = 0; done < buffer.length;) {
    const count = readSync(fd, buffer, done, buffer.length - done, position + done);
    if (count === 0) return false;
    done += count;
  }
  return true;
}

export function readTrace(fd: number): Change[] {
  const { size } = fstatSync(fd);
  const changes: Change[] = [];
  const header = Buffer.alloc(HEADER);
  for (let at = 0; at < size;) {
    if (!readFully(fd, header, at) || header.readUInt32LE(0) !== MAGIC) throw new Unrecorded("the recording is damaged (is the disk full?)");
    const names = Buffer.alloc(header.readUInt32LE(12) + header.readUInt32LE(16));
    const length = Number(header.readBigUInt64LE(32));
    const data = at + HEADER + names.length;
    if (data + length > size || !readFully(fd, names, at + HEADER)) throw new Unrecorded("the recording is damaged (is the disk full?)");
    const split = header.readUInt32LE(12);
    changes.push({
      op: String.fromCharCode(header.readUInt32LE(4)), mode: header.readUInt32LE(8), durable: header.readUInt32LE(20) !== 0,
      path: names.toString("utf8", 0, split), second: names.toString("utf8", split),
      offset: Number(header.readBigInt64LE(24)), at: data, length,
    });
    at = data + length;
  }
  return changes;
}

/** The recording does not account for everything the run did, so nothing can be said about its crash states. */
export class Unrecorded extends Error {
  /** The first file that differs, for hiding its name in private subjects. */
  readonly file?: string;

  constructor(message: string, file?: string) {
    super(message);
    this.file = file;
  }
}

/** Rebuilds the states of a recorded run, in order. */
export class Replay {
  readonly events: readonly CrashEvent[];
  /** What changed something, and what synced it, in order. */
  readonly changes: readonly Change[];
  /** Where the recorded run had its files. */
  readonly recorded: string;
  readonly #changes: readonly Change[];
  /** The writes that needed more room on the disk, if they were recorded: where it can fill up. */
  readonly growth: readonly CrashEvent[];
  /** Where another process can come in between, if that was recorded. With `inTransaction`, one of many alike. */
  readonly meetings: readonly CrashEvent[];
  /** For each event, how many changes come before the crash. */
  readonly #ends: readonly number[] = [];
  readonly #fd: number;
  readonly #root: string = "";
  readonly #scratch: Scratch;
  #done = 0;

  /**
   * `start` is the directory as it was before the run and `finish` as the run
   * left it, at the path it ran in. Throws `Unrecorded` when the recording
   * does not lead from one to the other.
   */
  constructor(scratch: Scratch, database: string, trace: string, start: string, finish: string) {
    this.#scratch = scratch;
    this.recorded = realpathSync(finish);
    this.#fd = openSync(trace, "r");
    try {
      const begin = () => {
        const directory = scratch.copy(start, "replay");
        rmSync(join(directory, `${database}-shm`), { force: true });
        return directory;
      };
      const trace = readTrace(this.#fd);
      const recording = trace.filter((change) => change.op !== "N" && change.op !== "G" && !change.path.endsWith("-shm"));
      const syncs = (change: Change) => change.op === "F" || change.op === "A";
      this.#changes = recording.filter((change) => !syncs(change));
      const whole = begin();
      const ends: number[] = [];
      const effective = new Set<Change>();
      for (const [index, change] of this.#changes.entries()) {
        if (!this.#apply(change, whole)) continue;
        ends.push(index + 1);
        effective.add(change);
      }
      const file = firstDifferentFile(finish, whole);
      if (file) throw new Unrecorded("vanwinkle did not see everything it wrote", file);
      scratch.remove(whole);
      this.#ends = ends;
      this.changes = recording.filter((change) => syncs(change) || effective.has(change));
      this.events = this.#describe();
      this.growth = this.#describeGrowth(trace);
      this.meetings = describeMeetings(trace, effective);
      this.#root = begin();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    closeSync(this.#fd);
    if (this.#root) this.#scratch.remove(this.#root);
  }

  /** A new directory as a crash at this event leaves it. Events must be asked for in order. */
  stateAt(event: CrashEvent, label: string): string {
    const end = this.#ends[event.index]!;
    if (end < this.#done) throw new Error("Crash states must be rebuilt in order");
    while (this.#done < end) this.#apply(this.#changes[this.#done++]!, this.#root);
    return this.#scratch.copy(this.#root, label);
  }

  /**
   * Consecutive writes to one file form a run. The last one is always a crash
   * point and the others are sampled, like statements in a transaction. A
   * commit in the WAL ends a run too, since nothing else marks it.
   */
  #describe(): CrashEvent[] {
    const commits = this.#walCommits();
    return this.#ends.map((end, index) => {
      const change = this.#changes[end - 1]!;
      const next = this.#ends[index + 1] === undefined ? undefined : this.#changes[this.#ends[index + 1]! - 1]!;
      const last = commits.has(end - 1) || next?.op !== "W" || next.path !== change.path;
      const two = change.op === "R" || change.op === "E" || change.op === "L";
      return {
        index,
        kind: change.op === "W" ? "write" : "fs",
        label: stableLabel(`after ${describeChange(change)}`),
        inTransaction: change.op === "W" && !last,
        files: [change.path, ...(two ? [change.second] : [])].map(stableLabel),
      };
    });
  }

  /**
   * The first write that needs room in a run of writes to one file is always
   * a point, and so is the first of each transaction in the WAL. The others
   * are sampled.
   */
  #describeGrowth(trace: readonly Change[]): CrashEvent[] {
    const commits = new Set([...this.#walCommits()].map((index) => this.#changes[index]!));
    const events: CrashEvent[] = [];
    let running: string | undefined;
    for (const change of trace) {
      if (change.op === "N") {
        events.push(growthEvent(change, running === change.path));
        running = change.path;
      } else if (change.op !== "G" && (change.op !== "W" || change.path !== running || commits.has(change))) running = undefined;
    }
    return events.sort((a, b) => a.index - b.index);
  }

  /** Changes that complete a transaction in a WAL: the page after a frame header that says how large the database is after commit. */
  #walCommits(): Set<number> {
    const commits = new Set<number>();
    const header = Buffer.alloc(24);
    for (const [index, change] of this.#changes.entries()) {
      if (change.op !== "W" || !change.path.endsWith("-wal") || change.length !== 24 || change.offset < 32) continue;
      if (!readFully(this.#fd, header, change.at) || header.readUInt32BE(4) === 0) continue;
      const page = this.#changes[index + 1];
      commits.add(page?.op === "W" && page.path === change.path && page.offset === change.offset + 24 ? index + 1 : index);
    }
    return commits;
  }

  /** Makes one change below `root`. False when it changes nothing. */
  #apply(change: Change, root: string): boolean {
    const path = join(root, change.path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    try {
      switch (change.op) {
        case "C":
          if (stat) return false;
          closeSync(openSync(path, "wx"));
          chmodSync(path, change.mode);
          return true;
        case "T":
          if (stat?.size === change.offset) return false;
          this.#edit(path, change);
          return true;
        case "W":
          this.#edit(path, change);
          return true;
        case "P":
          if (stat && this.#holds(path, change)) return false;
          this.#edit(path, change);
          return true;
        case "M":
          if (stat && (stat.mode & 0o7777) === change.mode) return false;
          chmodSync(path, change.mode);
          return true;
        case "R":
          renameSync(path, join(root, change.second));
          return true;
        case "E": {
          const aside = join(root, `.vanwinkle-exchange-${process.pid}`);
          renameSync(path, aside);
          renameSync(join(root, change.second), path);
          renameSync(aside, join(root, change.second));
          return true;
        }
        case "L":
          linkSync(path, join(root, change.second));
          return true;
        case "S":
          // A link into the work directory has to lead into the copy.
          symlinkSync(change.second.startsWith(`${this.recorded}/`) ? root + change.second.slice(this.recorded.length) : change.second, path);
          return true;
        case "U":
          if (!stat) return false;
          rmSync(path, { recursive: true });
          return true;
        case "D":
          if (stat) return false;
          mkdirSync(path);
          chmodSync(path, change.mode);
          return true;
        default:
          throw new Unrecorded("the recording is damaged");
      }
    } catch (error) {
      if (error instanceof Unrecorded) throw error;
      throw new Unrecorded(`vanwinkle did not see everything it wrote (${(error as NodeJS.ErrnoException).code ?? (error as Error).message} when replaying)`, change.path.slice(1));
    }
  }

  /** Opens a file for changing, even one whose mode no longer allows it, or that appeared without a recorded creation. */
  #edit(path: string, change: Change): void {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const locked = stat && (stat.mode & 0o600) !== 0o600;
    if (locked) chmodSync(path, stat.mode | 0o600);
    if (!stat && !existsSync(dirname(path))) throw Object.assign(new Error("no directory"), { code: "ENOENT" });
    const fd = openSync(path, stat ? "r+" : "wx+");
    try { this.write(change, fd); } finally { closeSync(fd); }
    if (locked) chmodSync(path, stat.mode);
    else if (!stat && change.mode) chmodSync(path, change.mode);
  }

  /** Makes a change to a file's data (T, W or P) through a descriptor. */
  write(change: Change, fd: number): void {
    if (change.op !== "W") ftruncateSync(fd, change.op === "T" ? change.offset : 0);
    if (change.op !== "T") this.#copyData(change, fd);
  }

  #copyData(change: Change, fd: number): void {
    const buffer = Buffer.alloc(Math.min(change.length, 1 << 20));
    for (let done = 0; done < change.length;) {
      const part = buffer.subarray(0, Math.min(buffer.length, change.length - done));
      if (!readFully(this.#fd, part, change.at + done)) throw new Unrecorded("the recording is damaged");
      for (let written = 0; written < part.length;) written += writeSync(fd, part, written, part.length - written, change.offset + done + written);
      done += part.length;
    }
  }

  #holds(path: string, change: Change): boolean {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== change.length || (stat.mode & 0o400) === 0) return false;
    const data = Buffer.alloc(change.length);
    return readFully(this.#fd, data, change.at) && data.equals(readFileSync(path));
  }
}

/** SQLite's own files, whose names no other process sees change without a lock. */
const JOURNAL = /-(wal|shm|journal)$/;

function describeMeetings(trace: readonly Change[], effective: ReadonlySet<Change>): CrashEvent[] {
  const found: { readonly event: CrashEvent; readonly lock?: string }[] = [];
  const latest = new Map<string, Change>();
  for (const change of trace) {
    if (change.op !== "G") {
      latest.set(`${change.op} ${change.path}`, change);
      continue;
    }
    const event = (label: string, files: readonly string[]): CrashEvent => ({ index: change.mode, kind: "write", label: stableLabel(label), inTransaction: false, files: files.map(stableLabel) });
    const made = latest.get(`${change.second} ${change.path}`);
    if (change.second.length === 1) {
      if (!made || !effective.has(made) || JOURNAL.test(made.path)) continue;
      found.push({ event: event(`after ${describeChange(made)}`, made.op === "S" || !made.second ? [made.path] : [made.path, made.second]) });
      continue;
    }
    const path = change.path.replace(/-shm$/, "");
    const doing = { read: "before reading", write: "before locking", hold: "while holding the write lock on" }[change.second];
    if (doing) found.push({ event: event(`${doing} ${path}${change.second === "write" ? " for writing" : ""}`, [path]), lock: change.second });
  }
  found.sort((a, b) => a.event.index - b.event.index);
  return found.map(({ event, lock }, at) => ({ ...event, inTransaction: lock === "hold" || (lock === "read" && found[at + 1]?.lock !== "write") }));
}

function growthEvent(change: Change, inTransaction: boolean): CrashEvent {
  return {
    index: change.mode,
    kind: "write",
    label: stableLabel(`no room for writing ${change.second} bytes at ${change.offset} to ${change.path}`),
    inTransaction,
    files: [stableLabel(change.path)],
  };
}

/** The write that a run with room for `room` of them was refused first, if it got that far. */
export function firstRefused(trace: string, room: number): CrashEvent | undefined {
  const fd = openSync(trace, "r");
  try {
    const change = readTrace(fd).find(({ op, mode }) => op === "N" && mode === room);
    return change && growthEvent(change, false);
  } finally {
    closeSync(fd);
  }
}

/** What a change does, to go after "before" or "after". */
export function describeChange({ op, path, second, offset, length, mode }: Change): string {
  switch (op) {
    case "C": return `creating ${path}`;
    case "T": return `setting the size of ${path} to ${offset}`;
    case "W": return `writing ${length} bytes at ${offset} to ${path}`;
    case "P": return `writing ${path}`;
    case "M": return `changing the mode of ${path} to ${mode.toString(8)}`;
    case "R": return `renaming ${path} → ${second}`;
    case "E": return `exchanging ${path} → ${second}`;
    case "L": return `linking ${path} → ${second}`;
    case "S": return `making the link ${path}`;
    case "U": return `deleting ${path}`;
    case "F": return path === "/" ? "syncing the directory" : `syncing ${path}`;
    case "A": return "syncing everything";
    default: return `making the directory ${path}`;
  }
}
