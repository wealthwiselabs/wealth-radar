import { randomUUID } from 'crypto';
import type { LLMProvider, AgentMessage } from './providers/types';
import type { Tool, ToolContext } from './tools/types';
import type { UIAffordance } from './ui';

export type LoopEvent =
  /** `notice`: written by the loop, not the model (see EARLY_STOP_NOTES). */
  | { type: 'text'; delta: string; notice?: true }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_start'; name: string }
  | { type: 'proposal'; token: string; toolName: string; input: unknown; affordance: UIAffordance }
  | { type: 'proposal_batch'; token: string; calls: { toolName: string; input: unknown }[]; affordance: UIAffordance }
  /** A finished tool step (assistant calls, then their results), for the caller to save. */
  | { type: 'tool_turn'; messages: AgentMessage[] }
  | { type: 'done' };

export interface RunAgentOpts {
  provider: LLMProvider;
  model: string;
  system: string;
  messages: AgentMessage[];
  tools: Tool[];
  ctx: ToolContext;
  maxIterations?: number;
  signal?: AbortSignal;
  /** Gated tools whose calls should run directly without a proposal, like gate:'none'. */
  grantedTools?: Set<string>;
}

// Shown when a turn ends without a finished answer. Otherwise the user gets a
// blank or half-written reply that looks complete.
const EARLY_STOP_NOTES: Record<string, string> = {
  refusal: 'The model declined to answer this request.',
  length: 'This answer was cut off because it hit the length limit.',
  steps: 'I ran out of steps before finishing, so this answer may be incomplete. Ask me to continue, or narrow the question.',
};
const earlyStop = (kind: string): LoopEvent => ({ type: 'text', notice: true, delta: `\n\n_${EARLY_STOP_NOTES[kind]}_` });

export async function* runAgent(opts: RunAgentOpts): AsyncIterable<LoopEvent> {
  const byName = new Map(opts.tools.map((t) => [t.spec.name, t]));
  const messages = [...opts.messages];
  const specs = opts.tools.map((t) => t.spec);
  const max = opts.maxIterations ?? 8;

  for (let iter = 0; iter < max; iter++) {
    let assistantText = '';
    const calls: { id: string; name: string; input: unknown }[] = [];
    let rawBlocks: unknown[] | undefined;
    let stop: string = 'end';

    for await (const e of opts.provider.streamChat({ system: opts.system, messages, tools: specs, model: opts.model, signal: opts.signal })) {
      if (e.type === 'text') { assistantText += e.delta; yield { type: 'text', delta: e.delta }; }
      else if (e.type === 'thinking') yield { type: 'thinking', delta: e.delta };
      else if (e.type === 'tool_call') calls.push({ id: e.id, name: e.name, input: e.input });
      else if (e.type === 'assistant_blocks') rawBlocks = e.blocks;
      else if (e.type === 'done') stop = e.stopReason;
    }

    // A server-side tool turn that paused: send it back untouched and it resumes.
    if (stop === 'pause' && rawBlocks) {
      messages.push({ role: 'assistant', text: assistantText || undefined, rawBlocks });
      continue;
    }

    if (stop !== 'tool_use' || calls.length === 0) {
      if (stop in EARLY_STOP_NOTES) yield earlyStop(stop);
      yield { type: 'done' };
      return;
    }

    // Record the assistant turn (text + tool calls) before results.
    messages.push({ role: 'assistant', text: assistantText || undefined, toolCalls: calls, rawBlocks });

    // Run non-gated (and granted) calls first; collect the rest as gated.
    const results: AgentMessage[] = [];
    const gated: { id: string; name: string; input: unknown; tool: Tool }[] = [];
    for (const call of calls) {
      const tool = byName.get(call.name);
      if (!tool) { results.push({ role: 'tool', toolResult: { id: call.id, content: `Unknown tool ${call.name}`, isError: true } }); continue; }
      const granted = opts.grantedTools?.has(tool.spec.name) ?? false;
      if (tool.gate !== 'none' && !granted) { gated.push({ ...call, tool }); continue; }
      // Non-gated, or gated-but-granted: run directly.
      yield { type: 'tool_start', name: call.name };
      try {
        const res = await tool.run(call.input, opts.ctx);
        results.push({ role: 'tool', toolResult: { id: call.id, content: res.content, isError: res.isError } });
      } catch (err) {
        results.push({ role: 'tool', toolResult: { id: call.id, content: `Error: ${String(err)}`, isError: true } });
      }
    }

    messages.push(...results);
    if (results.length > 0) {
      // Calls still awaiting confirmation are left out: they have no result yet,
      // and the caller records them with the proposal.
      const answered = calls.filter((c) => !gated.some((g) => g.id === c.id));
      yield { type: 'tool_turn', messages: [{ role: 'assistant', text: assistantText || undefined, toolCalls: answered }, ...results] };
    }

    if (gated.length === 1) {
      // Single gated call: stop and hand the decision to the user. Do NOT mutate.
      const call = gated[0];
      const token = randomUUID();
      const p = call.tool.preview
        ? await call.tool.preview(call.input, opts.ctx)
        : { title: `Confirm ${call.name}?`, diff: { summary: JSON.stringify(call.input) }, confirmLabel: 'Confirm' };
      yield {
        type: 'proposal',
        token,
        toolName: call.name,
        input: call.input,
        affordance: { kind: 'confirm', token, title: p.title, diff: p.diff, confirmLabel: p.confirmLabel },
      };
      return;
    }

    if (gated.length >= 2) {
      // Multiple gated calls: batch them into a single confirmation. Do NOT mutate.
      const token = randomUUID();
      const items: { summary: string }[] = [];
      for (const call of gated) {
        if (call.tool.preview) {
          const p = await call.tool.preview(call.input, opts.ctx);
          items.push({ summary: p.diff.summary });
        } else {
          items.push({ summary: `Confirm ${call.name}` });
        }
      }
      yield {
        type: 'proposal_batch',
        token,
        calls: gated.map((c) => ({ toolName: c.name, input: c.input })),
        affordance: { kind: 'confirm_batch', token, title: `Confirm ${gated.length} actions`, items, confirmLabel: 'Confirm all' },
      };
      return;
    }
  }
  yield earlyStop('steps');
  yield { type: 'done' };
}
