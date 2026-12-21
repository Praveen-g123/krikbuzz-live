// Thin client for any OpenAI-compatible /chat/completions endpoint
// (Groq, Gemini's OpenAI-compat layer, OpenRouter, Bedrock gateways, local Ollama...).
//
// Reliability rules, because this sits next to a live feed:
//   - hard timeout per call
//   - max concurrent calls (a burst cannot pile up behind a slow provider)
//   - circuit breaker: after repeated failures we stop calling for a while, so a
//     provider outage costs the fans nothing but template-quality text.

export class LlmUnavailable extends Error {}

export function createLlm(config, { log, fetchImpl = globalThis.fetch, maxInflight = 4 } = {}) {
  const stats = { enabled: !!config, calls: 0, ok: 0, errors: 0, skipped: 0, inflight: 0, circuitOpenUntil: 0 };
  let consecutiveFailures = 0;

  async function request(body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify(body),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @returns {Promise<string>} the assistant message text
   * @throws {LlmUnavailable} when disabled, busy, or the circuit is open
   */
  async function chat({ system, user, json = false, maxTokens = 200, temperature = 0.2, timeoutMs }) {
    if (!config) throw new LlmUnavailable('disabled');
    if (Date.now() < stats.circuitOpenUntil) {
      stats.skipped += 1;
      throw new LlmUnavailable('circuit_open');
    }
    if (stats.inflight >= maxInflight) {
      stats.skipped += 1;
      throw new LlmUnavailable('busy');
    }
    stats.inflight += 1;
    stats.calls += 1;
    const budget = timeoutMs ?? config.timeoutMs;
    const base = {
      model: config.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature,
      max_tokens: maxTokens,
    };
    try {
      let res = await request(json ? { ...base, response_format: { type: 'json_object' } } : base, budget);
      if (res.status === 400 && json) res = await request(base, budget); // some models reject response_format
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) || 15;
        stats.circuitOpenUntil = Date.now() + Math.min(wait, 60) * 1000;
        throw new Error('rate limited by provider');
      }
      if (!res.ok) throw new Error(`provider HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error('empty completion');
      consecutiveFailures = 0;
      stats.ok += 1;
      return text.trim();
    } catch (err) {
      stats.errors += 1;
      consecutiveFailures += 1;
      if (consecutiveFailures >= 5) {
        stats.circuitOpenUntil = Date.now() + 30_000;
        consecutiveFailures = 0;
        log?.warn('llm circuit opened for 30s', { reason: err.message });
      }
      throw err;
    } finally {
      stats.inflight -= 1;
    }
  }

  return {
    enabled: !!config,
    model: config?.model || null,
    chat,
    stats: () => ({ ...stats, circuitOpen: Date.now() < stats.circuitOpenUntil }),
  };
}
