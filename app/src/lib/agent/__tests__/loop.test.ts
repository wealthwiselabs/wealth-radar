import { describe, it, expect } from 'vitest';
import { makeTmpDb } from '@/test/tmpDb';
import { runAgent } from '@/lib/agent/loop';
import type { LLMProvider, LLMEvent } from '@/lib/agent/providers/types';
import type { Tool } from '@/lib/agent/tools/types';

// Provider that emits scripted events on each successive call.
function scriptedProvider(scripts: LLMEvent[][]): LLMProvider {
  let i = 0;
  return {
    async *streamChat() {
      const script = scripts[i++] ?? [{ type: 'done', stopReason: 'end' }];
      for (const e of script) yield e;
    },
  };
}

const echoTool: Tool = {
  gate: 'none',
  spec: { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { v: { type: 'string' } } } },
  async run(input: { v: string }) { return { content: `echoed:${input.v}` }; },
};

const dangerTool: Tool = {
  gate: 'confirm',
  spec: { name: 'danger', description: 'danger', inputSchema: { type: 'object', properties: {} } },
  async run() { throw new Error('must not run without confirmation'); },
};

async function drain(iter: AsyncIterable<any>) { const out: any[] = []; for await (const e of iter) out.push(e); return out; }

describe('runAgent', () => {
  it('executes an ungated tool then continues to a final answer', async () => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([
      [{ type: 'tool_call', id: 't1', name: 'echo', input: { v: 'hi' } }, { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text', delta: 'done' }, { type: 'done', stopReason: 'end' }],
    ]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [echoTool], ctx: { db } }));
    expect(events).toContainEqual({ type: 'tool_start', name: 'echo' });
    expect(events).toContainEqual({ type: 'text', delta: 'done' });
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('emits a proposal (never runs) for a gated tool', async () => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([
      [{ type: 'tool_call', id: 't1', name: 'danger', input: {} }, { type: 'done', stopReason: 'tool_use' }],
    ]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [], tools: [dangerTool], ctx: { db } }));
    const proposal = events.find((e) => e.type === 'proposal');
    expect(proposal).toBeTruthy();
    expect(proposal.toolName).toBe('danger');
    expect(typeof proposal.token).toBe('string');
  });

  it('reports each completed tool turn so the caller can save it', async () => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([
      [{ type: 'text', delta: 'Checking.' }, { type: 'tool_call', id: 't1', name: 'echo', input: { v: 'hi' } }, { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text', delta: 'done' }, { type: 'done', stopReason: 'end' }],
    ]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [echoTool], ctx: { db } }));
    expect(events.filter((e) => e.type === 'tool_turn')).toEqual([{
      type: 'tool_turn',
      messages: [
        { role: 'assistant', text: 'Checking.', toolCalls: [{ id: 't1', name: 'echo', input: { v: 'hi' } }] },
        { role: 'tool', toolResult: { id: 't1', content: 'echoed:hi', isError: undefined } },
      ],
    }]);
  });

  it('leaves a call awaiting confirmation out of the completed tool turn', async () => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([[
      { type: 'tool_call', id: 't1', name: 'echo', input: { v: 'hi' } },
      { type: 'tool_call', id: 't2', name: 'danger', input: {} },
      { type: 'done', stopReason: 'tool_use' },
    ]]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [], tools: [echoTool, dangerTool], ctx: { db } }));
    const turn = events.find((e) => e.type === 'tool_turn');
    expect(turn.messages[0].toolCalls.map((c: any) => c.id)).toEqual(['t1']);
    expect(events.at(-1).type).toBe('proposal');
  });

  it('sends the raw assistant blocks back with the tool result', async () => {
    const { db } = makeTmpDb();
    const blocks = [{ type: 'thinking', thinking: 't', signature: 'S' }, { type: 'tool_use', id: 't1', name: 'echo', input: { v: 'hi' } }];
    const seen: any[] = [];
    const scripts: LLMEvent[][] = [
      [{ type: 'tool_call', id: 't1', name: 'echo', input: { v: 'hi' } }, { type: 'assistant_blocks', blocks }, { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text', delta: 'ok' }, { type: 'done', stopReason: 'end' }],
    ];
    const provider: LLMProvider = {
      async *streamChat(req) { seen.push([...req.messages]); for (const e of scripts[seen.length - 1]) yield e; },
    };
    await drain(runAgent({ provider, model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [echoTool], ctx: { db } }));
    expect(seen[1][1].rawBlocks).toEqual(blocks);
    expect(seen[1][2].toolResult.id).toBe('t1');
  });

  it('resumes a paused turn instead of ending on a half-finished answer', async () => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([
      [{ type: 'assistant_blocks', blocks: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }] }, { type: 'done', stopReason: 'pause' }],
      [{ type: 'text', delta: 'answer' }, { type: 'done', stopReason: 'end' }],
    ]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [], ctx: { db } }));
    expect(events).toContainEqual({ type: 'text', delta: 'answer' });
  });

  it.each([
    ['refusal', /declined/i],
    ['length', /cut off/i],
  ] as const)('tells the user when a turn ends early (%s)', async (stopReason, note) => {
    const { db } = makeTmpDb();
    const provider = scriptedProvider([[{ type: 'done', stopReason }]]);
    const events = await drain(runAgent({ provider, model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [], ctx: { db } }));
    expect(events.find((e) => e.type === 'text')?.delta).toMatch(note);
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('tells the user when it runs out of steps', async () => {
    const { db } = makeTmpDb();
    const step: LLMEvent[] = [{ type: 'tool_call', id: 't1', name: 'echo', input: { v: 'x' } }, { type: 'done', stopReason: 'tool_use' }];
    const events = await drain(runAgent({ provider: scriptedProvider([step, step]), model: 'm', system: '', messages: [{ role: 'user', text: 'go' }], tools: [echoTool], ctx: { db }, maxIterations: 2 }));
    expect(events.find((e) => e.type === 'text')?.delta).toMatch(/ran out of steps/i);
  });
});
