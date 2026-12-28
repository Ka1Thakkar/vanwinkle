import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

/**
 * Read-only git access. vanwinkle never checks out, fetches or writes in a
 * subject repository: everything goes through rev-parse, log, show and archive.
 */
/** Git hooks and wrappers export these, and they would point every command at the wrong repository. */
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|CEILING_DIRECTORIES)$/.test(name)));

function git(repo: string, args: readonly string[], input?: Buffer): Buffer {
  try {
    return execFileSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 30, input, env: environment, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(`git ${args[0]} failed in ${repo}: ${stderr || (error as Error).message}`);
  }
}

export function resolveCommit(repo: string, ref: string): string {
  try {
    return git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).toString().trim();
  } catch (error) {
    if (!isShallow(repo)) throw error;
    throw new Error(`${(error as Error).message}\n${repo} is a shallow clone, so older commits are missing. Fetch the full history (actions/checkout: fetch-depth: 0).`);
  }
}

function isShallow(repo: string): boolean {
  try {
    return git(repo, ["rev-parse", "--is-shallow-repository"]).toString().trim() === "true";
  } catch {
    return false;
  }
}

export interface CommitInfo {
  readonly commit: string;
  readonly date: string;
  readonly subject: string;
}

/** Commits on `ref` that changed `path`, oldest first. */
export function commitsTouching(repo: string, ref: string, path: string, firstParent: boolean): CommitInfo[] {
  const out = git(repo, [
    "log", "--reverse", "--format=%H%x09%cI%x09%s", ...(firstParent ? ["--first-parent"] : []),
    "--end-of-options", ref, "--", path,
  ]).toString();
  return out.split("\n").filter(Boolean).map((line) => {
    const [commit, date, ...subject] = line.split("\t");
    return { commit: commit!, date: date!, subject: subject.join("\t") };
  });
}

/** Commits with a tag that matches `pattern` (a glob, such as `v*`), oldest first, once each. */
export function taggedCommits(repo: string, pattern: string): (CommitInfo & { readonly tag: string })[] {
  const names = git(repo, ["for-each-ref", "--sort=creatordate", "--format=%(refname:lstrip=2)", `refs/tags/${pattern}`]).toString().split("\n").filter(Boolean);
  const found = new Map<string, CommitInfo & { readonly tag: string }>();
  for (const tag of names) {
    const info = commitInfo(repo, resolveCommit(repo, `refs/tags/${tag}`));
    if (!found.has(info.commit)) found.set(info.commit, { ...info, tag });
  }
  return [...found.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

export function commitInfo(repo: string, commit: string): CommitInfo {
  const [hash, date, ...subject] = git(repo, ["show", "-s", "--format=%H%x09%cI%x09%s", commit]).toString().trim().split("\t");
  return { commit: hash!, date: date!, subject: subject.join("\t") };
}

/** A file's contents at a commit, or undefined when it does not exist there. */
export function showFile(repo: string, commit: string, path: string): string | undefined {
  try {
    return git(repo, ["show", `${commit}:${path}`]).toString();
  } catch {
    return undefined;
  }
}

/** The files under `folder` at a commit, by path inside it and blob hash. */
export function showFolder(repo: string, commit: string, folder: string): { files: ReadonlyMap<string, string>; read(path: string): string | undefined } {
  const entries = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", folder]).toString().split("\0").filter(Boolean);
  const files = new Map(entries.map((entry) => {
    const [info, path] = [entry.slice(0, entry.indexOf("\t")), entry.slice(entry.indexOf("\t") + 1)];
    return [path.slice(folder.length + 1), info.split(" ")[2]!] as const;
  }));
  return { files, read: (path) => showFile(repo, commit, `${folder}/${path}`) };
}

/** Writes the tree of `commit` (optionally only `paths`) into an existing empty directory. */
export function archiveTree(repo: string, commit: string, directory: string, paths: readonly string[] = []): void {
  const tar = git(repo, ["archive", "--format=tar", commit, ...(paths.length ? ["--", ...paths] : [])]);
  execFileSync("tar", ["-x", "-f", "-", "-C", directory], { input: tar, stdio: ["pipe", "ignore", "pipe"] });
}

/** Applies a unified diff to a plain directory (not a repository). */
export function applyPatch(directory: string, patch: string): void {
  try {
    // The ceiling stops git from finding a repository above the directory,
    // where it would apply paths relative to that repository instead.
    execFileSync("git", ["apply", "--whitespace=nowarn", patch], {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(directory) },
    });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(`Patch ${patch} does not apply: ${stderr || (error as Error).message}`);
  }
}
