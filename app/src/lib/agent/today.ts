const DAY_MS = 86_400_000;

/** YYYY-MM-DD of the local calendar day. In the browser, that is the user's day. */
export function localDateString(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The date the assistant should treat as today: the browser's, since the server
 * may run in UTC. It goes into the system prompt, so anything that isn't a real
 * date within a timezone of the server's falls back to the server's date.
 */
export function resolveToday(clientDate: unknown, now: Date = new Date()): string {
  const serverDate = now.toISOString().slice(0, 10);
  if (typeof clientDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(clientDate)) return serverDate;
  const gap = Math.abs(Date.parse(clientDate) - Date.parse(serverDate));
  return gap <= DAY_MS ? clientDate : serverDate; // NaN fails the comparison too
}
