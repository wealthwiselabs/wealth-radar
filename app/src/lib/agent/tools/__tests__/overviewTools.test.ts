import { describe, it, expect } from 'vitest';
import { makeTmpDb } from '@/test/tmpDb';
import { balanceSnapshots, plaidItems } from '@/db/schema';
import { listAccountsTool, netWorthHistoryTool } from '@/lib/agent/tools/overview';
import { addAccount, addStatement, addTxn, type Db } from './seed';

const today = '2026-08-03';
const NOW = '2026-08-03T00:00:00.000Z';
let n = 0;
function addBalance(db: Db, accountId: string, asOf: string, balance: number) {
  db.insert(balanceSnapshots).values({
    id: `b${n++}`, accountId, asOf, month: asOf.slice(0, 7), balance, createdAt: NOW, modifiedAt: NOW,
  }).run();
}

describe('list_accounts', () => {
  it('lists id, kind, balance with its date, history and missing months', async () => {
    const { db } = makeTmpDb();
    addAccount(db, 'card', { name: 'Freedom', institution: 'Chase', owner: 'Alex', type: 'credit' });
    addTxn(db, 'card', '2026-05-15', 'A', -80);
    addTxn(db, 'card', '2026-07-15', 'B', -20);
    addStatement(db, 'card', '2026-05');
    addStatement(db, 'card', '2026-07');
    addBalance(db, 'card', '2026-07-31', 420);
    const { content } = await listAccountsTool.run({}, { db, today });
    expect(content).toContain('Alex Chase Freedom (id=card)');
    expect(content).toContain('owes 420.00 as of 2026-07-31');
    expect(content).toContain('2 transactions, 2026-05-15 to 2026-07-15');
    expect(content).toContain('no statement or sync for: 2026-06');
    expect(content).not.toMatch(/for:.*2026-08/); // the current month is not late yet
  });

  it('never reports a missing balance as zero, and shows closed accounts as closed', async () => {
    const { db } = makeTmpDb();
    addAccount(db, 'sav', { name: 'Savings', status: 'closed', closedAtMonth: '2026-03' });
    const { content } = await listAccountsTool.run({}, { db, today });
    expect(content).toContain('no balance recorded');
    expect(content).toContain('closed 2026-03');
    expect(content).toContain('no transactions');
  });

  it('shows when a linked account last synced and whether it needs a new login', async () => {
    const { db } = makeTmpDb();
    db.insert(plaidItems).values({
      id: 'item', plaidItemId: 'p', accessToken: 'SECRET', status: 'login_required',
      lastSyncedAt: '2026-07-20T10:00:00.000Z', createdAt: NOW, modifiedAt: NOW,
    }).run();
    addAccount(db, 'chk', { name: 'Checking', origin: 'plaid', plaidItemId: 'item' });
    const { content } = await listAccountsTool.run({}, { db, today });
    expect(content).toContain('last synced 2026-07-20');
    expect(content).toContain('connection problem: login_required');
    expect(content).not.toContain('SECRET');
  });

  it('says so when there are no accounts', async () => {
    const { db } = makeTmpDb();
    expect((await listAccountsTool.run({}, { db, today })).content).toBe('No accounts yet.');
  });
});

describe('net_worth_history', () => {
  function seed(db: Db) {
    addAccount(db, 'chk', { name: 'Checking' });
    addAccount(db, 'card', { name: 'Card', type: 'credit' });
    addAccount(db, 'home', { name: 'Home', accountClass: 'asset' });
    addBalance(db, 'chk', '2026-06-15', 1000);
    addBalance(db, 'chk', '2026-07-15', 1500);
    addBalance(db, 'chk', '2026-08-02', 1600);
    addBalance(db, 'card', '2026-06-15', 200);
    addBalance(db, 'home', '2026-07-01', 100000);
  }

  it('shows each month and today with the change, flagging items not yet valued', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await netWorthHistoryTool.run({}, { db, today });
    const line = (start: string) => content.split('\n').find((l) => l.startsWith(start))!;
    expect(line('2026-06-30')).toContain('net 800.00 (assets 1,000.00, liabilities 200.00)');
    expect(line('2026-06-30')).toContain('not counted, no value yet: Home');
    expect(line('2026-07-31')).toContain('net 101,300.00');
    expect(line('2026-07-31')).toContain('change +100,500.00');
    expect(line('2026-07-31')).toContain('includes newly tracked: Home');
    expect(line('2026-08-03')).toContain('net 101,400.00');
    expect(line('2026-08-03')).toContain('change +100.00');
  });

  it('respects the range and basis', async () => {
    const { db } = makeTmpDb();
    seed(db);
    const { content } = await netWorthHistoryTool.run({ from: '2026-07', to: '2026-07' }, { db, today });
    expect(content).toContain('2026-07-31');
    expect(content).not.toContain('2026-06-30');
    expect(content).not.toContain('2026-08-03');
    const res = await netWorthHistoryTool.run({ basis: 'weekly' }, { db, today });
    expect(res.isError).toBe(true);
  });

  it('says so when nothing has been valued', async () => {
    const { db } = makeTmpDb();
    expect((await netWorthHistoryTool.run({}, { db, today })).content).toMatch(/no balances/i);
  });
});
