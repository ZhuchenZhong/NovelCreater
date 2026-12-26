import type { DatabaseSync } from 'node:sqlite';

export type BackupRow = Record<string, string | number | null>;

/** Array-shaped read-only SQL view. Only one row is retained while scanning.
 * Callers must not mutate it or materialize payload-heavy tables with map/filter.
 * Names originate in the application's fixed table allowlist, never the file.
 */
export function stageRows(db: DatabaseSync, tables: readonly string[]): Record<string, BackupRow[]> {
  return Object.fromEntries(tables.map(table => {
    const iterator = function* (): Generator<BackupRow> {
      for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) yield row as BackupRow;
    };
    const view = new Proxy([] as BackupRow[], {
      get(_target, property) {
        if (property === Symbol.iterator) return iterator;
        if (property === 'length') return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
        if (typeof property === 'string' && /^\d+$/.test(property))
          return db.prepare(`SELECT * FROM ${table} ORDER BY rowid LIMIT 1 OFFSET ?`).get(Number(property));
        if (property === 'map') return (fn: (row: BackupRow, index: number) => unknown) => { const output = []; let i = 0; for (const row of iterator()) output.push(fn(row, i++)); return output; };
        if (property === 'flatMap') return (fn: (row: BackupRow, index: number) => unknown[]) => { const output = []; let i = 0; for (const row of iterator()) output.push(...fn(row, i++)); return output; };
        if (property === 'filter') return (fn: (row: BackupRow, index: number) => boolean) => { const output = []; let i = 0; for (const row of iterator()) if (fn(row, i++)) output.push(row); return output; };
        if (property === 'some') return (fn: (row: BackupRow) => boolean) => { for (const row of iterator()) if (fn(row)) return true; return false; };
        if (property === 'every') return (fn: (row: BackupRow) => boolean) => { for (const row of iterator()) if (!fn(row)) return false; return true; };
        if (property === 'find') return (fn: (row: BackupRow) => boolean) => { for (const row of iterator()) if (fn(row)) return row; return undefined; };
        throw new Error(`Unsupported stage row operation: ${String(property)}`);
      },
      set() { throw new Error('Stage rows are read-only.'); },
    });
    return [table, view];
  }));
}

/** Bounded parsed-payload cache; metadata and ancestry may be retained separately. */
export class StageLookup<K extends string | number, V> {
  readonly #cache = new Map<K, V>();
  constructor(private readonly load: (key: K) => V | undefined, private readonly capacity = 4) {}
  get(key: K): V | undefined {
    if (this.#cache.has(key)) { const value = this.#cache.get(key)!; this.#cache.delete(key); this.#cache.set(key, value); return value; }
    const value = this.load(key);
    if (value !== undefined) { this.#cache.set(key, value); while (this.#cache.size > this.capacity) this.#cache.delete(this.#cache.keys().next().value!); }
    return value;
  }
  has(key: K): boolean { return this.get(key) !== undefined; }
}
