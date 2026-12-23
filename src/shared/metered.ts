import type { PluginContext } from "emdash";

/** EmDash's sandbox ends a run at its 31st call to storage, settings, content or the log. */
export const RUN_CALLS = 30;

/**
 * The same context, whose calls stop with an error after this many. Work that may be long runs on one, so it stops where
 * Commerce can catch it and carry on in a later run, rather than where the sandbox ends the run.
 */
export function metered(ctx: PluginContext, calls = RUN_CALLS): PluginContext {
  // An empty stand-in, since a proxy may not answer differently for a frozen object's own members.
  const meter = <T extends object>(target: T): T => new Proxy({} as T, { get(_, name) {
    const value: unknown = Reflect.get(target, name, target);
    return typeof value !== "function" ? value : (...args: unknown[]) => {
      if (calls-- < 1) throw new Error("Out of calls");
      return value.apply(target, args);
    };
  } });
  const { storage, settings, content, log } = ctx;
  return { ...ctx, storage: new Proxy({} as typeof storage, { get: (_, name) => { const rows = Reflect.get(storage, name, storage); return rows && meter(rows); } }),
    settings: settings && meter(settings), content: content && meter(content), log: log && meter(log) };
}
