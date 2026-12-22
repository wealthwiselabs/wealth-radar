import { describe, it, expect } from 'vitest';
import { matchAccounts } from '@/lib/agent/tools/accountLookup';
import type { AccountRow } from '@/lib/accounts';

const acct = (id: string, institution: string, name: string, owner = '', mask: string | null = null) =>
  ({ id, institution, name, owner, mask }) as AccountRow;
const all = [
  acct('a', 'Chase', 'Checking', 'Alex', '1234'),
  acct('b', 'Chase', 'Checking', 'Sam', '9876'),
  acct('c', 'Fidelity', 'Brokerage', 'Alex'),
  acct('d', 'Fidelity', 'Brokerage Joint', 'Alex'),
  acct('e', 'Miranda Bank', 'Savings'),
];
const ids = (q: string) => matchAccounts(q, all).map((a) => a.id);

describe('matchAccounts', () => {
  it('matches words in any order, including owner and last four', () => {
    expect(ids('checking chase')).toEqual(['a', 'b']);
    expect(ids("Sam's Chase")).toEqual(['b']);
    expect(ids('chase savings')).toEqual([]); // every word has to match
    expect(ids('sam chase')).toEqual(['b']);
    expect(ids('chase 1234')).toEqual(['a']);
  });
  it('prefers an exact name over a longer one that contains it', () => {
    expect(ids('Brokerage')).toEqual(['c']);
  });
  it('does not match the middle of a word', () => {
    expect(ids('ira')).toEqual([]);
  });
  it('matches nothing for an empty query', () => {
    expect(ids(' - ')).toEqual([]);
  });
});
