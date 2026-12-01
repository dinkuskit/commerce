/** Headers for an authenticated request to a JSON service. */
export function authenticatedJsonHeaders(authorization: string): Record<string, string> {
  return { accept: "application/json", authorization, "content-type": "application/json" };
}

/** A request to a hosted service must not be cached or follow redirects. */
export const DIRECT = { cache: "no-store", redirect: "error" } as const;
