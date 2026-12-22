// Central configuration. Everything comes from environment variables so the
// same build runs locally, in tests and on a PaaS. `loadConfig(overrides)` lets
// tests inject values without touching process.env.

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => {
  if (v === undefined || v === '') return d;
  return !['0', 'false', 'off', 'no'].includes(String(v).toLowerCase());
};

function llmFromEnv(env) {
  const timeoutMs = int(env.LLM_TIMEOUT_MS, 3000);
  if (env.LLM_API_KEY) {
    return {
      apiKey: env.LLM_API_KEY,
      baseUrl: env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
      model: env.LLM_MODEL || 'llama-3.1-8b-instant',
      timeoutMs,
    };
  }
  // Convenience: pick base URL + a default model from the provider-specific key.
  // Model names change over time - override with LLM_MODEL if a default is retired.
  if (env.GROQ_API_KEY) {
    return { apiKey: env.GROQ_API_KEY, baseUrl: 'https://api.groq.com/openai/v1', model: env.LLM_MODEL || 'llama-3.1-8b-instant', timeoutMs };
  }
  if (env.GEMINI_API_KEY) {
    return {
      apiKey: env.GEMINI_API_KEY,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: env.LLM_MODEL || 'gemini-2.5-flash',
      timeoutMs,
    };
  }
  if (env.OPENROUTER_API_KEY) {
    return {
      apiKey: env.OPENROUTER_API_KEY,
      baseUrl: 'https://openrouter.ai/api/v1',
      model: env.LLM_MODEL || 'meta-llama/llama-3.1-8b-instruct',
      timeoutMs,
    };
  }
  return null;
}

export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...(overrides.env || {}) };
  const production = env.NODE_ENV === 'production';
  const cfg = {
    production,
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    trustProxy: bool(env.TRUST_PROXY, false),
    corsOrigin: env.CORS_ORIGIN || '*',

    dbPath: env.DB_PATH || './data/krikbuzz.db',

    jwtSecret: env.JWT_SECRET || '',
    jwtTtlSec: int(env.JWT_TTL_HOURS, 168) * 3600,
    adminEmail: (env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    adminName: env.ADMIN_NAME || 'Match Admin',

    simulator: bool(env.SIMULATOR, true),
    ballIntervalMs: int(env.BALL_INTERVAL_MS, 2500),
    oversPerInnings: int(env.OVERS_PER_INNINGS, 5),
    retentionGames: int(env.RETENTION_GAMES, 30),
    rngSeed: env.RNG_SEED ? int(env.RNG_SEED, 1) : null,

    redisUrl: env.REDIS_URL || '',
    leaseMs: int(env.LEADER_LEASE_MS, 6000),
    instanceId: env.INSTANCE_ID || '',

    llm: llmFromEnv(env),

    // Many Indian mobile users share one public IP (carrier-grade NAT), so the per-IP limits are
    // generous flood guards; brute-force protection is per ACCOUNT (accountMax failed+successful tries/min).
    auth: { ipMax: int(env.AUTH_IP_MAX, 300), accountMax: int(env.AUTH_ACCOUNT_MAX, 10), windowMs: 60_000 },
    ask: { userMax: int(env.ASK_USER_MAX, 60), ipMax: int(env.ASK_IP_MAX, 30), windowMs: 60_000 },
    chat: { max: 5, windowMs: 10_000, attemptsMax: 20, maxLength: 300 },
    ws: { maxPerIp: int(env.WS_MAX_PER_IP, 5000), maxPerMatch: int(env.WS_MAX_PER_MATCH, 50_000), maxBufferedBytes: 1 << 20, heartbeatMs: 25_000, viewersMs: 10_000 },
    logLevel: env.LOG_LEVEL || (env.NODE_ENV === 'test' ? 'error' : 'info'),
    ...overrides.cfg,
  };

  // A random secret still works for a single instance, but tokens die on restart
  // and differ between instances - so make that loud.
  if (!cfg.jwtSecret) {
    cfg.jwtSecretGenerated = true;
  }
  if (!cfg.adminPassword) {
    cfg.adminPasswordGenerated = true;
  }
  return cfg;
}
