import { readTransactions } from '@/lib/storage';
import { sumExpenses, sumIncome } from '@/lib/spending';
import {
  loadAllocationContext,
  loadPortfolioContext,
  listReserveFlows,
  loadAccountBreakdown,
} from '@/lib/investments/read';
import {
  householdValueAt,
  allocationValueAt,
  buildAllocationWindowTree,
  earliestSnapshotDate,
  nodeTrendSeries,
  type AllocNode,
} from '@/lib/investments/allocation';
import { purposeReturnBetween } from '@/lib/investments/series';
import { PURPOSES, type Purpose } from '@/lib/investments/purpose';
import { accountDisplayName, transactionAccountLabel } from '@/lib/accountDisplay';
import { listAccounts, type AccountRow } from '@/lib/accounts';
import { schema } from '@/db/client';
import type { Transaction } from '@/types';
import { loadNetWorthContext } from '@/lib/netWorth/read';
import { isCountable, netWorthAt } from '@/lib/netWorth/rollup';
import { staleAccounts } from '@/lib/netWorth/staleness';
import { netWorthSide } from '@/lib/netWorth/side';
import { valuationAt } from '@/lib/netWorth/valuation';
import { ambiguousAccount, matchAccounts, unknownAccount } from './accountLookup';
import { describeRange, inRange, money, parseRange, signedMoney, todayOf, toolError, type DateRange } from './format';
import { listAccountsTool, netWorthHistoryTool } from './overview';
import { cashFlowTool, querySpendingTool } from './spending';
import type { Tool, ToolContext, ToolResult } from './types';

const NO_INVESTMENT_DATA = 'No investment data.';

/** Ascending list of distinct snapshot dates; [] when there are no snapshots. */
function snapshotDates(snapshots: { asOf: string }[]): string[] {
  return [...new Set(snapshots.map((s) => s.asOf))].sort();
}

// Note: readTransactions() already excludes superseded rows at the SQL level
// (WHERE supersededBy IS NULL) and the Transaction shape it returns has no
// supersededBy field to re-filter on, so there is nothing extra to do here.

interface TransactionFilters extends DateRange {
  account?: string;
  limit?: number;
  offset?: number;
}

const TRANSACTION_FILTER_SCHEMA = {
  from: { type: 'string', description: 'Inclusive start, YYYY-MM-DD or YYYY-MM' },
  to: { type: 'string', description: 'Inclusive end, YYYY-MM-DD or YYYY-MM' },
  account: { type: 'string', description: 'Account name, institution, owner, last four digits or id' },
  limit: { type: 'number', description: 'Page size (default 50, max 200)' },
  offset: { type: 'number', description: 'Rows to skip (default 0)' },
};

function pageOf(input: { limit?: number; offset?: number }) {
  return {
    limit: Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200),
    offset: Math.max(Math.trunc(input.offset ?? 0), 0),
  };
}

/** Filter, total and page transactions. Totals always cover every match, not just the page. */
async function transactionReport(
  input: TransactionFilters, matches: (t: Transaction) => boolean, db: ToolContext['db'],
): Promise<ToolResult> {
  const range = parseRange(input);
  if ('error' in range) return toolError(range.error);
  let accountIds: Set<string> | null = null;
  if (input.account?.trim()) {
    const accounts = await listAccounts(db);
    const found = matchAccounts(input.account, accounts);
    if (found.length === 0) return toolError(unknownAccount(input.account, accounts));
    accountIds = new Set(found.map((a) => a.id));
  }

  const { limit, offset } = pageOf(input);
  const all = (await readTransactions(db))
    .filter((t) => inRange(t.date, range) && (!accountIds || accountIds.has(t.accountId)) && matches(t));
  if (all.length === 0) return { content: 'No matching transactions.' };

  // Same rule as the Home page: only spending accounts count toward either total.
  const counted = all.filter((t) => t.accountClass === 'spending');
  const page = all.slice(offset, offset + limit).map((t) =>
    `${t.date} ${t.description} ${signedMoney(t.amount)} [${t.categoryId}/${t.subcategoryId}] ${transactionAccountLabel(t)} id=${t.id}`);
  const more = all.length - (offset + page.length);
  return {
    content: [
      `${all.length} matching transaction${all.length === 1 ? '' : 's'} (${describeRange(range)}). ` +
        `Totals across all of them: spending ${money(sumExpenses(counted))} net of refunds, income ${money(sumIncome(counted))}, ` +
        `sum of amounts ${signedMoney(all.reduce((sum, t) => sum + t.amount, 0))}. ` +
        'Transfers and non-spending accounts count as neither spending nor income.',
      ...page,
      ...(more > 0 ? [`… ${more} more (use offset=${offset + limit}).`] : []),
    ].join('\n'),
  };
}

export const searchTransactionsTool: Tool = {
  gate: 'none',
  spec: {
    name: 'search_transactions',
    description:
      "Search the user's transactions by a case-insensitive substring of the description, optionally " +
      'within a month, date range or account. Newest first, with paging. The first line gives the number ' +
      'of matches and totals for all of them, so there is no need to page just to add up amounts. ' +
      'Negative amounts are money out.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to match in the description' },
        month: { type: 'string', description: 'Optional YYYY-MM filter' },
        ...TRANSACTION_FILTER_SCHEMA,
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  async run(input: TransactionFilters & { query: string; month?: string }, { db }) {
    const q = (input.query ?? '').toLowerCase();
    return transactionReport(
      input,
      (t) => t.description.toLowerCase().includes(q) && (!input.month || t.date.slice(0, 7) === input.month),
      db,
    );
  },
};

export const investmentSummaryTool: Tool = {
  gate: 'none',
  spec: {
    name: 'investment_summary',
    description:
      'Summarize the investment portfolio: total household value at the latest snapshot, ' +
      'the top-level allocation breakdown, and the trailing portfolio return.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, { db }) {
    const ctx = await loadAllocationContext(db);
    const dates = snapshotDates(ctx.snapshots);
    if (dates.length === 0) return { content: NO_INVESTMENT_DATA };

    const latest = dates[dates.length - 1];
    const total = householdValueAt(ctx, latest);

    const lines: string[] = [];
    lines.push(
      total === null
        ? `Portfolio value as of ${latest}: unknown (a snapshot is missing complete holdings)`
        : `Portfolio value as of ${latest}: ${money(total)}`,
    );

    // Top-level allocation buckets are the path keys with no separator.
    const alloc = allocationValueAt(ctx, latest);
    const tops = [...alloc.entries()]
      .filter(([key]) => !key.includes('\t'))
      .sort((a, b) => b[1] - a[1]);
    if (tops.length) {
      lines.push('Allocation:');
      for (const [name, value] of tops) lines.push(`  ${name}: ${money(value)}`);
    }

    // Trailing return across the full snapshot window.
    const first = dates[0];
    const r = purposeReturnBetween(
      ctx.snapshots, ctx.accountPurposes, ctx.overrides, ctx.flows, 'portfolio', first, latest,
    );
    lines.push(
      r.kind === 'ok'
        ? `Trailing return ${first} to ${latest}: ${(r.value * 100).toFixed(2)}%`
        : `Trailing return ${first} to ${latest}: unavailable (${r.reason})`,
    );

    return { content: lines.join('\n') };
  },
};

const investmentAccounts = async (db: ToolContext['db']): Promise<AccountRow[]> =>
  (await listAccounts(db)).filter((a) => a.accountClass === 'investment');

const CASH_SIGN_NOTE = 'Amounts: + is cash into the account (contribution, dividend, sale), - is cash out (withdrawal, purchase, fee).';

/**
 * The user-facing direction of an investment row: + is cash into the account.
 * Stored amounts use Plaid's opposite sign, except a dividend read from a
 * statement, which is stored positive.
 */
function investmentCashAmounts(db: ToolContext['db']) {
  const statementDividends = new Set(
    db.select().from(schema.investmentTransactions).all()
      .filter((t) => t.plaidInvestmentTxnId.startsWith('stmt:') && t.subtype === 'dividend')
      .map((t) => t.id),
  );
  return (t: { id: string; amount: number }) => signedMoney(statementDividends.has(t.id) ? t.amount : -t.amount);
}

const investmentKind = (t: { type: string; subtype?: string | null }) =>
  t.subtype && t.subtype !== t.type ? `${t.type}/${t.subtype}` : t.type;

const invalidPurpose = (purpose: string) =>
  toolError(`Unknown purpose "${purpose}". Use one of: ${PURPOSES.join(', ')}.`);

export const listInvestmentTransactionsTool: Tool = {
  gate: 'none',
  spec: {
    name: 'list_investment_transactions',
    description:
      'List recent investment activity (contributions, withdrawals, buys, sells). ' +
      'Optionally filter by account (name or id), date range (from/to, YYYY-MM-DD), ' +
      'or type. Newest first, with paging: use limit (default 50, max 200) and offset to page.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Account name or id' },
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
        type: { type: 'string', description: 'Type or subtype filter (e.g. buy, sell, contribution, dividend)' },
        limit: { type: 'number', description: 'Page size (default 50, max 200)' },
        offset: { type: 'number', description: 'Rows to skip (default 0)' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { account?: string; from?: string; to?: string; type?: string; limit?: number; offset?: number }, { db }) {
    const ctx = await loadAllocationContext(db);
    if (ctx.exchanges.length === 0) return { content: NO_INVESTMENT_DATA };

    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const accounts = await investmentAccounts(db);
    const found = input.account?.trim() ? matchAccounts(input.account, accounts) : accounts;
    if (found.length === 0) return toolError(unknownAccount(input.account!, accounts));
    const ids = new Set(found.map((a) => a.id));
    const typeFilter = (input.type ?? '').toLowerCase();
    const { limit, offset } = pageOf(input);
    const cashAmount = investmentCashAmounts(db);

    const filtered = ctx.exchanges
      .filter((t) => ids.has(t.accountId) && inRange(t.date, range))
      .filter((t) => !typeFilter || t.type.toLowerCase() === typeFilter || t.subtype?.toLowerCase() === typeFilter)
      .sort((a, b) => b.date.localeCompare(a.date));

    const rows = filtered.slice(offset, offset + limit).map((t) => {
      const label = ctx.accountLabels.get(t.accountId) ?? t.accountId;
      const name = t.name ? ` ${t.name}` : '';
      return `${t.date} ${label} ${investmentKind(t)} ${cashAmount(t)}${name}`;
    });
    if (rows.length === 0) return { content: 'No matching investment transactions.' };

    const more = filtered.length - (offset + rows.length);
    const footer = more > 0 ? `\n… ${more} more (use offset=${offset + limit}).` : '';
    return { content: `${CASH_SIGN_NOTE}\n${rows.join('\n')}${footer}` };
  },
};

export const queryInvestmentReturnsTool: Tool = {
  gate: 'none',
  spec: {
    name: 'query_investment_returns',
    description:
      'Compute the day-weighted (Modified Dietz) return over a period. Optionally filter by ' +
      'date range (from/to, YYYY-MM-DD), purpose (portfolio, reserve, insurance, education), ' +
      'or one account (name or id). Defaults to the full snapshot window for the portfolio, or for the ' +
      "given account's own purpose.",
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
        purpose: { type: 'string', description: 'portfolio | reserve | insurance | education' },
        account: { type: 'string', description: 'Restrict to one account, by name or id' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { from?: string; to?: string; purpose?: string; account?: string }, { db }) {
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    if (input.purpose && !PURPOSES.includes(input.purpose as Purpose)) return invalidPurpose(input.purpose);
    const base = await loadPortfolioContext(db);
    let snapshots = base.snapshots;
    let flows = base.flows;
    let account: AccountRow | null = null;
    if (input.account?.trim()) {
      const accounts = await investmentAccounts(db);
      const found = matchAccounts(input.account, accounts);
      if (found.length === 0) return toolError(unknownAccount(input.account, accounts));
      if (found.length > 1) return toolError(ambiguousAccount(input.account, found, accounts));
      const { id } = (account = found[0]);
      snapshots = snapshots.filter((s) => s.accountId === id);
      flows = flows.filter((f) => f.accountId === id);
    }
    const scope = account ? ` for ${accountDisplayName(account)}` : '';
    const dates = snapshotDates(snapshots);
    if (dates.length === 0) return { content: account ? `No snapshots recorded${scope}.` : NO_INVESTMENT_DATA };

    const purpose = (input.purpose ?? account?.purpose ?? 'portfolio') as Purpose;
    const first = dates[0], last = dates[dates.length - 1];
    const from = range.from ?? first;
    const to = range.to ?? last;

    const r = purposeReturnBetween(
      snapshots, base.accountPurposes, base.overrides, flows, purpose, from, to,
    );
    return {
      content:
        r.kind === 'ok'
          ? `${purpose} return ${from} to ${to}${scope}: ${(r.value * 100).toFixed(2)}%`
          : `${purpose} return ${from} to ${to}${scope}: unavailable (${r.reason}). Snapshots run from ${first} to ${last}.`,
    };
  },
};

export const queryReserveTool: Tool = {
  gate: 'none',
  spec: {
    name: 'query_reserve',
    description:
      'Report the reserve (cash reserve) balance at the latest snapshot and list reserve ' +
      'cash flows over an optional date range (from/to, YYYY-MM-DD).',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { from?: string; to?: string }, { db }) {
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const from = range.from ?? '0000-01-01';
    const to = range.to ?? '9999-12-31';

    const ctx = await loadAllocationContext(db);
    const flows = await listReserveFlows(from, to, db);
    const dates = snapshotDates(ctx.snapshots);

    // Reserve balance carried forward to the latest snapshot date.
    const balance = dates.length ? householdValueAt(ctx, dates[dates.length - 1], ['reserve']) : null;

    if (balance === null && flows.length === 0) return { content: NO_INVESTMENT_DATA };

    const lines: string[] = [];
    lines.push(
      balance === null
        ? 'Reserve balance: unknown'
        : `Reserve balance as of ${dates[dates.length - 1]}: ${money(balance)}`,
    );
    if (flows.length) {
      lines.push(`Reserve flows (${describeRange(range)}):`);
      for (const f of flows) {
        const note = f.note ? ` ${f.note}` : '';
        lines.push(`  ${f.date} ${f.accountLabel} ${f.kind} ${money(f.amount)}${note}`);
      }
    } else {
      lines.push('No reserve flows in range.');
    }

    return { content: lines.join('\n') };
  },
};

function fmtReturn(r: { kind: 'ok'; value: number } | { kind: 'missing'; reason: string }): string {
  return r.kind === 'ok' ? `${(r.value * 100).toFixed(2)}%` : `n/a (${r.reason})`;
}

export const getHoldingsBreakdownTool: Tool = {
  gate: 'none',
  spec: {
    name: 'get_holdings_breakdown',
    description:
      'Show the per-account investment breakdown that appears in the Holdings table: each ' +
      "account's start/end value and return, its holdings (ticker, value, % of account, return), " +
      'and recent transactions. Optionally filter by account (name, id, or "all") and date range (from/to, YYYY-MM-DD).',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Account name or id, or "all" (default)' },
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { account?: string; from?: string; to?: string }, { db }) {
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const wanted = input.account?.trim() || 'all';
    let { breakdown } = await loadAccountBreakdown('all', range.from, range.to, db);
    if (wanted !== 'all') {
      const accounts = await investmentAccounts(db);
      const found = matchAccounts(wanted, accounts);
      if (found.length === 0) return toolError(unknownAccount(wanted, accounts));
      breakdown = breakdown.filter((b) => found.some((a) => a.id === b.accountId));
    }
    const cashAmount = investmentCashAmounts(db);
    if (breakdown.length === 0) return { content: NO_INVESTMENT_DATA };

    const lines: string[] = [];
    for (const acct of breakdown) {
      const end = acct.endValue === null ? 'unknown' : money(acct.endValue);
      lines.push(`${acct.accountName} [${acct.accountPurpose}] — value ${end} as of ${acct.endAsOf ?? 'n/a'}, return ${fmtReturn(acct.roi)}`);
      const hidden = acct.holdings.slice(15);
      for (const h of acct.holdings.slice(0, 15)) {
        const tick = h.ticker ?? h.name;
        lines.push(`  ${tick}: ${money(h.value)} (${(h.pct * 100).toFixed(1)}%) return ${fmtReturn(h.roi)}`);
      }
      if (hidden.length) lines.push(`  … ${hidden.length} smaller holdings totalling ${money(hidden.reduce((sum, h) => sum + h.value, 0))}`);
      if (acct.transactions.length) {
        lines.push(`  Recent transactions (${CASH_SIGN_NOTE}):`);
        for (const t of acct.transactions.slice(0, 15)) {
          const tick = t.ticker ? ` ${t.ticker}` : '';
          lines.push(`    ${t.date} ${investmentKind(t)}${tick} ${cashAmount(t)}`);
        }
        if (acct.transactions.length > 15) lines.push(`    … ${acct.transactions.length - 15} more (use list_investment_transactions)`);
      }
    }
    return { content: lines.join('\n') };
  },
};

function renderAllocNode(node: AllocNode, lines: string[]): void {
  const indent = '  '.repeat(node.depth);
  const bal = node.balance === null ? 'unknown' : money(node.balance);
  const pct = node.pctOfTotal === null ? '' : ` (${(node.pctOfTotal * 100).toFixed(1)}%)`;
  lines.push(`${indent}${node.label}: ${bal}${pct} return ${fmtReturn(node.roi)}`);
  for (const child of node.children) renderAllocNode(child, lines);
}

export const getAllocationBreakdownTool: Tool = {
  gate: 'none',
  spec: {
    name: 'get_allocation_breakdown',
    description:
      'Show the nested asset-allocation tree that appears in the Allocation panel: each bucket ' +
      'and sub-bucket with its balance, share of total, and return over a window (from/to, YYYY-MM-DD; ' +
      'defaults to the earliest snapshot through today).',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { from?: string; to?: string }, toolCtx) {
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    const ctx = await loadAllocationContext(toolCtx.db);
    if (ctx.snapshots.length === 0) return { content: NO_INVESTMENT_DATA };
    const today = todayOf(toolCtx);
    const from = range.from ?? earliestSnapshotDate(ctx, today);
    const to = range.to ?? today;
    const tree = buildAllocationWindowTree(ctx, from, to);
    const lines: string[] = [];
    renderAllocNode(tree, lines);
    return { content: lines.join('\n') };
  },
};

export const getPortfolioTrendTool: Tool = {
  gate: 'none',
  spec: {
    name: 'get_portfolio_trend',
    description:
      'Return the value/return time series behind the portfolio trend chart. Optionally target a ' +
      'purpose (portfolio | reserve | insurance | education) or an allocation node path (slash-delimited, ' +
      'e.g. "Stock/US"), choose basis (monthly | quarterly | yearly, default quarterly), a date range ' +
      '(from/to, YYYY-MM-DD), and metric (value | roi, default value).',
    inputSchema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', description: 'portfolio | reserve | insurance | education' },
        path: { type: 'string', description: 'Slash-delimited allocation node path' },
        basis: { type: 'string', description: 'monthly | quarterly | yearly' },
        from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD' },
        to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD' },
        metric: { type: 'string', description: 'value | roi' },
      },
      additionalProperties: false,
    },
  },
  async run(input: { purpose?: string; path?: string; basis?: string; from?: string; to?: string; metric?: string }, toolCtx) {
    const range = parseRange(input);
    if ('error' in range) return toolError(range.error);
    if (input.purpose && !PURPOSES.includes(input.purpose as Purpose)) return invalidPurpose(input.purpose);
    const ctx = await loadAllocationContext(toolCtx.db);
    if (ctx.snapshots.length === 0) return { content: NO_INVESTMENT_DATA };

    const today = todayOf(toolCtx);
    const basis = (['monthly', 'quarterly', 'yearly'].includes(input.basis ?? '') ? input.basis : 'quarterly') as 'monthly' | 'quarterly' | 'yearly';
    const path = input.path ? input.path.split('/').filter(Boolean) : [];
    const targets = (input.purpose ? [input.purpose] : ['portfolio']) as Purpose[];
    const from = range.from ?? earliestSnapshotDate(ctx, today);
    const to = range.to ?? today;
    const metric = input.metric === 'roi' ? 'roi' : 'value';

    const points = nodeTrendSeries(ctx, path, basis, from, to, targets).filter((p) => p.startDate <= today);
    if (points.length === 0) return { content: 'No trend data in range.' };

    const lines = points.map((p) => {
      if (metric === 'roi') {
        return `${p.label}: ${p.roi === null ? 'n/a' : `${(p.roi * 100).toFixed(2)}%`}`;
      }
      return `${p.label}: ${p.value === null ? 'unknown' : money(p.value)}`;
    });
    return { content: lines.join('\n') };
  },
};

export const listTransactionsTool: Tool = {
  gate: 'none',
  spec: {
    name: 'list_transactions',
    description:
      'List spending/income transactions (the Home transactions table), newest first, with paging. ' +
      'Optionally filter by date range, account, and category (case-insensitive substring of the category ' +
      'or subcategory id). The first line gives the number of matches and totals for all of them. ' +
      'Negative amounts are money out.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category/subcategory id substring' },
        ...TRANSACTION_FILTER_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  async run(input: TransactionFilters & { category?: string }, { db }) {
    const cat = (input.category ?? '').toLowerCase();
    return transactionReport(
      input,
      (t) => t.categoryId.toLowerCase().includes(cat) || t.subcategoryId.toLowerCase().includes(cat),
      db,
    );
  },
};

export async function readNetWorth(
  db?: Parameters<typeof loadNetWorthContext>[0],
  today = new Date().toISOString().slice(0, 10),
) {
  const ctx = await loadNetWorthContext(db);
  const totals = netWorthAt(ctx, today);
  return {
    net: totals.net,
    assets: totals.assets,
    liabilities: totals.liabilities,
    missing: totals.missing,
    // A row is listed exactly when it is counted: a closed account still counts
    // through the end of its closing month (isCountable, rollup.ts) — the same
    // rule the API route (route.ts) uses for the register. Filtering on status
    // alone would make the assistant disagree with the page for up to a month
    // after an item closes.
    rows: ctx.accounts
      .filter((a) => netWorthSide(a) !== 'excluded' && isCountable(a, today))
      .map((a) => ({ name: a.name, side: netWorthSide(a), value: valuationAt(ctx, a.id, today) })),
    stale: staleAccounts(ctx, today).map((s) => ({ name: s.name, lastAsOf: s.lastAsOf })),
  };
}

export const netWorthTool: Tool = {
  gate: 'none',
  spec: {
    name: 'net_worth',
    description:
      'Report current net worth: total assets, total liabilities, the net figure, every tracked ' +
      'item with its value, which items have no value recorded yet, and which are past their ' +
      'review date. Values carry forward from each item\'s most recent reading.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async run(_input, ctx) {
    const out = await readNetWorth(ctx.db, todayOf(ctx));
    const lines: string[] = [];
    lines.push(`Net worth: ${money(out.net)} (assets ${money(out.assets)}, liabilities ${money(out.liabilities)})`);
    if (out.missing.length) {
      lines.push(`Excluded (no value recorded): ${out.missing.join(', ')}`);
    }
    lines.push('Items:');
    for (const r of out.rows) {
      lines.push(`  ${r.name} [${r.side}]: ${r.value === null ? 'unknown' : money(r.value)}`);
    }
    if (out.stale.length) {
      lines.push('Past their review date:');
      for (const s of out.stale) {
        lines.push(`  ${s.name} (last valued ${s.lastAsOf ?? 'never'})`);
      }
    }
    return { content: lines.join('\n') };
  },
};

export const readTools: Tool[] = [
  searchTransactionsTool,
  querySpendingTool,
  cashFlowTool,
  listAccountsTool,
  investmentSummaryTool,
  listInvestmentTransactionsTool,
  queryInvestmentReturnsTool,
  queryReserveTool,
  getHoldingsBreakdownTool,
  getAllocationBreakdownTool,
  getPortfolioTrendTool,
  listTransactionsTool,
  netWorthTool,
  netWorthHistoryTool,
];
