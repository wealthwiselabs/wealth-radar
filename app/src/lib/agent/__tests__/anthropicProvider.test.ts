import { describe, it, expect } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { createAnthropicProvider, toAnthropicMessages, type AnthropicLike } from '@/lib/agent/providers/anthropic';
import { collect } from '@/lib/agent/providers/types';

// Fake that mimics the raw-event stream shape the adapter consumes.
function fakeClient(rawEvents: any[]): AnthropicLike {
  return {
    messages: {
      stream(_params: unknown) {
        return {
          async *[Symbol.asyncIterator]() {
            for (const e of rawEvents) yield e;
          },
        };
      },
    },
  };
}

describe('AnthropicProvider', () => {
  it('normalizes text deltas and end_turn', async () => {
    const client = fakeClient([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    ]);
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    const events = await collect(
      provider.streamChat({ system: 's', messages: [{ role: 'user', text: 'hi' }], tools: [], model: 'claude-opus-5-6' }),
    );
    expect(events).toContainEqual({ type: 'text', delta: 'Hel' });
    expect(events).toContainEqual({ type: 'text', delta: 'lo' });
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end' });
  });

  it('normalizes a tool_use block into a tool_call event', async () => {
    const client = fakeClient([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'search_transactions' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"amazon"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ]);
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    const events = await collect(
      provider.streamChat({ system: 's', messages: [], tools: [], model: 'claude-opus-5-6' }),
    );
    expect(events).toContainEqual({ type: 'tool_call', id: 'tu_1', name: 'search_transactions', input: { q: 'amazon' } });
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'tool_use' });
  });

  it('requests adaptive thinking at high effort', async () => {
    let params: any;
    const client: AnthropicLike = {
      messages: {
        stream(p: unknown) {
          params = p;
          return { async *[Symbol.asyncIterator]() { yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } }; } };
        },
      },
    };
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    await collect(provider.streamChat({ system: 's', messages: [], tools: [], model: 'claude-opus-5-6' }));
    // display:'summarized' is required to actually STREAM reasoning — with the
    // default 'omitted' the API emits no thinking_delta events (empty blocks).
    expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(params.output_config).toEqual({ effort: 'high' });
  });

  // Claude needs the whole assistant turn back (reasoning + signature + server
  // tool blocks) to carry on from its own thinking after a tool result.
  it('emits the turn\'s raw blocks, in order, when the turn will continue', async () => {
    const client = fakeClient([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'need data' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":"cd rates"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] } },
      { type: 'content_block_stop', index: 2 },
      { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Checking.' } },
      { type: 'content_block_stop', index: 3 },
      { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'tu_1', name: 'net_worth', input: {} } },
      { type: 'content_block_stop', index: 4 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ]);
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    const events = await collect(provider.streamChat({ system: 's', messages: [], tools: [], model: 'claude-opus-5-6' }));
    const blocks = [
      { type: 'thinking', thinking: 'need data', signature: 'SIG' },
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'cd rates' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'tu_1', name: 'net_worth', input: {} },
    ];
    expect(events).toContainEqual({ type: 'assistant_blocks', blocks });
    // Only the client tool is surfaced for the loop to run.
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(1);
    // ...and the blocks go back to the API verbatim.
    expect(toAnthropicMessages([{ role: 'assistant', text: 'Checking.', rawBlocks: blocks }]))
      .toEqual([{ role: 'assistant', content: blocks }]);
  });

  it('reports pause_turn as a pause, not a finished answer', async () => {
    const client = fakeClient([{ type: 'message_delta', delta: { stop_reason: 'pause_turn' } }]);
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    const events = await collect(provider.streamChat({ system: 's', messages: [], tools: [], model: 'claude-opus-5-6' }));
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'pause' });
  });

  // Runs through the real SDK: it mutates each content_block in place as deltas
  // arrive and queues events ahead of us, so a naive copy double-counts deltas —
  // which would corrupt the signed thinking block. Fakes can't show that.
  it('rebuilds blocks exactly when the SDK has buffered the whole stream', async () => {
    const events = [
      { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'need ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'data' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Looking.' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: { url: 'u' } } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'net_worth', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const client = new Anthropic({
      apiKey: 'k',
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    }) as unknown as AnthropicLike;
    const provider = createAnthropicProvider({ apiKey: 'k', client });
    const out: any[] = [];
    for await (const e of provider.streamChat({ system: 's', messages: [{ role: 'user', text: 'hi' }], tools: [], model: 'claude-opus-5-6' })) {
      await new Promise((r) => setTimeout(r, 5)); // slow consumer
      out.push(e);
    }
    expect(out.find((e) => e.type === 'assistant_blocks').blocks).toEqual([
      { type: 'thinking', thinking: 'need data', signature: 'SIG' },
      { type: 'text', text: 'Looking.', citations: [{ url: 'u' }] },
      { type: 'tool_use', id: 'tu_1', name: 'net_worth', input: { a: 1 } },
    ]);
  });
});
