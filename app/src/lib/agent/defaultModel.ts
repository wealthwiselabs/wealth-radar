// The assistant's model when Settings doesn't override it. Browser-safe (no
// server imports): the Settings placeholder, the request headers, and the
// server-side fallback all read this, so they can't drift apart.
export const DEFAULT_AGENT_MODEL: Record<'anthropic' | 'openai', string> = {
  anthropic: 'claude-opus-5-6',
  openai: 'gpt-5.6',
};
