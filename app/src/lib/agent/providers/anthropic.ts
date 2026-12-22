import Anthropic from '@anthropic-ai/sdk';
import type { LLMProvider, LLMEvent, LLMRequest, AgentMessage, ToolSpec } from './types';

// Minimal surface we depend on — lets tests inject a fake.
export interface AnthropicLike {
  messages: { stream(params: unknown): AsyncIterable<any> };
}

// Anthropic requires tool_use / tool_result ids to match ^[a-zA-Z0-9_-]+$.
// Older histories persisted batch ids containing a '.', which 400s on every
// resend of that conversation. Normalize any illegal char to '_' at the provider
// boundary — applied identically to a tool_use id and its matching tool_result
// id, so the pair stays matched — which also heals already-stored bad ids.
const sanitizeToolId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

export function toAnthropicMessages(messages: AgentMessage[]) {
  const out: { role: 'user' | 'assistant'; content: unknown }[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: sanitizeToolId(m.toolResult!.id),
        content: m.toolResult!.content,
        is_error: m.toolResult!.isError,
      };
      // Anthropic requires ALL tool_results for a parallel-tool-use assistant
      // turn in a SINGLE user message. Merge consecutive `tool` rows into the
      // same user message rather than emitting one user message per result
      // (which would be non-alternating and 400).
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    if (m.role === 'assistant' && m.rawBlocks?.length) {
      out.push({ role: 'assistant', content: m.rawBlocks });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: unknown[] = [];
      if (m.text) blocks.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: sanitizeToolId(c.id), name: c.name, input: c.input });
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    // A plain user turn carrying vision content emits an ARRAY of blocks (text +
    // one image block each). Without images, keep the compact string form.
    if (m.role === 'user' && m.images?.length) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.text ?? '' },
          ...m.images.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mediaType, data: img.data },
          })),
        ],
      });
      continue;
    }
    out.push({ role: m.role as 'user' | 'assistant', content: m.text ?? '' });
  }
  return out;
}

function toAnthropicTools(tools: ToolSpec[]) {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

// Anthropic's server-side web search tool. This runs on Anthropic's side (not as
// a client tool the agent loop executes), so it only applies in this provider.
// Tool-type string bound to what the installed SDK supports (WebSearchTool20250305).
const WEB_SEARCH_TOOL = { type: 'web_search_20250305' as const, name: 'web_search' as const, max_uses: 5 };

/**
 * Our own copy of a block at its start. The SDK mutates `content_block` in place
 * as deltas arrive and may already have done so by the time we read the event, so
 * the streamed fields are reset rather than copied; otherwise deltas count twice.
 */
function openBlock(block: any): any {
  if (block.type === 'text') return { type: 'text', text: '' };
  if (block.type === 'thinking') return { type: 'thinking', thinking: '', signature: '' };
  return { ...block };
}

/** Fold a streamed delta into its block, rebuilding the block as the API holds it. */
function applyDelta(block: any, delta: any): void {
  if (delta?.type === 'text_delta') block.text = (block.text ?? '') + delta.text;
  else if (delta?.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking;
  else if (delta?.type === 'signature_delta') block.signature = delta.signature;
  else if (delta?.type === 'citations_delta') block.citations = [...(block.citations ?? []), delta.citation];
}

export function createAnthropicProvider(opts: { apiKey: string; client?: AnthropicLike; }): LLMProvider {
  const client: AnthropicLike = opts.client ?? (new Anthropic({ apiKey: opts.apiKey }) as unknown as AnthropicLike);
  return {
    async *streamChat(req: LLMRequest): AsyncIterable<LLMEvent> {
      const stream = client.messages.stream({
        model: req.model,
        // Thinking tokens count toward max_tokens, so keep this roomy or the
        // reasoning eats the answer's budget.
        max_tokens: 64000,
        // Adaptive thinking on the 5-series (the model decides when/how deeply to
        // think; effort 'high' sets the depth). `display: 'summarized'` is REQUIRED
        // to actually STREAM the reasoning: display defaults to 'omitted' on
        // the 5-series, and with 'omitted' the API emits NO thinking_delta events
        // (empty thinking blocks) — which is why the panel only showed typing dots.
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'high' },
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        // Client tools plus Anthropic's server-side web_search tool.
        tools: [...toAnthropicTools(req.tools), WEB_SEARCH_TOOL],
        messages: toAnthropicMessages(req.messages),
      });

      // Every content block by index, rebuilt from its deltas so the turn can be
      // sent back whole; `json` accumulates a tool call's streamed input.
      const blocks = new Map<number, { block: any; json: string }>();

      for await (const e of stream) {
        if (req.signal?.aborted) return;
        switch (e.type) {
          case 'content_block_start':
            if (e.content_block) blocks.set(e.index, { block: openBlock(e.content_block), json: '' });
            break;
          case 'content_block_delta': {
            const b = blocks.get(e.index);
            if (b) applyDelta(b.block, e.delta);
            if (e.delta?.type === 'text_delta') yield { type: 'text', delta: e.delta.text };
            else if (e.delta?.type === 'thinking_delta') yield { type: 'thinking', delta: e.delta.thinking };
            else if (e.delta?.type === 'input_json_delta' && b) b.json += e.delta.partial_json;
            break;
          }
          case 'content_block_stop': {
            const b = blocks.get(e.index);
            if (b?.json) b.block.input = JSON.parse(b.json);
            // Only client tools surface as a `tool_call`. Server-side ones
            // (web_search: `server_tool_use` / `web_search_tool_result`) already ran
            // on Anthropic's side; the loop must not try to execute them.
            if (b?.block.type === 'tool_use') {
              yield { type: 'tool_call', id: b.block.id, name: b.block.name, input: b.block.input ?? {} };
            }
            break;
          }
          case 'message_delta': {
            const reason = e.delta?.stop_reason;
            const stopReason = reason === 'tool_use' ? 'tool_use' : reason === 'pause_turn' ? 'pause' : reason === 'max_tokens' ? 'length' : reason === 'refusal' ? 'refusal' : 'end';
            if ((stopReason === 'tool_use' || stopReason === 'pause') && blocks.size > 0) {
              // The API rejects empty text blocks on the way back in.
              const turn = [...blocks.values()].map((b) => b.block).filter((b) => b.type !== 'text' || b.text);
              yield { type: 'assistant_blocks', blocks: turn };
            }
            yield { type: 'done', stopReason };
            break;
          }
        }
      }
    },
  };
}
