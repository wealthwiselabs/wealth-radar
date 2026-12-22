import { describe, it, expect } from 'vitest';
import { makeTmpDb } from '@/test/tmpDb';
import { commitSnapshot } from '@/lib/investments/snapshots';
import {
  getHoldingsBreakdownTool, getPortfolioTrendTool, listInvestmentTransactionsTool, queryInvestmentReturnsTool,
} from '@/lib/agent/tools/read';
import { addAccount, addInvestmentTxn, type Db } from './seed';

async function seed(db: Db) {
  addAccount(db, 'brk', { name: 'Brokerage', institution: 'Fidelity', accountClass: 'investment', type: 'investment' });
  addAccount(db, 'fund', { name: 'Money Fund', institution: 'Vanguard', accountClass: 'investment', type: 'investment', purpose: 'reserve' });
  for (const [accountId, a, b] of [['brk', 10000, 11000], ['fund', 5000, 5100]] as const) {
    await commitSnapshot({ accountId, asOf: '2026-06-30', source: 'manual', totalValue: a }, db);
    await commitSnapshot({ accountId, asOf: '2026-07-31', source: 'manual', totalValue: b }, db);
  }
}

describe('investment transaction signs', () => {
  it('shows money into the account as + and out as -, and says so', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    // Plaid's own sign: negative is cash arriving.
    addInvestmentTxn(db, 'brk', '2026-07-01', 'cash', 'contribution', -5000);
    addInvestmentTxn(db, 'brk', '2026-07-02', 'buy', 'buy', 4000);
    addInvestmentTxn(db, 'brk', '2026-07-03', 'cash', 'dividend', -12);
    const { content } = await listInvestmentTransactionsTool.run({}, { db });
    expect(content).toMatch(/contribution \+5,000\.00/);
    expect(content).toMatch(/buy -4,000\.00/);
    expect(content).toMatch(/dividend \+12\.00/);
    expect(content).toMatch(/\+ is cash into the account/);
  });

  it('shows a statement dividend as income although statements store it positive', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    addInvestmentTxn(db, 'brk', '2026-07-03', 'cash', 'dividend', 12, { plaidInvestmentTxnId: 'stmt:brk:x' });
    const { content } = await listInvestmentTransactionsTool.run({}, { db });
    expect(content).toMatch(/dividend \+12\.00/);
  });

  it('uses the same signs in the holdings breakdown', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    addInvestmentTxn(db, 'brk', '2026-07-01', 'cash', 'contribution', -5000);
    const { content } = await getHoldingsBreakdownTool.run({}, { db });
    expect(content).toMatch(/contribution \+5,000\.00/);
  });
});

describe('investment lookups by account name', () => {
  it('finds returns by name', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    const { content } = await queryInvestmentReturnsTool.run({ account: 'Brokerage' }, { db });
    expect(content).toContain('10.00%');
    expect(content).toContain('Fidelity Brokerage');
  });

  it("defaults to the account's own purpose", async () => {
    const { db } = makeTmpDb();
    await seed(db);
    const { content } = await queryInvestmentReturnsTool.run({ account: 'money fund' }, { db });
    expect(content).toContain('2.00%');
  });

  it('lists the accounts instead of claiming there is no data', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    const res = await queryInvestmentReturnsTool.run({ account: 'Robinhood' }, { db });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('Fidelity Brokerage (id=brk)');
  });

  it('narrows the holdings breakdown by name', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    const { content } = await getHoldingsBreakdownTool.run({ account: 'brokerage' }, { db });
    expect(content).toContain('Brokerage');
    expect(content).not.toContain('Money Fund');
  });

  it('lists the valid purposes when given an unknown one', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    for (const tool of [queryInvestmentReturnsTool, getPortfolioTrendTool]) {
      const res = await tool.run({ purpose: 'retirement' }, { db });
      expect(res.isError).toBe(true);
      expect(res.content).toContain('portfolio, reserve, insurance, education');
    }
  });

  it('says which dates have data when a return cannot be computed', async () => {
    const { db } = makeTmpDb();
    await seed(db);
    const { content } = await queryInvestmentReturnsTool.run({ from: '2025-01-01' }, { db });
    expect(content).toContain('Snapshots run from 2026-06-30 to 2026-07-31');
  });
});
