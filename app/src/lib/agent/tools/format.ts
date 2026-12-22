import type { ToolContext, ToolResult } from './types';

export function money(n: number): string {
  // `+ 0` turns -0 into 0, which would otherwise print as "-0.00".
  return (Math.round(n * 100) / 100 + 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Money with an explicit direction, for amounts whose sign carries the meaning. */
export function signedMoney(n: number): string {
  return `${n < 0 ? '-' : '+'}${money(Math.abs(n))}`;
}

export function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function toolError(content: string): ToolResult {
  return { content, isError: true };
}

export function todayOf(ctx: ToolContext): string {
  return ctx.today ?? new Date().toISOString().slice(0, 10);
}

export function lastDayOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export type DateRange = { from?: string; to?: string };

/**
 * Read a tool's from/to inputs. A bare YYYY-MM means that whole month: compared
 * as text, "2026-07" as an end date would silently drop all of July.
 */
export function parseRange(input: DateRange): DateRange | { error: string } {
  const out: DateRange = {};
  for (const key of ['from', 'to'] as const) {
    const raw = input[key]?.trim();
    if (!raw) continue;
    const isMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(raw);
    if (!isMonth && !(/^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw)))) {
      return { error: `Cannot read ${key} date "${raw}". Use YYYY-MM-DD or YYYY-MM.` };
    }
    out[key] = !isMonth ? raw : key === 'from' ? `${raw}-01` : lastDayOfMonth(raw);
  }
  if (out.from && out.to && out.from > out.to) {
    return { error: `The from date ${out.from} is after the to date ${out.to}.` };
  }
  return out;
}

export function inRange(date: string, range: DateRange): boolean {
  return (!range.from || date >= range.from) && (!range.to || date <= range.to);
}

export function describeRange(range: DateRange): string {
  if (range.from && range.to) return `${range.from} to ${range.to}`;
  if (range.from) return `since ${range.from}`;
  if (range.to) return `up to ${range.to}`;
  return 'all dates';
}
