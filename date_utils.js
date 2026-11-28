/**
 * Date range for a calendar year.
 * For the current year, bounds `until` to `now` (year-to-date).
 */
export function getYearRange(year, now = new Date()) {
  const currentYear = now.getFullYear();
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new Error(`Invalid year: ${year}. Use a 4-digit year (e.g. 2026).`);
  }
  if (year > currentYear) {
    throw new Error(`Year ${year} is in the future (current year is ${currentYear}).`);
  }
  const since = new Date(year, 0, 1, 0, 0, 0, 0);
  const isCurrentYear = year === currentYear;
  const until = isCurrentYear
    ? now
    : new Date(year, 11, 31, 23, 59, 59, 999);
  const rangeLabel = isCurrentYear
    ? `Year ${year} (YTD: ${since.toLocaleDateString()} – ${until.toLocaleDateString()})`
    : `Year ${year} (${since.toLocaleDateString()} – ${until.toLocaleDateString()})`;
  return { since, until, rangeLabel, year, isCurrentYear };
}

/**
 * Parse a YYYY-MM-DD string as local start-of-day or end-of-day Date.
 */
export function parseIsoDateBoundary(dateStr, endOfDay = false) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new Error(`Invalid date "${dateStr}". Expected YYYY-MM-DD (e.g. 2026-01-01).`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${dateStr}".`);
  }
  return date;
}
