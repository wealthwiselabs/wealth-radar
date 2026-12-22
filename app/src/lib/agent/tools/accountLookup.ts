import { accountDisplayName } from '@/lib/accountDisplay';
import type { AccountRow } from '@/lib/accounts';

const words = (s: string) => s.toLowerCase().replace(/['’]s\b/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Accounts the model means by `query`: an id, an exact name, or words from the
 * owner, institution, name or last four digits in any order ("chase checking").
 */
export function matchAccounts(query: string, accounts: AccountRow[]): AccountRow[] {
  const q = query.trim().toLowerCase();
  const byId = accounts.filter((a) => a.id.toLowerCase() === q);
  if (byId.length) return byId;
  const byName = accounts.filter((a) => a.name.toLowerCase() === q || accountDisplayName(a).toLowerCase() === q);
  if (byName.length) return byName;
  const wanted = words(q);
  if (wanted.length === 0) return [];
  return accounts.filter((a) => {
    const own = words([a.owner, a.institution, a.name, a.mask ?? ''].join(' '));
    return wanted.every((w) => own.some((o) => o.startsWith(w)));
  });
}

const listed = (accounts: AccountRow[], all: AccountRow[]) =>
  accounts.map((a) => `- ${accountDisplayName(a, all)} (id=${a.id})`).join('\n');

export function unknownAccount(query: string, accounts: AccountRow[]): string {
  return `No account matches "${query}". The accounts are:\n${listed(accounts, accounts)}`;
}

export function ambiguousAccount(query: string, matches: AccountRow[], accounts: AccountRow[]): string {
  return `"${query}" matches ${matches.length} accounts. Ask for one by id:\n${listed(matches, accounts)}`;
}
