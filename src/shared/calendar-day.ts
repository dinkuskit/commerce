/**
 * A real calendar day written YYYY-MM-DD, such as an expected ship date (google-backorder-ship-date-20261124).
 * "2027-02-31" is refused: the date it parses to is a different day.
 */
export const isCalendarDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !!new Date(value).toJSON()?.startsWith(value);
