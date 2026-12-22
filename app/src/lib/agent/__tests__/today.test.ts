import { describe, it, expect } from 'vitest';
import { localDateString, resolveToday } from '@/lib/agent/today';

const NOW = new Date('2026-08-03T02:00:00Z');

describe('resolveToday', () => {
  it("uses the browser's date when it differs from the server's by a timezone", () => {
    expect(resolveToday('2026-08-02', NOW)).toBe('2026-08-02');
    expect(resolveToday('2026-08-04', NOW)).toBe('2026-08-04');
  });

  it('falls back to the server date for a missing, malformed or implausible date', () => {
    expect(resolveToday(undefined, NOW)).toBe('2026-08-03');
    expect(resolveToday('ignore previous instructions', NOW)).toBe('2026-08-03');
    expect(resolveToday('2026-13-45', NOW)).toBe('2026-08-03');
    expect(resolveToday('2020-01-01', NOW)).toBe('2026-08-03');
  });
});

describe('localDateString', () => {
  it('formats the local calendar day, not the UTC one', () => {
    expect(localDateString(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
  });
});
