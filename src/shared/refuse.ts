/** A refusal in the shape of EmDash's route error, its code leading the words, which are all a sandbox passes on. */
export const refuse = (code: string, words: string, status: number) =>
  Object.assign(new Error(`${code}: ${words}`), { name: "PluginRouteError", code, status });
export function refuseRoute(code: string, words: string, status: number): never { throw refuse(code, words, status); }
