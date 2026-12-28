interface Readable {
  get(id: string): Promise<unknown>;
  getMany?(ids: string[]): Promise<Map<string, unknown>>;
}

function missingIds(seen: ReadonlyMap<string, unknown>, ids: Iterable<string>): string[] {
  return [...new Set(ids)].filter(id => !seen.has(id));
}

export interface RememberedReads {
  /** The same storage, except each collection's get answers each id once per request. */
  readonly storage: Record<string, unknown>;
  /** Reads these ids in one getMany call, so later gets for them cost nothing. */
  prefetch(collection: string, ids: Iterable<string>): Promise<void>;
  /** Records rows already read, such as a query page, so get does not read them again. */
  seed(collection: string, rows: Iterable<{ id: string; data: unknown }>): void;
}

/**
 * Each storage call from a Registry plugin is one subrequest, and the sandbox allows only a few
 * per call (EmDash's default is 10, Template Store's 32). Shop reads look up the same records
 * many times per product, so a read-only request reads through this: ids it names up front come
 * from one getMany call, and every other id is read once. A failed getMany is ignored, so each
 * product keeps its own single-read failure handling.
 */
export function rememberReads(storage: Record<string, unknown>): RememberedReads {
  const reads = new Map<string, Map<string, Promise<unknown>>>(), wrapped = new Map<string, unknown>();
  const known = (name: string) => reads.get(name) ?? (reads.set(name, new Map()), reads.get(name)!);
  const view = new Proxy(storage, {
    get(target, name, receiver) {
      const collection = Reflect.get(target, name, receiver) as Readable | undefined;
      if (typeof name !== "string" || typeof collection?.get !== "function") return collection;
      let remembered = wrapped.get(name);
      if (!remembered) {
        const seen = known(name), versions = new Map<string, Promise<{ value: unknown; revision: string } | null>>();
        const forget = (id: string) => { seen.delete(id); versions.delete(id); };
        const get = (id: string) => seen.get(id) ?? (seen.set(id, collection.get(id)), seen.get(id)!);
        remembered = new Proxy(collection, {
          get(inner, key, innerReceiver) {
            if (key === "get") return get;
            const method = Reflect.get(inner, key, innerReceiver);
            if (typeof method !== "function") return method;
            if (key === "getMany") return async (ids: string[]) => {
              const missing = missingIds(seen, ids);
              if (missing.length) {
                const found = await method.call(inner, missing);
                for (const id of missing) seen.set(id, Promise.resolve(found.get(id) ?? null));
              }
              return new Map((await Promise.all(ids.map(async id => [id, await seen.get(id)] as const))).filter(([, v]) => v !== null));
            };
            if (key === "getVersioned") return (id: string) => {
              let r = versions.get(id);
              if (!r) {
                versions.set(id, r = method.call(inner, id));
                const v = r!.then(row => row?.value ?? null);
                v.catch(() => {});
                seen.set(id, v);
              }
              return r;
            };
            if (key === "compareAndSet") return async (id: string, revision: string | null, value: unknown) => {
              forget(id);
              const r = await method.call(inner, id, revision, value);
              if (r.applied) {
                seen.set(id, Promise.resolve(value));
                if (r.revision) versions.set(id, Promise.resolve({ value, revision: r.revision }));
              }
              return r;
            };
            if (key === "put" || key === "delete" || key === "compareAndDelete" || key === "updateIf")
              return async (id: string, ...args: unknown[]) => { forget(id); return method.call(inner, id, ...args); };
            return method.bind(inner);
          },
        });
        wrapped.set(name, remembered);
      }
      return remembered;
    },
  });
  return {
    storage: view,
    async prefetch(name, ids) {
      const collection = storage[name] as Readable | undefined, seen = known(name), wanted = missingIds(seen, ids);
      if (!wanted.length || typeof collection?.getMany !== "function") return;
      try {
        const found = await collection.getMany(wanted);
        for (const id of wanted) if (!seen.has(id)) seen.set(id, Promise.resolve(found.get(id) ?? null));
      } catch { /* single-read fallback */ }
    },
    seed(name, rows) {
      const seen = known(name);
      for (const row of rows) if (!seen.has(row.id)) seen.set(row.id, Promise.resolve(row.data));
    },
  };
}
