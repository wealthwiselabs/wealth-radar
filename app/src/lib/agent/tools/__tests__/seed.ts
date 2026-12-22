import { makeTmpDb } from '@/test/tmpDb';
import { accounts, investmentTransactions, statementImports, transactions } from '@/db/schema';

const NOW = '2026-08-03T00:00:00.000Z';
export type Db = ReturnType<typeof makeTmpDb>['db'];

let n = 0;

export function addAccount(db: Db, id: string, over: Partial<typeof accounts.$inferInsert> = {}) {
  db.insert(accounts).values({
    id, name: id, institution: 'Bank', accountClass: 'spending', type: 'depository',
    origin: 'manual', status: 'active', createdAt: NOW, modifiedAt: NOW, ...over,
  }).run();
}

export function addTxn(
  db: Db, accountId: string, date: string, description: string, amount: number,
  categoryId = 'food', subcategoryId = 'general',
) {
  const id = `t${n++}`;
  db.insert(transactions).values({
    id, accountId, date, month: date.slice(0, 7), description, amount, categoryId, subcategoryId,
    note: '', source: 'manual', fingerprint: id, createdAt: NOW, modifiedAt: NOW,
  }).run();
}

export function addStatement(db: Db, accountId: string, month: string) {
  db.insert(statementImports).values({ id: `s${n++}`, accountId, month, importedAt: NOW }).run();
}

export function addInvestmentTxn(
  db: Db, accountId: string, date: string, type: string, subtype: string | null, amount: number,
  over: Partial<typeof investmentTransactions.$inferInsert> = {},
) {
  const id = `i${n++}`;
  db.insert(investmentTransactions).values({
    id, accountId, plaidInvestmentTxnId: `p-${id}`, securityId: null, date, name: '', amount, type, subtype,
    createdAt: NOW, modifiedAt: NOW, ...over,
  }).run();
}
