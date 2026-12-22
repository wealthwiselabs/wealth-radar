import { describe, it, expect, vi } from 'vitest';
import { sseEncode, streamLoopToSSE } from '@/app/api/agent/chat/sse';
import type { LoopEvent } from '@/lib/agent/loop';
import { localDateString } from '@/lib/agent/today';
import { makeTmpDb } from '@/test/tmpDb';
import type { LLMEvent, LLMProvider, LLMRequest } from '@/lib/agent/providers/types';

async function* loop(): AsyncIterable<LoopEvent> {
  yield { type: 'text', delta: 'hello' };
  yield { type: 'done' };
}

describe('SSE encoding', () => {
  it('encodes a loop event as an SSE data frame', () => {
    expect(sseEncode({ type: 'text', delta: 'x' })).toBe('data: {"type":"text","delta":"x"}\n\n');
  });
  it('streamLoopToSSE yields frames for each event', async () => {
    const frames: string[] = [];
    for await (const f of streamLoopToSSE(loop())) frames.push(f);
    expect(frames.join('')).toContain('"delta":"hello"');
    expect(frames.join('')).toContain('"type":"done"');
  });
});

// --- POST /api/agent/chat: viewContext.sections reach the system prompt ---
//
// Mirrors the mocking style of memoryRoute.test.ts (mock @/db/client to a
// tmp db) plus a mocked provider so we can capture the exact `system` string
// runAgent hands to the LLM, without touching a real API key or network.
const { db } = makeTmpDb();
vi.mock('@/db/client', async (orig) => {
  const actual = await orig<typeof import('@/db/client')>();
  return { ...actual, getDb: () => db };
});

let capturedSystem = '';
const requests: LLMRequest[] = [];
// Scripted replies, one per provider call; when empty the turn just ends.
const script: LLMEvent[][] = [];
vi.mock('@/lib/agent/providers', () => ({
  createProvider: (): LLMProvider => ({
    async *streamChat(req: LLMRequest) {
      capturedSystem = req.system;
      requests.push({ ...req, messages: [...req.messages] });
      for (const e of script.shift() ?? [{ type: 'done', stopReason: 'end' } as LLMEvent]) yield e;
    },
  }),
}));

describe('chat route: view context sections', () => {
  it('renders a sections snapshot into the <current_view> system-prompt note', async () => {
    capturedSystem = '';
    const { POST } = await import('@/app/api/agent/chat/route');
    const req = new Request('http://t/api/agent/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-agent-api-key': 'test-key' },
      body: JSON.stringify({
        message: 'what am I looking at?',
        viewContext: {
          route: '/investments', label: 'Investments', highlights: [],
          sections: [{
            id: 'investments.holdings', title: 'Holdings breakdown', summary: '2 accounts',
            detail: { tool: 'get_holdings_breakdown', args: { account: 'all' } },
          }],
        },
      }),
    }) as never;

    const res = await POST(req);
    // Drain the SSE stream so the loop (and its call into the mocked
    // provider, which captures `system`) actually runs to completion.
    const reader = res.body!.getReader();
    while (!(await reader.read()).done) { /* drain */ }

    expect(capturedSystem).toContain('Sections on screen');
    expect(capturedSystem).toContain('Holdings breakdown: 2 accounts [details: get_holdings_breakdown');
  });
});

async function chat(body: Record<string, unknown>): Promise<string> {
  const { POST } = await import('@/app/api/agent/chat/route');
  const res = await POST(new Request('http://t/api/agent/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-agent-api-key': 'test-key' },
    body: JSON.stringify(body),
  }) as never);
  return res.text();
}
const conversationIdIn = (sse: string) => /"conversationId":"([^"]+)"/.exec(sse)![1];

describe('chat route: date and saved tool results', () => {
  it("tells the model the user's local date", async () => {
    const today = localDateString(new Date());
    await chat({ message: 'hi', today });
    expect(capturedSystem).toContain(today);
  });

  it('gives a follow-up question the earlier tool results, without streaming them', async () => {
    script.push(
      [{ type: 'text', delta: 'Checking.' }, { type: 'tool_call', id: 'tu1', name: 'net_worth', input: {} }, { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text', delta: 'It is zero.' }, { type: 'done', stopReason: 'end' }],
    );
    const sse = await chat({ message: 'net worth?' });
    expect(sse).not.toContain('tool_turn');

    await chat({ message: 'and now?', conversationId: conversationIdIn(sse) });
    const sent = requests.at(-1)!.messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
    expect(sent[1]).toMatchObject({ text: 'Checking.', toolCalls: [{ id: 'tu1', name: 'net_worth' }] });
    expect(sent[2].toolResult!.content).toContain('Net worth:');
    expect(sent[3].text).toBe('It is zero.');
  });

  it('keeps read results when the same turn also asks for confirmation', async () => {
    script.push([
      { type: 'text', delta: 'Looking.' },
      { type: 'tool_call', id: 'tu1', name: 'net_worth', input: {} },
      { type: 'tool_call', id: 'tu2', name: 'merge_accounts', input: { targetId: 'a', sourceIds: ['b'] } },
      { type: 'done', stopReason: 'tool_use' },
    ]);
    const sse = await chat({ message: 'merge them' });
    await chat({ message: 'never mind', conversationId: conversationIdIn(sse) });
    const sent = requests.at(-1)!.messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'user']);
    // Every call is answered by the very next message, or the API rejects the history.
    expect(sent[1].toolCalls!.map((c) => c.id)).toEqual([sent[2].toolResult!.id]);
    expect(sent[3].toolCalls!.map((c) => c.id)).toEqual([sent[4].toolResult!.id]);
  });
});
