import { schema } from '@/db/client';
import { accountDisplayName } from '@/lib/accountDisplay';
import { listAccounts } from '@/lib/accounts';
import type { AllocationBasis } from '@/lib/investments/periods';
import { loadNetWorthContext } from '@/lib/netWorth/read';
import { isCountable, netWorthAt, netWorthSeries, type NetWorthTotals } from '@/lib/netWorth/rollup';
import { netWorthSide } from '@/lib/netWorth/side';
import { readingAt, valuationAt } from '@/lib/netWorth/valuation';
import { readTransactions } from '@/lib/storage';
import { listSome, missingMonths } from './dataGaps';
import { money, parseRange, signedMoney, todayOf, toolError } from './format';
import type { Tool } from './types';

export const listAccountsTool: Tool = {
  gate: 'none',
  spec: {
    name: 'list_accounts',
    description:
      'List every account with its id, kind, owner, latest balance and its date, how far its transactions go ' +
      'back, when it last synced, and any months with no statement or sync. Use it to look up an account, or ' +
      'to check whether the data is recent and complete enough to answer a question.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, ctx) {
    const { db } = ctx;
    const today = todayOf(ctx);
    const accounts = await listAccounts(db);
    if (accounts.length === 0) return { content: 'No accounts yet.' };

    const netWorth = await loadNetWorthContext(db);
    const txns = await readTransactions(db);
    const gaps = missingMonths(db, today, txns);
    const items = new Map(db.select().from(schema.plaidItems).all().map((i) => [i.id, i]));
    const history = new Map<string, { first: string; last: string; count: number }>();
    for (const t of txns) {
      const h = history.get(t.accountId);
      if (!h) history.set(t.accountId, { first: t.date, last: t.date, count: 1 });
      else {
        if (t.date < h.first) h.first = t.date;
        if (t.date > h.last) h.last = t.date;
        h.count += 1;
      }
    }

    const isClosed = (a: (typeof accounts)[number]) => a.status === 'closed';
    const lines = accounts
      .map((a) => ({ a, name: accountDisplayName(a, accounts) }))
      .sort((x, y) => Number(isClosed(x.a)) - Number(isClosed(y.a)) || x.name.localeCompare(y.name))
      .map(({ a, name }) => {
        const kind = [a.accountClass, a.subtype || a.type, a.accountClass === 'investment' ? `${a.purpose} money` : '']
          .filter((s) => s && s !== 'unknown').join(', ');
        const reading = readingAt(netWorth, a.id, today);
        const h = history.get(a.id);
        const item = a.plaidItemId ? items.get(a.plaidItemId) : undefined;
        const gap = gaps.get(a.id);
        return [
          `${name} (id=${a.id}) [${kind}]`,
          isClosed(a) ? `closed ${a.closedAtMonth ?? ''}`.trim() : '',
          reading
            ? `${netWorthSide(a) === 'liability' ? 'owes' : 'balance'} ${money(reading.value)} as of ${reading.asOf}`
            : 'no balance recorded',
          h ? `${h.count} transactions, ${h.first} to ${h.last}` : 'no transactions',
          item ? `last synced ${item.lastSyncedAt?.slice(0, 10) ?? 'never'}` : 'not linked to a bank feed',
          item && item.status !== 'healthy' ? `connection problem: ${item.status}` : '',
          gap ? `no statement or sync for: ${listSome(gap.months, 12)}` : '',
        ].filter(Boolean).join('; ');
      });
    return { content: lines.join('\n') };
  },
};

const BASES: AllocationBasis[] = ['monthly', 'quarterly', 'yearly'];

export const netWorthHistoryTool: Tool = {
  gate: 'none',
  spec: {
    name: 'net_worth_history',
    description:
      'Net worth over time: assets, liabilities, net and the change at each month, quarter or year end, plus ' +
      'today. Balances carry forward until the next reading. Lines say when an item had no value yet or was ' +
      'newly tracked; a jump caused by that is not a real gain or loss.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start, YYYY-MM-DD or YYYY-MM (default: first balance)' },
        to: { type: 'string', description: 'Inclusive end, YYYY-MM-DD or YYYY-MM (default: today)' },
        basis: { type: 'string', enum: BASES, description: 'Default monthly' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { from?: string; to?: string; basis?: string }, toolCtx) {
    const today = todayOf(toolCtx);
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const basis = (input.basis ?? 'monthly') as AllocationBasis;
    if (!BASES.includes(basis)) return toolError(`Unknown basis "${basis}". Use one of: ${BASES.join(', ')}.`);

    const ctx = await loadNetWorthContext(toolCtx.db);
    const earliest = [ctx.balances[0]?.asOf, ctx.investments[0]?.asOf].filter(Boolean).sort()[0];
    if (!earliest) return { content: 'No balances recorded yet.' };
    const from = range.from && range.from > earliest ? range.from : earliest;
    const to = range.to && range.to < today ? range.to : today;

    const points: { date: string; totals: NetWorthTotals }[] =
      netWorthSeries(ctx, from, to, basis).map((p) => ({ date: p.date, totals: p }));
    if (to === today && points[points.length - 1]?.date !== today) points.push({ date: today, totals: netWorthAt(ctx, today) });
    if (points.length === 0) return { content: `No ${basis} period ends between ${from} and ${to}. Balances start ${earliest}.` };

    const lines = points.map(({ date, totals }, i) => {
      const prev = points[i - 1]?.totals;
      const isValued = (name: string) => ctx.accounts.some((a) =>
        a.name === name && isCountable(a, date) && valuationAt(ctx, a.id, date) !== null);
      const added = prev ? prev.missing.filter((name) => !totals.missing.includes(name) && isValued(name)) : [];
      return [
        `${date}${date === today ? ' (today)' : ''}: net ${money(totals.net)} (assets ${money(totals.assets)}, liabilities ${money(totals.liabilities)})`,
        prev ? `change ${signedMoney(totals.net - prev.net)}` : '',
        added.length ? `includes newly tracked: ${listSome(added, 5)}` : '',
        totals.missing.length ? `not counted, no value yet: ${listSome(totals.missing, 5)}` : '',
      ].filter(Boolean).join('; ');
    });
    return { content: lines.join('\n') };
  },
};
