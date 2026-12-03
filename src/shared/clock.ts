/** Checkout clocks and lease deadlines are seconds since the Unix epoch. */
export function epochSeconds(): number {
  return Date.now() / 1000;
}

export function wholeEpochSeconds(): number {
  return Math.floor(epochSeconds());
}

/** Server timestamps stored as UTC instants rather than display dates. */
export function utcTimestamp(): string {
  return new Date().toISOString();
}
