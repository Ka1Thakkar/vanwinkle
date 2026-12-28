/** Leftover files that the config expects, and whether the app really removes them later. */
import { describe, fileNames, open, steadyName, type CheckName, type Context } from "./context.ts";
import type { Problem } from "./problems.ts";
import type { UpgradeSubject } from "./subjects.ts";

interface Expected {
  readonly pattern: string;
  readonly matches: RegExp;
  readonly reason: string;
  readonly goneAfterMinutes?: number;
}

const expected = (context: Context): Expected[] => Object.entries(context.loaded.config.expect?.leftovers ?? {})
  .map(([pattern, value]) => ({ pattern, matches: matcher(pattern), ...(typeof value === "string" ? { reason: value } : value) }));

/** `*` stands for anything within one name; random ids are written as they are in findings. */
function matcher(pattern: string): RegExp {
  const parts = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join("[^/]*")}$`);
}

/** The names that `expect.leftovers` does not cover. */
export function undeclared(context: Context, names: readonly string[]): string[] {
  const entries = expected(context);
  return names.filter((name) => !entries.some((entry) => entry.matches.test(steadyName(context, name))));
}

/**
 * Of the files left behind in `directory`, those the config does not expect.
 * For the others that the app is said to remove later, the target opens the
 * database again with its clock moved ahead, and they have to be gone. That
 * changes `directory`, so this comes after everything else that looks at it.
 */
export async function unexpectedLeftovers(
  context: Context, check: CheckName, fixture: UpgradeSubject, directory: string, names: readonly string[],
  { added, fail }: { /** The files `directory` has and a normal upgrade does not. */ readonly added: () => string[]; readonly fail: (message: string, problem?: Problem) => void },
): Promise<string[]> {
  const { target } = context.loaded;
  const entries = expected(context)
    .filter((entry) => names.some((name) => entry.matches.test(steadyName(context, name))))
    .sort((a, b) => (a.goneAfterMinutes ?? 0) - (b.goneAfterMinutes ?? 0));
  for (const { pattern, matches, reason, goneAfterMinutes } of entries) {
    context.leftoversSeen.add(pattern);
    // Once, however many crash points leave it.
    const note = (what: string) => {
      const message = `${pattern} ${what} (${reason})`;
      if (!context.notes.some((one) => one.check === check && one.fixture === fixture.id && one.message === message)) context.notes.push({ check, fixture: fixture.id, message });
    };
    if (goneAfterMinutes === undefined) {
      note("is left behind, as expected");
      continue;
    }
    const later = await open(context, target, directory, { laterMs: goneAfterMinutes * 60_000 });
    if (later.result.status !== "ok") {
      fail(`with the clock ${goneAfterMinutes} minutes ahead, ${target.id} cannot open the database: ${describe(later, fixture.private)}`);
      continue;
    }
    const still = added().filter((name) => matches.test(steadyName(context, name)));
    if (still.length) fail(`files left behind are still there when ${target.id} opens the database ${goneAfterMinutes} minutes later, though expect.leftovers says they go: ${fileNames(context, still, fixture.private)}`, "files-stay");
    else note(`is left behind, and gone ${goneAfterMinutes} minutes later`);
  }
  return undeclared(context, names);
}

/** Entries of `expect.leftovers` that no file matched, which may be out of date. */
export function unusedLeftovers(context: Context): string[] {
  return expected(context).map(({ pattern }) => pattern).filter((pattern) => !context.leftoversSeen.has(pattern));
}
