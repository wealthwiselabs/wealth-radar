import { accountDisplayName } from '@/lib/accountDisplay';
import { listAccounts, type AccountRow } from '@/lib/accounts';
import { heuristicPattern } from '@/lib/patternSuggest';
import {
  TRAILING_AVERAGE_MONTHS, expenseAmount, expenseCategoryId, sumExpenses, sumIncome, trailingMonthlyAverage,
} from '@/lib/spending';
import { readTransactions } from '@/lib/storage';
import type { Transaction } from '@/types';
import { matchAccounts, unknownAccount } from './accountLookup';
import { listSome, missingMonths } from './dataGaps';
import {
  describeRange, inRange, lastDayOfMonth, money, parseRange, percent, signedMoney, todayOf, toolError, type DateRange,
} from './format';
import type { Tool, ToolContext } from './types';

const monthOf = (t: Transaction) => t.date.slice(0, 7);

function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

/**
 * Transactions on spending accounts (the Home page's rule, so the two agree),
 * optionally narrowed to the accounts matching a name.
 */
async function loadSpending(account: string | undefined, db: ToolContext['db']) {
  const all = await listAccounts(db);
  const spending = all.filter((a) => a.accountClass === 'spending');
  const accounts = account?.trim() ? matchAccounts(account, spending) : spending;
  if (account?.trim() && accounts.length === 0) return { error: unknownAccount(account, spending) };
  const ids = new Set(accounts.map((a) => a.id));
  const txns = (await readTransactions(db)).filter((t) => ids.has(t.accountId));
  return { all, accounts, txns };
}

/**
 * Every month from the first with data through the end of the range, so a month
 * with nothing in it shows as zero. Months before any data are not zeros and are
 * left out.
 */
function monthsCovered(txns: Transaction[], range: DateRange, today: string): string[] {
  if (txns.length === 0) return [];
  const firstData = txns.reduce((min, t) => (monthOf(t) < min ? monthOf(t) : min), '9999-12');
  const start = range.from && range.from.slice(0, 7) > firstData ? range.from.slice(0, 7) : firstData;
  const end = range.to && range.to < today ? range.to.slice(0, 7) : today.slice(0, 7);
  const out: string[] = [];
  for (let m = start; m <= end; m = addMonths(m, 1)) out.push(m);
  return out;
}

/** Whole calendar months: over, and not clipped by the range. */
function isComplete(month: string, range: DateRange, today: string): boolean {
  return month < today.slice(0, 7) && inRange(`${month}-01`, range) && inRange(lastDayOfMonth(month), range);
}

const progressNote = (month: string, today: string) =>
  month === today.slice(0, 7) ? ` (month in progress, through ${today})` : '';

function gapsNote(ranges: DateRange[], loaded: { accounts: AccountRow[]; txns: Transaction[] }, today: string, db: ToolContext['db']): string[] {
  const ids = new Set(loaded.accounts.map((a) => a.id));
  const gaps = [...missingMonths(db, today, loaded.txns)]
    .filter(([id]) => ids.has(id))
    .map(([, g]) => ({ ...g, months: g.months.filter((m) => ranges.some((r) => inRange(`${m}-01`, r) || inRange(lastDayOfMonth(m), r))) }))
    .filter((g) => g.months.length > 0)
    .map((g) => `${g.display} (${listSome(g.months, 6)})`);
  return gaps.length ? [`Incomplete data, so these totals may be low. No statement or sync for: ${gaps.join('; ')}.`] : [];
}

function change(now: number, before: number): string {
  const diff = now - before;
  const pct = before > 0 ? `${diff > 0 ? '+' : ''}${percent(diff / before)}` : 'no % (nothing before)';
  return `was ${money(before)}, ${signedMoney(diff)}, ${pct}`;
}

const GROUPS = ['month', 'category', 'subcategory', 'merchant', 'account', 'owner'] as const;
type Group = (typeof GROUPS)[number];

function groupKey(group: Group, accounts: AccountRow[]): (t: Transaction) => string {
  const names = new Map(accounts.map((a) => [a.id, accountDisplayName(a, accounts)]));
  switch (group) {
    case 'month': return monthOf;
    case 'category': return expenseCategoryId;
    case 'subcategory': return (t) => `${expenseCategoryId(t)}/${t.subcategoryId}`;
    case 'merchant': return (t) => heuristicPattern(t.description) || t.description.toLowerCase();
    case 'account': return (t) => names.get(t.accountId) ?? t.accountId;
    case 'owner': return (t) => t.owner || 'unassigned';
  }
}

function totalsBy(txns: Transaction[], key: (t: Transaction) => string) {
  const out = new Map<string, { total: number; count: number }>();
  for (const t of txns) {
    const entry = out.get(key(t)) ?? { total: 0, count: 0 };
    entry.total += expenseAmount(t);
    entry.count += 1;
    out.set(key(t), entry);
  }
  return out;
}

export const querySpendingTool: Tool = {
  gate: 'none',
  spec: {
    name: 'query_spending',
    description:
      'Total spending over a period, broken down by month, category, subcategory, merchant, account or owner. ' +
      'Can compare two periods group by group. Use this for any "how much did I spend" question instead of ' +
      'adding up transactions. Spending is net of refunds and excludes transfers, card payments and investment ' +
      'accounts, matching the Home page. Merchants are grouped by a simplified description, so one merchant may ' +
      'occasionally appear under two names.',
    inputSchema: {
      type: 'object',
      properties: {
        group_by: { type: 'string', enum: [...GROUPS], description: 'Default month, or category when comparing' },
        from: { type: 'string', description: 'Inclusive start, YYYY-MM-DD or YYYY-MM' },
        to: { type: 'string', description: 'Inclusive end, YYYY-MM-DD or YYYY-MM' },
        compare_from: { type: 'string', description: 'Start of an earlier period to compare against (needs compare_to)' },
        compare_to: { type: 'string', description: 'End of the period to compare against' },
        category: { type: 'string', description: 'Only this category or subcategory id (substring)' },
        account: { type: 'string', description: 'Only this account: name, institution, owner, last four digits or id' },
        limit: { type: 'number', description: 'Most groups to list (default 40, max 200); not applied to months' },
      },
      additionalProperties: false,
    },
  },
  async run(input: {
    group_by?: string; from?: string; to?: string; compare_from?: string; compare_to?: string;
    category?: string; account?: string; limit?: number;
  }, ctx) {
    const today = todayOf(ctx);
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const comparing = Boolean(input.compare_from || input.compare_to);
    if (comparing && !(input.compare_from && input.compare_to)) return toolError('Give both compare_from and compare_to.');
    const before = parseRange({ from: input.compare_from, to: input.compare_to });
    if ('error' in before) return toolError(before.error);
    const group = (input.group_by ?? (comparing ? 'category' : 'month')) as Group;
    if (!GROUPS.includes(group)) return toolError(`Unknown group_by "${group}". Use one of: ${GROUPS.join(', ')}.`);
    if (comparing && group === 'month') return toolError('To compare two periods, group by something other than month.');

    const loaded = await loadSpending(input.account, ctx.db);
    if ('error' in loaded) return toolError(loaded.error!);
    const cat = (input.category ?? '').toLowerCase();
    const spend = loaded.txns.filter((t) => expenseAmount(t) !== 0
      && (expenseCategoryId(t).toLowerCase().includes(cat) || t.subcategoryId.toLowerCase().includes(cat)));
    const current = spend.filter((t) => inRange(t.date, range));
    const previous = comparing ? spend.filter((t) => inRange(t.date, before)) : [];
    const gaps = gapsNote(comparing ? [range, before] : [range], loaded, today, ctx.db);
    if (current.length === 0 && previous.length === 0) {
      return { content: ['No expenses recorded.', ...gaps].join('\n') };
    }

    const total = sumExpenses(current);
    const lines = [
      `Total spending ${describeRange(range)}: ${money(total)} (${current.length} transactions, net of refunds)`
        + (comparing ? `; ${change(total, sumExpenses(previous))} in ${describeRange(before)}` : ''),
    ];
    if (comparing && (!range.to || range.to >= today)) lines.push(`The later period is not over yet: data is through ${today}.`);

    const key = groupKey(group, loaded.all);
    const now = totalsBy(current, key);
    const then = totalsBy(previous, key);
    const none = { total: 0, count: 0 };

    if (group === 'month') {
      const months = monthsCovered(loaded.txns, range, today);
      const totals = months.map((month) => ({ month, total: now.get(month)?.total ?? 0 }));
      for (const m of totals) lines.push(`${m.month}: ${money(m.total)}${progressNote(m.month, today)}`);
      const avg = trailingMonthlyAverage(
        totals.filter((m) => isComplete(m.month, range, today)), today.slice(0, 7), TRAILING_AVERAGE_MONTHS,
      );
      if (avg) lines.push(`Average of the last ${avg.monthsUsed} complete months (${avg.from} to ${avg.to}): ${money(avg.average)}`);
      return { content: [...lines, ...gaps].join('\n') };
    }

    const size = (k: string) => Math.max(now.get(k)?.total ?? 0, then.get(k)?.total ?? 0);
    const keys = [...new Set([...now.keys(), ...then.keys()])].sort((a, b) => size(b) - size(a));
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 40), 1), 200);
    lines.push(`By ${group}, largest first:`);
    for (const k of keys.slice(0, limit)) {
      const g = now.get(k) ?? none;
      const share = total > 0 ? `${percent(g.total / total)}, ` : '';
      lines.push(`${k}: ${money(g.total)} (${share}${g.count} transactions)`
        + (comparing ? `; ${change(g.total, (then.get(k) ?? none).total)}` : ''));
    }
    const hidden = keys.slice(limit);
    if (hidden.length) {
      lines.push(`… ${hidden.length} more totalling ${money(hidden.reduce((sum, k) => sum + (now.get(k)?.total ?? 0), 0))}`);
    }
    return { content: [...lines, ...gaps].join('\n') };
  },
};

function flowLine(income: number, spending: number): string {
  const net = income - spending;
  return `income ${money(income)}, spending ${money(spending)}, net ${signedMoney(net)}, `
    + `savings rate ${income > 0 ? percent(net / income) : 'n/a'}`;
}

export const cashFlowTool: Tool = {
  gate: 'none',
  spec: {
    name: 'cash_flow',
    description:
      'Income, spending, net and savings rate for each month, with totals and monthly averages. Use for income, ' +
      'savings-rate and "am I saving enough" questions. Income is what reached the bank, after withholding and ' +
      'payroll deductions such as 401(k). Transfers, including moves into savings or investments, count as neither. ' +
      'Covers the last 12 months unless given a range.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start, YYYY-MM-DD or YYYY-MM' },
        to: { type: 'string', description: 'Inclusive end, YYYY-MM-DD or YYYY-MM' },
        account: { type: 'string', description: 'Only this account: name, institution, owner, last four digits or id' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { from?: string; to?: string; account?: string }, ctx) {
    const today = todayOf(ctx);
    const parsed = parseRange(input);
    if ('error' in parsed) return toolError(parsed.error);
    const to = parsed.to ?? today;
    const range = { from: parsed.from ?? `${addMonths(to.slice(0, 7), -11)}-01`, to };

    const loaded = await loadSpending(input.account, ctx.db);
    if ('error' in loaded) return toolError(loaded.error!);
    const txns = loaded.txns.filter((t) => inRange(t.date, range));
    const gaps = gapsNote([range], loaded, today, ctx.db);
    if (txns.length === 0) return { content: [`No income or spending recorded ${describeRange(range)}.`, ...gaps].join('\n') };

    const months = monthsCovered(loaded.txns, range, today).map((month) => {
      const own = txns.filter((t) => monthOf(t) === month);
      return { month, income: sumIncome(own), spending: sumExpenses(own) };
    });
    const lines = [`Cash flow ${describeRange(range)}:`];
    for (const m of months) lines.push(`${m.month}: ${flowLine(m.income, m.spending)}${progressNote(m.month, today)}`);
    lines.push(`Total: ${flowLine(sumIncome(txns), sumExpenses(txns))}`);
    const complete = months.filter((m) => isComplete(m.month, range, today));
    if (complete.length > 0) {
      const mean = (pick: (m: (typeof months)[number]) => number) => complete.reduce((s, m) => s + pick(m), 0) / complete.length;
      lines.push(`Average per complete month (${complete.length} months): ${flowLine(mean((m) => m.income), mean((m) => m.spending))}`);
    }
    return { content: [...lines, ...gaps].join('\n') };
  },
};
