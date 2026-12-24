/**
 * Turns a probe's output into plain JSON values, so two outputs compare by
 * everything they hold. JSON alone writes a Map or a Set as `{}`, which would
 * make any two of them equal. Follows JSON otherwise: `toJSON` is used, and
 * object keys that hold undefined or a function are left out.
 */
export function plainValue(value: unknown, name = "the probe"): unknown {
  const parents = new Set<object>();
  const convert = (item: unknown): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : String(item);
    if (typeof item === "bigint") return item.toString();
    if (typeof item !== "object") return undefined;
    if (parents.has(item)) throw new Error(`${name} returned a value that contains itself`);
    parents.add(item);
    try {
      if (ArrayBuffer.isView(item)) return { bytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64") };
      if (item instanceof ArrayBuffer) return { bytes: Buffer.from(item).toString("base64") };
      if (item instanceof Map) return { Map: sorted([...item].map(([key, entry]) => [convert(key) ?? null, convert(entry) ?? null])) };
      if (item instanceof Set) return { Set: sorted([...item].map((entry) => convert(entry) ?? null)) };
      if (typeof (item as { toJSON?: unknown }).toJSON === "function") return convert((item as { toJSON(): unknown }).toJSON());
      if (Array.isArray(item)) return item.map((entry) => convert(entry) ?? null);
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item)) {
        const converted = convert(entry);
        if (converted !== undefined) Object.defineProperty(out, key, { value: converted, enumerable: true, writable: true, configurable: true });
      }
      const prototype = Object.getPrototypeOf(item);
      if (!Object.keys(out).length && prototype !== null && Object.getPrototypeOf(prototype) !== null) {
        throw new Error(`${name} returned a ${item.constructor?.name ?? "class instance"} with nothing to compare in it; return plain data`);
      }
      return out;
    } finally {
      parents.delete(item);
    }
  };
  const result = convert(value);
  if (result === undefined) throw new Error(`${name} returned nothing to compare (${typeof value})`);
  return result;
}

/** Maps and sets compare without their insertion order. */
function sorted(items: unknown[]): unknown[] {
  const key = (item: unknown) => JSON.stringify(item);
  return items.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
