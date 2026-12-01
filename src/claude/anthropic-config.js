const GATEWAY_BASE_URL = 'https://servicetitanint.truefoundry.cloud/api/llm';
export const HAIKU_MODEL = 'integrationsbot-internal/chat-model-fast';
export const SONNET_MODEL = 'integrationsbot-internal/chat-model';

// Own variable names: a shell's ambient ANTHROPIC_BASE_URL/ANTHROPIC_MODEL
// would otherwise send the gateway token to another host.
function anthropicBaseUrl() {
  const configured = process.env.INTBOT_GATEWAY_URL?.trim();
  return (configured || GATEWAY_BASE_URL).replace(/\/$/, '');
}

export function messagesUrl() {
  return `${anthropicBaseUrl()}/v1/messages`;
}

export function answerModel() {
  return process.env.INTBOT_MODEL?.trim() || SONNET_MODEL;
}

export const EFFORT_VALUES = Object.freeze(['low', 'medium', 'high']);

// Thinking tokens count against max_tokens: at default effort a large prompt
// spent most of the budget thinking and cut the JSON answer off. Low effort
// leaves the room. The gateway rejects thinking disabled, so effort is the knob.
// `off` is the kill switch for a gateway or INTBOT_MODEL override that rejects these fields.
export function reasoningOptions(env = process.env) {
  const requested = env.INTBOT_EFFORT?.trim().toLowerCase();
  if (requested === 'off') return {};
  const effort = EFFORT_VALUES.includes(requested) ? requested : 'low';
  return { thinking: { type: 'adaptive' }, output_config: { effort } };
}

export function anthropicClientOptions() {
  return {
    apiKey: process.env.ANTHROPIC_API_KEY,
    baseURL: anthropicBaseUrl(),
    fetch: (...args) => globalThis.fetch(...args),
    // The pipeline owns retries inside a 60s cap. The SDK default of 2 would
    // spend that cap on backoff.
    maxRetries: 0,
  };
}
