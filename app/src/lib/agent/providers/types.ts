export type AgentRole = 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: AgentRole;
  /** Plain text for user/assistant turns. */
  text?: string;
  /** Assistant tool calls it wants executed. */
  toolCalls?: { id: string; name: string; input: unknown }[];
  /**
   * The provider's own content blocks for an assistant turn, replayed verbatim
   * in place of `text`/`toolCalls` while a tool loop is in progress. Carries the
   * signed thinking blocks Claude needs to continue its own reasoning. In-memory
   * only: thinking blocks are bound to an unchanged system prompt and tool list,
   * and the system prompt changes between user turns.
   */
  rawBlocks?: unknown[];
  /** For role:'tool' — result of a prior call. */
  toolResult?: { id: string; content: string; isError?: boolean };
  /**
   * Vision content attached to a user turn for THIS request only (not persisted).
   * `data` is raw base64 with no `data:` prefix. Anthropic provider only.
   */
  images?: { mediaType: string; data: string }[];
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema (object)
}

export type LLMEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  /** Raw blocks of a turn that will be continued; precedes its `done`. */
  | { type: 'assistant_blocks'; blocks: unknown[] }
  /** `pause`: a server-side tool turn to resume by sending it back as-is. */
  | { type: 'done'; stopReason: 'end' | 'tool_use' | 'pause' | 'length' | 'refusal' };

export interface LLMRequest {
  system: string;
  messages: AgentMessage[];
  tools: ToolSpec[];
  model: string;
  signal?: AbortSignal;
}

export interface LLMProvider {
  streamChat(req: LLMRequest): AsyncIterable<LLMEvent>;
}

export async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of iter) out.push(x);
  return out;
}
