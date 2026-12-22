import { describe, it, expect } from 'vitest';
import { makeTmpDb } from '@/test/tmpDb';
import { cashFlowTool, querySpendingTool } from '@/lib/agent/tools/spending';
import { addAccount, addStatement, addTxn, type Db } from './seed';

const today = '2026-08-03';

function seed(db: Db) {
  addAccount(db, 'chk', { name: 'Checking', institution: 'Chase', owner: 'Alex' });
  addAccount(db, 'card', { name: 'Gold', institution: 'Amex', owner: 'Sam', type: 'credit' });
  addAccount(db, 'brk', { name: 'Brokerage', institution: 'Fidelity', accountClass: 'investment', type: 'investment' });
  for (const m of ['2026-06', '2026-07']) { addStatement(db, 'chk', m); addStatement(db, 'card', m); }
  addTxn(db, 'chk', '2026-06-01', 'PAYROLL', 5000, 'income', 'salary');
  addTxn(db, 'chk', '2026-07-01', 'PAYROLL', 5000, 'income', 'salary');
  addTxn(db, 'chk', '2026-06-05', 'RENT', -2000, 'housing', 'rent');
  addTxn(db, 'chk', '2026-07-05', 'RENT', -2000, 'housing', 'rent');
  addTxn(db, 'card', '2026-06-10', 'SAFEWAY #1234 SEATTLE WA', -100, 'food', 'groceries');
  addTxn(db, 'card', '2026-07-10', 'SAFEWAY #9876 SEATTLE WA', -250, 'food', 'groceries');
  addTxn(db, 'card', '2026-07-12', 'SAFEWAY #9876 SEATTLE WA', 50, 'food', 'groceries'); // refund
  addTxn(db, 'chk', '2026-07-20', 'AMEX PAYMENT', -300, 'transfer', 'card');
  addTxn(db, 'brk', '2026-07-21', 'ADVISORY FEE', -999, 'fees', 'other');
  addTxn(db, 'card', '2026-08-02', 'CAFE', -10, 'food', 'coffee');
}
const spend = async (input: object) => {
  const { db } = makeTmpDb();
  seed(db);
  return querySpendingTool.run(input, { db, today });
};

describe('query_spending', () => {
  it('breaks a period down by category, net of refunds, without transfers or investment accounts', async () => {
    const { content } = await spend({ group_by: 'category', from: '2026-07', to: '2026-07' });
    expect(content).toContain('Total spending 2026-07-01 to 2026-07-31: 2,200.00');
    expect(content).toMatch(/housing: 2,000\.00 \(90\.9%/);
    expect(content).toMatch(/food: 200\.00/);
    expect(content).not.toMatch(/fees|transfer:/);
  });

  it('compares two periods, group by group', async () => {
    const { content } = await spend({
      group_by: 'category', from: '2026-07', to: '2026-07', compare_from: '2026-06', compare_to: '2026-06',
    });
    expect(content).toContain('2,200.00');
    expect(content).toMatch(/food: 200\.00.*was 100\.00, \+100\.00, \+100\.0%/);
    expect(content).toMatch(/housing: 2,000\.00.*was 2,000\.00, \+0\.00, 0\.0%/);
  });

  it('rejects half a comparison', async () => {
    const res = await spend({ compare_from: '2026-06' });
    expect(res.isError).toBe(true);
  });

  it('groups store numbers of one merchant together', async () => {
    const { content } = await spend({ group_by: 'merchant' });
    expect(content).toMatch(/safeway: 300\.00/);
  });

  it('groups by account and by owner, and filters by category', async () => {
    expect((await spend({ group_by: 'account', category: 'food' })).content).toMatch(/Sam Amex Gold: 310\.00/);
    expect((await spend({ group_by: 'owner' })).content).toMatch(/Alex: 4,000\.00/);
  });

  it('filters by account name, and lists accounts for an unknown one', async () => {
    expect((await spend({ account: 'chase' })).content).toContain('4,000.00');
    const res = await spend({ account: 'nope' });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('Alex Chase Checking');
  });

  it('marks the current month as in progress and leaves it out of the average', async () => {
    const { content } = await spend({});
    expect(content).toMatch(/2026-08: 10\.00.*in progress/);
    expect(content).toContain('Average of the last 2 complete months (2026-06 to 2026-07): 2,150.00');
  });

  it('counts a month with no spending as zero in the average', async () => {
    const { db } = makeTmpDb();
    seed(db);
    addTxn(db, 'card', '2026-05-01', 'FLIGHT', -900, 'travel', 'flights');
    addTxn(db, 'card', '2026-07-01', 'HOTEL', -300, 'travel', 'hotels');
    const { content } = await querySpendingTool.run({ category: 'travel' }, { db, today });
    expect(content).toContain('2026-06: 0.00');
    expect(content).toContain('(2026-05 to 2026-07): 400.00');
  });

  it('says how much is hidden when there are more groups than the limit', async () => {
    const { content } = await spend({ group_by: 'category', limit: 1 });
    expect(content).toContain('… 1 more totalling 310.00');
  });

  it('warns when an account has no statement for a month in range', async () => {
    const { db } = makeTmpDb();
    seed(db);
    addAccount(db, 'old', { name: 'Freedom', institution: 'Chase', type: 'credit' });
    addTxn(db, 'old', '2026-05-15', 'SHOES', -80, 'shopping');
    addStatement(db, 'old', '2026-05');
    const { content } = await querySpendingTool.run({ from: '2026-07', to: '2026-07' }, { db, today });
    expect(content).toMatch(/Incomplete data.*Chase Freedom \(2026-07\)/);
    expect(content).not.toContain('2026-06');
  });

  it('does not warn when every account is covered', async () => {
    expect((await spend({ from: '2026-07', to: '2026-07' })).content).not.toContain('Incomplete data');
  });
});

describe('cash_flow', () => {
  it('reports income, spending, net and savings rate by month and overall', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await cashFlowTool.run({ from: '2026-06', to: '2026-07' }, { db, today });
    expect(content).toContain('2026-06: income 5,000.00, spending 2,100.00, net +2,900.00, savings rate 58.0%');
    expect(content).toContain('2026-07: income 5,000.00, spending 2,200.00, net +2,800.00, savings rate 56.0%');
    expect(content).toContain('Total: income 10,000.00, spending 4,300.00, net +5,700.00, savings rate 57.0%');
    expect(content).toContain('Average per complete month (2 months): income 5,000.00, spending 2,150.00');
  });

  it('covers the last 12 months by default and flags the current one', async () => {
    const { db } = makeTmpDb();
    seed(db);
    addTxn(db, 'chk', '2024-01-01', 'OLD', -7777, 'other');
    const { content } = await cashFlowTool.run({}, { db, today });
    expect(content).not.toContain('2024');
    expect(content).toMatch(/2026-08: income 0\.00.*savings rate n\/a.*in progress/);
  });

  it('filters to one account', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await cashFlowTool.run({ account: 'amex', from: '2026-07', to: '2026-07' }, { db, today });
    expect(content).toContain('income 0.00, spending 200.00, net -200.00');
  });

  it('says so when there is nothing in range', async () => {
    const { db } = makeTmpDb();
    expect((await cashFlowTool.run({}, { db, today })).content).toMatch(/no income or spending/i);
  });
});
