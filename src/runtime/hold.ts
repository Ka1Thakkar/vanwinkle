/** Keeps a release that opened its database waiting until it is told to go on. */
export class Hold {
  readonly #ready = Promise.withResolvers<void>();
  readonly #go = Promise.withResolvers<void>();

  /** Settles once the release has the database open. Never, if it fails before that. */
  readonly ready = this.#ready.promise;
  readonly resumed = this.#go.promise;

  /** For the runtime: the database is open. */
  reached(): void { this.#ready.resolve(); }

  resume(): void { this.#go.resolve(); }
}

/** A timeout that does not run while the release waits. */
export function holdTimer(milliseconds: number, stop: () => void, hold?: Hold): () => void {
  let timer = setTimeout(stop, milliseconds);
  let over = false;
  void hold?.ready.then(async () => {
    clearTimeout(timer);
    await hold.resumed;
    if (!over) timer = setTimeout(stop, milliseconds);
  });
  return () => { over = true; clearTimeout(timer); };
}
