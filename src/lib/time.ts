// Timestamps as the API and the database hold them: ISO 8601 in UTC, to the second (`2026-12-14T19:03:00Z`).

export function isoNow(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
