import { chmodSync, closeSync, copyFileSync, constants, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Scratch } from "../files.ts";
import { stableLabel, type CrashEvent } from "./instrument.ts";
import { describeChange, Replay, type Change } from "./writes.ts";

/**
 * Stage C: what losing power can leave behind. A killed process loses nothing
 * it handed to the kernel; losing power loses what was not synced yet. From
 * the same recording as Stage B, this rebuilds the files as a disk could hold
 * them:
 *
 * - Data is certain once its file is synced. Before that, any of the writes
 *   may be missing, in any order and whichever file they went to.
 * - A name (created, renamed, deleted) is certain once its directory is
 *   synced, not when the file is: fsync(2) says so. Names reach the disk in
 *   the order they changed, as on journaling file systems, so a synced
 *   directory brings every earlier change with it.
 * - A file's size is kept with the names: a file that was cut to a new size
 *   after a name changed is never found cut without that change. SQLite counts
 *   on it when it deletes its journal, then shrinks the database after VACUUM.
 *
 * Not modelled: half-written sectors, disks that ignore a sync, and file
 * systems that reorder changes to names. What was there before the run counts
 * as synced.
 *
 * Every subset of the unsynced writes would be too many, so each moment gets
 * the few that break the usual assumptions (see `#statesAt`).
 */

type Id = number;

/** Names and modes, which reach the disk in order. */
interface Names {
  readonly ids: Map<string, Id>;
  readonly modes: Map<Id, number>;
}

type Renaming = (names: Names) => void;

interface Entry {
  readonly kind: "file" | "directory" | "link";
  /** For a link, what it says. */
  readonly target?: string;
}

type Step =
  | { readonly kind: "name"; readonly apply: Renaming }
  | { readonly kind: "data"; readonly id: Id; readonly change: Change }
  /** Without an id: the data of every file. */
  | { readonly kind: "sync"; readonly id?: Id; readonly data: boolean; readonly names: boolean };

/** Which unsynced data is on disk: none, all, one file's, or all but the first or last half of one file's writes. */
type Kept = { readonly data: "none" } | { readonly data: "all" } | { readonly data: "only" | "first-lost" | "last-lost"; readonly id: Id };

interface State {
  /** How many steps come before the power goes. */
  readonly at: number;
  /** Whether the unsynced changes to names are on disk. */
  readonly names: boolean;
  readonly kept: Kept;
}

interface Pending {
  readonly names: Renaming[];
  readonly data: Map<Id, Change[]>;
  /** Size changes that came after one of `names`, so they are only on disk if it is. */
  readonly afterNames: Set<Change>;
}

const below = (path: string, directory: string) => path.startsWith(`${directory}/`);

function move({ ids }: Names, from: string, to: string): void {
  const moved = [...ids].filter(([path]) => path === from || below(path, from));
  for (const [path] of moved) ids.delete(path);
  remove({ ids }, to);
  for (const [path, id] of moved) ids.set(to + path.slice(from.length), id);
}

function remove({ ids }: Pick<Names, "ids">, path: string): void {
  for (const name of [...ids.keys()]) if (name === path || below(name, path)) ids.delete(name);
}

/** Notes a step in what is pending, and gives what it makes certain to `settle`. */
function advance(step: Step, pending: Pending, settle?: (names: readonly Renaming[], data: readonly (readonly [Id, readonly Change[]])[]) => void): void {
  if (step.kind === "name") pending.names.push(step.apply);
  else if (step.kind === "data") {
    if (step.change.op === "T" && pending.names.length) pending.afterNames.add(step.change);
    const changes = pending.data.get(step.id);
    if (changes) changes.push(step.change);
    else pending.data.set(step.id, [step.change]);
  }
  else {
    const names = step.names ? pending.names.splice(0) : [];
    if (step.names) pending.afterNames.clear();
    const ids = !step.data ? [] : step.id === undefined ? [...pending.data.keys()] : pending.data.has(step.id) ? [step.id] : [];
    settle?.(names, ids.map((id) => [id, pending.data.get(id)!] as const));
    for (const id of ids) pending.data.delete(id);
  }
}

export class PowerLoss {
  readonly events: readonly CrashEvent[];
  readonly #scratch: Scratch;
  readonly #replay: Replay;
  readonly #steps: Step[] = [];
  readonly #states: State[] = [];
  /** What each thing is, by id. */
  readonly #entries: Entry[] = [];
  /** Holds the synced data of every file, named by id. */
  readonly #store: string;
  /** The names that are synced. */
  readonly #names: Names;
  readonly #pending: Pending = { names: [], data: new Map(), afterNames: new Set() };
  #done = 0;

  /** The arguments of `Replay`, which checks the recording first and throws `Unrecorded` when it is incomplete. */
  constructor(scratch: Scratch, database: string, trace: string, start: string, finish: string) {
    this.#scratch = scratch;
    this.#replay = new Replay(scratch, database, trace, start, finish);
    this.#store = scratch.directory("synced");
    try {
      this.#names = this.#read(start, `${database}-shm`);
      const labels = this.#plan({ ids: new Map(this.#names.ids), modes: new Map(this.#names.modes) });
      this.events = this.#describe(labels);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.#replay.close();
    this.#scratch.remove(this.#store);
  }

  /** A new directory as losing power at this event leaves it. Events must be asked for in order. */
  stateAt(event: CrashEvent, label: string): string {
    const { at, names: keepNames, kept } = this.#states[event.index]!;
    if (at < this.#done) throw new Error("Power-loss states must be rebuilt in order");
    while (this.#done < at) {
      advance(this.#steps[this.#done++]!, this.#pending, (names, data) => {
        for (const apply of names) apply(this.#names);
        for (const [id, changes] of data) this.#write(this.#stored(id), changes);
      });
    }
    const names: Names = { ids: new Map(this.#names.ids), modes: new Map(this.#names.modes) };
    if (keepNames) for (const apply of this.#pending.names) apply(names);
    return this.#build(names, (id) => this.#keptOf(id, kept).filter((change) => keepNames || !this.#pending.afterNames.has(change)), label);
  }

  #keptOf(id: Id, kept: Kept): readonly Change[] {
    const changes = this.#pending.data.get(id) ?? [];
    if (kept.data === "none") return [];
    if (kept.data === "all") return changes;
    if (kept.id !== id) return kept.data === "only" ? [] : changes;
    const half = Math.ceil(changes.length / 2);
    return kept.data === "only" ? changes : kept.data === "first-lost" ? changes.slice(half) : changes.slice(0, half);
  }

  // ---- reading the run ----

  #add(entry: Entry): Id {
    return this.#entries.push(entry) - 1;
  }

  #stored(id: Id): string {
    return join(this.#store, String(id));
  }

  #newFile(): Id {
    const id = this.#add({ kind: "file" });
    closeSync(openSync(this.#stored(id), "wx", 0o600));
    return id;
  }

  /** The directory before the run, all of it synced. */
  #read(start: string, skip: string): Names {
    const names: Names = { ids: new Map(), modes: new Map() };
    // A copy of its own, so that modes can be opened up for reading.
    const copy = this.#scratch.copy(start, "start");
    const walk = (directory: string, prefix: string) => {
      for (const base of readdirSync(directory)) {
        const path = join(directory, base);
        const name = `${prefix}/${base}`;
        const stat = lstatSync(path);
        if (name === `/${skip}`) continue;
        const kind = stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "link" : "file";
        const id = this.#add({ kind, ...(kind === "link" ? { target: this.#inside(readlinkSync(path), copy) } : {}) });
        names.ids.set(name, id);
        if (kind !== "link") names.modes.set(id, stat.mode & 0o7777);
        if (kind === "directory") {
          chmodSync(path, 0o700);
          walk(path, name);
        } else if (kind === "file") {
          chmodSync(path, 0o600);
          copyFileSync(path, this.#stored(id), constants.COPYFILE_FICLONE);
        }
      }
    };
    walk(copy, "");
    this.#scratch.remove(copy);
    return names;
  }

  /** A link's target, with `root` as an empty first part when it leads into it. */
  #inside(target: string, root: string): string {
    return below(target, root) ? `\0${target.slice(root.length)}` : target;
  }

  /** Turns the recording into steps, and picks the states to test. Returns a label for each moment, by its step. */
  #plan(now: Names): Map<number, { readonly label: string; readonly files: readonly string[] }> {
    const steps = this.#steps;
    const pending: Pending = { names: [], data: new Map(), afterNames: new Set() };
    const push = (step: Step) => { steps.push(step); advance(step, pending); };
    const name = (apply: Renaming) => { apply(now); push({ kind: "name", apply }); };
    const make = (path: string, id: Id, mode?: number) => name((names) => {
      remove(names, path);
      names.ids.set(path, id);
      if (mode !== undefined) names.modes.set(id, mode);
    });
    const fileAt = (change: Change): Id => {
      const found = now.ids.get(change.path);
      if (found !== undefined && this.#entries[found]!.kind === "file") return found;
      const id = this.#newFile();
      make(change.path, id, change.mode || 0o600);
      return id;
    };
    const moments = new Map<number, { label: string; files: readonly string[] }>();
    const seen = new Set<string>();
    let synced = 0;
    let written = 0;
    const moment = (when: "before" | "after", what: string, files: readonly string[]) => {
      const states = this.#statesAt(steps.length, pending).filter(({ names, kept }) => {
        const key = JSON.stringify([synced, names ? pending.names.length : -1, kept, kept.data === "none" ? 0 : written]);
        return !seen.has(key) && seen.add(key);
      });
      if (!states.length) return;
      this.#states.push(...states);
      moments.set(steps.length, { label: `losing power ${when} ${what}`, files });
    };

    for (const change of this.#replay.changes) {
      const files = change.op === "R" || change.op === "E" || change.op === "L" ? [change.path, change.second] : [change.path];
      const loses = change.op === "R" || change.op === "E" || change.op === "U";
      if (loses) moment("before", describeChange(change), files);
      switch (change.op) {
        case "C": case "D": {
          const id = change.op === "C" ? this.#newFile() : this.#add({ kind: "directory" });
          make(change.path, id, change.mode);
          break;
        }
        case "S": make(change.path, this.#add({ kind: "link", target: this.#inside(change.second, this.#replay.recorded) })); break;
        case "W": case "T": {
          const id = fileAt(change);
          written++;
          push({ kind: "data", id, change });
          if (change.durable) { synced++; push({ kind: "sync", id, data: true, names: false }); }
          break;
        }
        case "P": {
          // Data that was complete elsewhere arrives with its name, all or nothing.
          let id: Id;
          if (change.durable) {
            id = this.#newFile();
            this.#write(this.#stored(id), [change]);
            make(change.path, id, change.mode);
          } else {
            id = fileAt(change);
            written++;
            push({ kind: "data", id, change });
          }
          break;
        }
        case "M": {
          const id = now.ids.get(change.path);
          if (id !== undefined) name((names) => { names.modes.set(id, change.mode); });
          break;
        }
        case "R": name((names) => { move(names, change.path, change.second); }); break;
        case "E": name((names) => {
          move(names, change.path, "\0");
          move(names, change.second, change.path);
          move(names, "\0", change.second);
        }); break;
        case "L": {
          const id = now.ids.get(change.path);
          if (id !== undefined) make(change.second, id);
          break;
        }
        case "U": name((names) => { remove(names, change.path); }); break;
        case "F": case "A": {
          const id = change.op === "F" && change.path !== "/" ? now.ids.get(change.path) : undefined;
          const directory = change.path === "/" || (id !== undefined && this.#entries[id]!.kind === "directory");
          if (id === undefined && change.path !== "/") break; // a file the recording left out
          const step: Step = { kind: "sync", id, data: change.op === "A" || !directory, names: directory };
          const settles = (step.names && pending.names.length > 0) || (step.data && (id === undefined ? pending.data.size > 0 : pending.data.has(id)));
          if (!settles) break;
          moment("before", describeChange(change), files);
          synced++;
          push(step);
          break;
        }
      }
      if (loses) moment("after", describeChange(change), files);
    }
    moment("after", "the upgrade", []);
    return moments;
  }

  /**
   * The states worth testing at one moment:
   *
   * - nothing unsynced is on disk
   * - the names are and no data is: a file renamed into place is empty
   * - the data is and the names are not: a changed database without its new journal
   * - only one file's data is: a changed database whose journal is empty
   * - half of one file's writes are missing: a database that is half changed
   */
  #statesAt(at: number, pending: Pending): State[] {
    const files = [...pending.data];
    const states: State[] = [];
    if (pending.names.length) {
      states.push({ at, names: false, kept: { data: "none" } });
      if (files.length) states.push({ at, names: false, kept: { data: "all" } });
    }
    if (files.length) states.push({ at, names: true, kept: { data: "none" } });
    for (const [id, changes] of files) {
      if (files.length > 1) states.push({ at, names: true, kept: { data: "only", id } });
      if (changes.length > 1) states.push({ at, names: true, kept: { data: "first-lost", id } }, { at, names: true, kept: { data: "last-lost", id } });
    }
    return states;
  }

  #describe(moments: ReadonlyMap<number, { readonly label: string; readonly files: readonly string[] }>): CrashEvent[] {
    // The name a file had when its data was last written.
    const paths = new Map<Id, string>();
    let done = 0;
    return this.#states.map(({ at, names, kept }, index) => {
      for (; done < at; done++) {
        const step = this.#steps[done]!;
        if (step.kind === "data") paths.set(step.id, step.change.path);
      }
      const { label, files } = moments.get(at)!;
      const file = "id" in kept ? paths.get(kept.id)! : undefined;
      const data = {
        none: "no unsynced data", all: "all data", only: `only the unsynced data of ${file}`,
        "first-lost": `all data but the first unsynced writes to ${file}`, "last-lost": `all data but the last unsynced writes to ${file}`,
      }[kept.data];
      return {
        index, kind: "fs", inTransaction: false,
        label: stableLabel(`${label}, with ${data}${names ? "" : " and no unsynced names"} on disk`),
        files: [...files, ...(file ? [file] : [])].map(stableLabel),
      };
    });
  }

  // ---- making directories ----

  #write(path: string, changes: readonly Change[]): void {
    if (!changes.length) return;
    const fd = openSync(path, "r+");
    try { for (const change of changes) this.#replay.write(change, fd); } finally { closeSync(fd); }
  }

  #build(names: Names, kept: (id: Id) => readonly Change[], label: string): string {
    const root = this.#scratch.directory(label);
    const made = new Map<Id, string>();
    // Parents sort before what is in them.
    const paths = [...names.ids].sort(([a], [b]) => (a < b ? -1 : 1));
    for (const [name, id] of paths) {
      const path = join(root, name);
      const { kind, target } = this.#entries[id]!;
      const first = made.get(id);
      if (first !== undefined) linkSync(first, path);
      else if (kind === "directory") mkdirSync(path);
      else if (kind === "link") symlinkSync(target!.startsWith("\0") ? root + target!.slice(1) : target!, path);
      else {
        mkdirSync(dirname(path), { recursive: true });
        copyFileSync(this.#stored(id), path, constants.COPYFILE_FICLONE);
        this.#write(path, kept(id));
      }
      if (kind !== "directory") made.set(id, path);
    }
    for (const [name, id] of paths.reverse()) {
      const mode = names.modes.get(id);
      if (mode !== undefined && this.#entries[id]!.kind !== "link") chmodSync(join(root, name), mode);
    }
    return root;
  }
}
