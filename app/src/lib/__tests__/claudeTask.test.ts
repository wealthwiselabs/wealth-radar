import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { makeTmpDb } from '@/test/tmpDb';
import * as schema from '@/db/schema';

// Every one-shot Claude call outside the chat assistant. Sonnet 5.6 always
// thinks and thinking counts toward max_tokens, so a small cap that was fine on
// an older model would return no answer at all.
const createMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class { messages = { create: createMock }; },
}));

const { db } = makeTmpDb();
vi.mock('@/db/client', async (orig) => {
  const actual = await orig<typeof import('@/db/client')>();
  return { ...actual, getDb: () => db };
});

import { POST as classifyStatement } from '@/app/api/classify/route';
import { classifyTransactions } from '@/lib/classify';
import { suggestPattern } from '@/lib/patternSuggest';
import { classifyUntaggedSecurities } from '@/lib/investments/classifySecurities';
import { parseHoldingsPaste } from '@/lib/investments/parsePaste';
import { extractStatement } from '@/lib/investments/statementExtract';

/** A reply shaped like Sonnet 5.6's: an empty thinking block, then the answer. */
const reply = (text: string) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text }],
});

beforeEach(() => { createMock.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

function expectTaskRequest() {
  expect(createMock).toHaveBeenCalledTimes(1);
  const params = createMock.mock.calls[0][0];
  expect(params.model).toBe('claude-sonnet-5-6');
  expect(params.output_config).toEqual({ effort: 'low' });
  expect(params.max_tokens).toBeGreaterThanOrEqual(16_000);
  // Above this the SDK refuses a non-streaming request before sending it.
  expect(params.max_tokens).toBeLessThanOrEqual(21_333);
}

describe('one-shot Claude tasks', () => {
  it('statement import classifies with the task model', async () => {
    createMock.mockResolvedValue(reply(JSON.stringify({ bank: 'Demo Bank', account: 'Checking', mask: null, transactions: [] })));
    const res = await classifyStatement(new NextRequest('http://localhost/api/classify', {
      method: 'POST',
      headers: { 'x-anthropic-api-key': 'k' },
      body: JSON.stringify({ pdfText: 'statement', fileName: 'demo.pdf' }),
    }));
    expect(res.status).toBe(200);
    expect((await res.json()).bank).toBe('Demo Bank');
    expectTaskRequest();
  });

  it('synced transactions classify with the task model', async () => {
    createMock.mockResolvedValue(reply('[{"index":0,"categoryId":"shopping","subcategoryId":"general"}]'));
    const out = await classifyTransactions([{ description: 'TARGET 00012', amount: -30 }], { db, apiKey: 'k' });
    expect(out[0]).toEqual({ categoryId: 'shopping', subcategoryId: 'general' });
    expectTaskRequest();
  });

  it('rule suggestions use the task model', async () => {
    createMock.mockResolvedValue(reply('temu.com'));
    expect(await suggestPattern('AplPay TEMU.COM 519079 SANTA MONICA CA', { apiKey: 'k' })).toBe('temu.com');
    expectTaskRequest();
  });

  it('securities classify with the task model', async () => {
    db.insert(schema.securities).values({
      id: 'sec-1', ticker: 'DEMO', name: 'Demo Bond Fund', kind: 'etf', tagSource: 'plaid',
      createdAt: '2026-01-01', modifiedAt: '2026-01-01',
    } as typeof schema.securities.$inferInsert).run();
    createMock.mockResolvedValue(reply('[{"id":"sec-1","assetType":"bond","region":null,"cap":null,"style":null,"sector":null}]'));
    expect(await classifyUntaggedSecurities(db, { apiKey: 'k' })).toEqual({ classified: 1, failed: false });
    expectTaskRequest();
  });

  it('pasted holdings parse with the task model', async () => {
    createMock.mockResolvedValue(reply('{"holdings":[{"ticker":"DEMO","name":"Demo","quantity":1,"value":10}],"detectedTotal":10}'));
    const out = await parseHoldingsPaste('DEMO 1 $10', { apiKey: 'k' });
    expect(out.holdings).toHaveLength(1);
    expectTaskRequest();
  });

  it('investment statements extract with the task model', async () => {
    createMock.mockResolvedValue(reply('[{"institution":"Demo"}]'));
    const client = { messages: { create: createMock } } as unknown as Parameters<typeof extractStatement>[0];
    expect(await extractStatement(client, 'statement')).toEqual([{ institution: 'Demo' }]);
    expectTaskRequest();
  });
});
