/**
 * Shared request settings for the one-shot Claude calls outside the chat
 * assistant: statement import, transaction and security classification, rule
 * suggestions, and holdings/statement extraction. Spread into
 * `client.messages.create({ ...CLAUDE_TASK, ... })`.
 *
 * - Sonnet 5.6 always thinks, and thinking counts toward `max_tokens`, so the
 *   cap must leave room for it even when the answer is a few words. Keep it
 *   under 21,333: above that the SDK rejects a non-streaming request.
 * - These tasks are short and well specified, so `low` effort keeps them quick.
 *   Raise it here if extraction or classification quality slips.
 */
export const CLAUDE_TASK = {
  model: 'claude-sonnet-5-6',
  max_tokens: 16_000,
  output_config: { effort: 'low' },
};
