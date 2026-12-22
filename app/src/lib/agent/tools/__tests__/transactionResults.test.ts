import { describe, it, expect } from 'vitest';
import { makeTmpDb } from '@/test/tmpDb';
import { listTransactionsTool, searchTransactionsTool } from '@/lib/agent/tools/read';
import { addAccount, addTxn, type Db } from './seed';

function seed(db: Db) {
  addAccount(db, 'chk', { name: 'Checking', institution: 'Chase' });
  addAccount(db, 'amex', { name: 'Gold', institution: 'Amex', type: 'credit' });
  for (let i = 0; i < 80; i++) addTxn(db, 'chk', '2026-07-01', `COFFEE ${i}`, -5);
  addTxn(db, 'amex', '2026-06-10', 'COFFEE REFUND', 3);
}

describe('search_transactions', () => {
  it('says how many rows matched and totals all of them, not just the page', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await searchTransactionsTool.run({ query: 'coffee' }, { db });
    expect(content.split('\n').filter((l) => l.includes('id='))).toHaveLength(50);
    expect(content).toContain('81 matching transactions');
    expect(content).toContain('spending 397.00'); // 80 × 5, less the 3.00 card refund
    expect(content).toContain('31 more (use offset=50)');
  });

  it('pages with offset', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await searchTransactionsTool.run({ query: 'coffee', offset: 50 }, { db });
    expect(content.split('\n').filter((l) => l.includes('id='))).toHaveLength(31);
    expect(content).not.toContain('more (use offset');
  });

  it('shows and filters by account name', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await searchTransactionsTool.run({ query: 'coffee', account: 'amex' }, { db });
    expect(content).toContain('Amex · Gold');
    expect(content).toContain('1 matching transaction');
    expect(content).not.toContain('Checking');
  });

  it('names the valid accounts when the account is unknown', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const res = await searchTransactionsTool.run({ query: 'coffee', account: 'Wells' }, { db });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('No account matches "Wells"');
    expect(res.content).toContain('Chase Checking (id=chk)');
  });
});

describe('list_transactions', () => {
  it('totals every match and filters by account', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await listTransactionsTool.run({ account: 'chase checking', limit: 2 }, { db });
    expect(content).toContain('80 matching transactions');
    expect(content).toContain('spending 400.00');
  });

  it('includes the whole month when an end date is given as YYYY-MM', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await listTransactionsTool.run({ from: '2026-07', to: '2026-07' }, { db });
    expect(content).toContain('80 matching transactions');
  });

  it('rejects a date it cannot read instead of silently matching nothing', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const res = await listTransactionsTool.run({ from: 'last month' }, { db });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('YYYY-MM-DD');
  });
});
