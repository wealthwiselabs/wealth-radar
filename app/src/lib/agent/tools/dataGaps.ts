import { computeCoverage } from '@/lib/coverage';
import type { Transaction } from '@/types';
import type { ToolContext } from './types';

const MONTHS_BACK = 60;

export function listSome(items: string[], max: number): string {
  const rest = items.length - max;
  return items.slice(0, max).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

/**
 * Months with neither a statement/sync nor any transaction, by account id. The
 * current month is left out: its statement is not due yet. A month that has
 * transactions is not called a gap even if its connection has since failed.
 */
export function missingMonths(db: ToolContext['db'], today: string, txns: Transaction[]): Map<string, { display: string; months: string[] }> {
  const seen = new Set(txns.map((t) => `${t.accountId}|${t.date.slice(0, 7)}`));
  const out = new Map<string, { display: string; months: string[] }>();
  for (const g of computeCoverage({ monthsBack: MONTHS_BACK, now: today }, db).gaps) {
    if (g.month >= today.slice(0, 7) || seen.has(`${g.accountId}|${g.month}`)) continue;
    const entry = out.get(g.accountId) ?? { display: g.display, months: [] };
    entry.months.push(g.month);
    out.set(g.accountId, entry);
  }
  return out;
}
