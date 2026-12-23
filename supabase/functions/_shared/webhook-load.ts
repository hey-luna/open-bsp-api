/**
 * Keeps successful lookups in worker memory for a short time and shares
 * in-flight ones, so a burst of webhooks does not repeat the same query.
 * Misses and errors are never kept.
 */
export class LookupCache<T> {
  #entries = new Map<string, { expires: number; value: Promise<T | null> }>();

  constructor(private ttlMs: number, private now: () => number = Date.now) {}

  get(key: string, load: () => Promise<T | null>): Promise<T | null> {
    const hit = this.#entries.get(key);
    if (hit && hit.expires > this.now()) return hit.value;

    const entry = { expires: this.now() + this.ttlMs, value: load() };
    this.#entries.set(key, entry);

    const drop = () => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    };
    entry.value.then((value) => {
      if (value === null) drop();
    }, drop);

    return entry.value;
  }

  clear(): void {
    this.#entries.clear();
  }
}

/**
 * Meta repeats the contact on every status event of a message. Refreshing it
 * once per message, on `sent`, is enough: later statuses carry the same data.
 */
export function includesSentStatus(statuses: { status: string }[]): boolean {
  return statuses.some(({ status }) => status === "sent");
}
