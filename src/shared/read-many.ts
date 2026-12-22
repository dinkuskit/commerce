/**
 * Reads these rows by ID, each once, at most 80 to a call. D1 takes 100 bound parameters in one statement and the
 * statement also binds the plugin and the collection, so one order's items or one batch of labels can name too many.
 */
export async function readMany<T>(read: (ids: string[]) => Promise<Map<string, T>>, ids: Iterable<string>): Promise<Map<string, T>> {
  const unique = [...new Set(ids)], found = new Map<string, T>();
  while (unique.length) for (const [id, row] of await read(unique.splice(0, 80))) found.set(id, row);
  return found;
}
