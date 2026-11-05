// VERA model provider: the one place VERA talks to a language model.
//
// Claude goes through the official Anthropic SDK; Gemini and Groq over their REST
// APIs. All three run the same tool-calling conversation, so any of them can use
// the data tools in tools.js.
//
// Security
//   - API keys are read ONLY from the server environment. They are never stored
//     in the database, returned to a caller or written to a log.
//   - safeStatus() is what reaches the settings screen: booleans and the NAME of
//     the variable expected, never a value.
//   - Vendor failures are mapped to a few safe codes. A vendor's own message is
//     never shown, and a key inside one is redacted.
//
// Environment (server/.env). The VERA_* names win when both are set.
//   AUTOMATION_AGENT_ENABLED / VERA_ENABLED      master switch: no model call
//                                                is made unless this is "true"
//   ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY
//   ANTHROPIC_MODEL, GEMINI_MODEL, GROQ_MODEL    the main model of each
//   ANTHROPIC_LIGHT_MODEL, GEMINI_LIGHT_MODEL, GROQ_LIGHT_MODEL
//   GEMINI_FALLBACK_MODEL
//   {ANTHROPIC,GEMINI,GROQ}_MAX_TOKENS, _TEMPERATURE, _TIMEOUT_MS
//   AUTOMATION_AGENT_USER_LIMIT / VERA_USER_DAILY_LIMIT   messages per user per day
//   AUTOMATION_AGENT_DAILY_LIMIT / VERA_DAILY_LIMIT       messages per day, everyone
//   VERA_MODEL_ROUTING=false            every question goes to the main model
//   VERA_CROSS_PROVIDER_FALLBACK=false  stay on the selected provider

const AnthropicSdk = require('@anthropic-ai/sdk');
const usage = require('./modelUsage');

const Anthropic = AnthropicSdk.default || AnthropicSdk;

const env = (...names) => {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') return String(value).trim();
  }
  return '';
};
const num = (value, fallback) => (value === '' || value == null || !Number.isFinite(Number(value)) ? fallback : Number(value));

const PROVIDERS = Object.freeze({
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    envKey: 'ANTHROPIC_API_KEY',
    prefix: 'ANTHROPIC',
    defaultModel: () => env('ANTHROPIC_MODEL') || 'claude-opus-5-5',
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    envKey: 'GEMINI_API_KEY',
    prefix: 'GEMINI',
    defaultModel: () => env('GEMINI_MODEL', 'VERA_MODEL') || 'gemini-2.5-flash',
  },
  groq: {
    id: 'groq',
    label: 'Groq (GPT-OSS, free tier)',
    envKey: 'GROQ_API_KEY',
    prefix: 'GROQ',
    defaultModel: () => env('GROQ_MODEL') || 'openai/gpt-oss-120b',
  },
});

// Free before paid: used when a provider must be chosen, and as the fallback order.
const FALLBACK_ORDER = ['groq', 'gemini', 'anthropic'];

const ENV = {
  key: (provider) => env(PROVIDERS[provider].envKey, ...(provider === 'gemini' ? ['GEMINI_KEY', 'GOOGLE_GEMINI_API_KEY'] : [])),
  masterEnabled: () => env('VERA_ENABLED', 'AUTOMATION_AGENT_ENABLED').toLowerCase() === 'true',
  maxTokens: (provider) => num(env('VERA_MAX_TOKENS', `${PROVIDERS[provider].prefix}_MAX_TOKENS`), 1024),
  temperature: (provider) => num(env('VERA_TEMPERATURE', `${PROVIDERS[provider].prefix}_TEMPERATURE`), 0.2),
  timeoutMs: (provider) => num(env('VERA_TIMEOUT_MS', `${PROVIDERS[provider].prefix}_TIMEOUT_MS`), 45000),
  userDailyLimit: () => num(env('VERA_USER_DAILY_LIMIT', 'AUTOMATION_AGENT_USER_LIMIT'), 20),
  dailyLimit: () => num(env('VERA_DAILY_LIMIT', 'AUTOMATION_AGENT_DAILY_LIMIT'), 0),
};

/** The provider to start from: the selected one when it has a key, else the first that does. */
const resolveProvider = (settings) => {
  const selected = String(settings?.provider || '').trim().toLowerCase();
  if (PROVIDERS[selected] && ENV.key(selected)) return selected;
  return FALLBACK_ORDER.find((id) => ENV.key(id)) || (PROVIDERS[selected] ? selected : 'gemini');
};

// A stored model belongs to the stored provider: it means nothing to another one.
const resolveModel = (settings) => {
  const provider = resolveProvider(settings);
  const stored = String(settings?.model || '').trim();
  return stored && String(settings?.provider || '').toLowerCase() === provider ? stored : PROVIDERS[provider].defaultModel();
};

const resolveMaxTokens = (settings) => num(settings?.maxOutputTokens, ENV.maxTokens(resolveProvider(settings)));
const resolveTemperature = (settings) => num(settings?.temperature, ENV.temperature(resolveProvider(settings)));
const resolveUserDailyLimit = (settings) => num(settings?.dailyLimitPerUser, ENV.userDailyLimit());
const resolveDailyLimit = (settings) => num(settings?.dailyLimit, ENV.dailyLimit());

// Models that think first need longer, and the router shares the time between
// models. Under 60 seconds so a typical reverse proxy does not cut the answer off.
const resolveTimeoutMs = (settings) => {
  const ms = num(settings?.requestTimeoutMs, ENV.timeoutMs(resolveProvider(settings)));
  return Math.min(55000, Math.max(ms, 45000));
};

/** Can VERA make a real model call right now? Master switch, stored toggles and a key. */
const isOperational = (settings) => ENV.masterEnabled()
  && settings?.enabled !== false
  && settings?.provider !== 'none'
  && Boolean(ENV.key(resolveProvider(settings)));

// ── What each Claude model accepts ───────────────────────────────────────────
// No request sends a temperature: the API rejects sampling parameters on current
// models and API versions. Effort errors on older models. Models that think by
// default need room for it in max_tokens. Server-side refusal fallbacks are opted
// into for the models that support them.
const acceptsEffort = (model) => /claude-(opus-(4-[5-8]|5)|sonnet-(4-6|5)|haiku-5|fable|mythos)/.test(model);
const thinksByDefault = (model) => /claude-(opus-5|sonnet-5|haiku-5|fable|mythos)/.test(model);
const usesServerFallback = (model) => /^claude-(opus-5-5|opus-5|fable-5-1|sonnet-5-5)$/.test(model);

// ── The model router ─────────────────────────────────────────────────────────
// Every question is offered to an ordered list of models, not one. A model that
// fails in a way the next would not (quota spent, overloaded, slow, not on this
// key) rests for a while and the next is tried, so one exhausted free tier does
// not drop VERA to rule-based answers for a day.
//
//   1. the selected model             3. the provider's light model
//   2. GEMINI_FALLBACK_MODEL (Gemini) 4. the other providers' models, free first
//
// A "light" question (a short help question) starts at the light model instead.

const GEMINI_FALLBACK = () => env('GEMINI_FALLBACK_MODEL') || 'gemini-2.5-flash';
const LIGHT_MODELS = {
  gemini: () => env('GEMINI_LIGHT_MODEL') || 'gemini-3.1-flash-lite',
  anthropic: () => env('ANTHROPIC_LIGHT_MODEL') || 'claude-haiku-5-5',
  groq: () => env('GROQ_LIGHT_MODEL') || 'openai/gpt-oss-20b',
};
const flagOff = (...names) => env(...names).toLowerCase() === 'false';
const routingOn = (settings) => settings?.modelRouting !== false && !flagOff('VERA_MODEL_ROUTING');
const crossProviderOn = (settings) => settings?.crossProviderFallback !== false && !flagOff('VERA_CROSS_PROVIDER_FALLBACK');

const overloaded = (err) => err?.status === 503 || err?.status === 500 || err?.status === 529 || /high demand|overloaded|unavailable|try again later/i.test(String(err?.message || ''));
const timedOut = (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError' || err instanceof Anthropic.APIConnectionTimeoutError || /timeout|aborted|timed out/i.test(String(err?.message || ''));
// 413: Groq's "request too large" for the tokens-per-minute budget.
const rateLimited = (err) => err?.status === 429 || err?.status === 413 || err instanceof Anthropic.RateLimitError || /resource[_\s-]?exhausted|quota|rate limit reached/i.test(String(err?.message || ''));
const isDailyQuota = (err) => {
  if (!rateLimited(err)) return false;
  if (err?.perDay) return true;
  return /per\s?day|daily|free_tier/i.test(String(err?.message || '')) || (err?.retryAfterMs || 0) > 30 * 60 * 1000;
};
const noCredit = (err) => err?.status === 402 || /credit balance|billing|insufficient[_\s-]?(funds|quota)/i.test(String(err?.message || ''));
const keyRejected = (err) => err?.status === 401 || err?.status === 403 || err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError;

/** "20h44m58.7s" (Gemini's wording) or "75898s" (its RetryInfo) as milliseconds. */
const parseRetryDelay = (text) => {
  const s = String(text || '');
  const match = /retry in\s+((?:\d+h)?\s*(?:\d+m)?\s*(?:[\d.]+s)?)/i.exec(s) || /^\s*([\d.]+s)\s*$/.exec(s);
  if (!match) return 0;
  const part = (re) => Number((re.exec(match[1]) || [0, 0])[1]) || 0;
  return Math.round((part(/(\d+)h/) * 3600 + part(/(\d+)m(?!s)/) * 60 + part(/([\d.]+)s/)) * 1000);
};

const resting = new Map(); // provider:model -> { until, reason }. A restart forgets.
const strikes = new Map(); // provider:model -> failures in a row, for rests that grow
const restKey = (provider, model) => `${provider}:${model}`;
const MIN = 60 * 1000;

const retryAfterHeader = (err) => {
  const headers = err?.headers;
  const value = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after'];
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
};

const restFor = (err) => {
  if (err && !err.retryAfterMs) err.retryAfterMs = retryAfterHeader(err);
  // At most an hour, whatever the provider's retry time says: one failed call an
  // hour is the price of noticing that a model answers again.
  if (isDailyQuota(err)) return { ms: Math.min(err.retryAfterMs || 60 * MIN, 60 * MIN), reason: 'daily quota used up' };
  if (rateLimited(err)) return { ms: Math.min(Math.max(err.retryAfterMs || MIN, 15 * 1000), 30 * MIN), reason: 'rate limited' };
  if (noCredit(err)) return { ms: 60 * MIN, reason: 'no credit on the account', wholeProvider: true };
  if (keyRejected(err)) return { ms: 10 * MIN, reason: 'API key rejected', wholeProvider: true };
  if (err?.status === 404) return { ms: 60 * MIN, reason: 'model not available to this key' };
  // Doubled each time it fails again, up to an hour (10, 20, 40, 60 minutes).
  if (overloaded(err)) return { ms: 10 * MIN, reason: 'overloaded', grows: true };
  if (timedOut(err)) return { ms: 10 * MIN, reason: 'too slow', grows: true };
  return null;
};

const rest = (candidate, err) => {
  const rule = restFor(err);
  if (!rule) return false;
  const key = restKey(candidate.provider, candidate.model);
  const times = (strikes.get(key) || 0) + 1;
  strikes.set(key, times);
  const ms = rule.grows ? Math.min(rule.ms * 2 ** (times - 1), 60 * MIN) : rule.ms;
  resting.set(rule.wholeProvider ? restKey(candidate.provider, '*') : key, { until: Date.now() + ms, reason: rule.reason });
  return true;
};

const restingUntil = (candidate) => {
  const now = Date.now();
  const active = [resting.get(restKey(candidate.provider, candidate.model)), resting.get(restKey(candidate.provider, '*'))]
    .filter((entry) => entry && entry.until > now);
  return active.length ? Math.max(...active.map((entry) => entry.until)) : 0;
};

/** The models a question may use, in order. */
const routeFor = (settings, tier = 'main') => {
  const primary = resolveProvider(settings);
  const list = [];
  const add = (provider, model) => {
    if (model && !list.some((c) => c.provider === provider && c.model === model)) list.push({ provider, model });
  };
  const light = tier === 'light' && routingOn(settings);
  if (light) add(primary, LIGHT_MODELS[primary]());
  add(primary, resolveModel(settings));
  if (primary === 'gemini') add('gemini', GEMINI_FALLBACK());
  add(primary, LIGHT_MODELS[primary]());
  if (crossProviderOn(settings)) {
    for (const other of FALLBACK_ORDER.filter((id) => id !== primary && ENV.key(id))) {
      if (light) add(other, LIGHT_MODELS[other]());
      add(other, PROVIDERS[other].defaultModel());
      add(other, LIGHT_MODELS[other]());
    }
  }
  return list;
};

const roleOf = (settings, candidate, position) => {
  if (position === 0) return 'Selected model';
  if (candidate.provider !== resolveProvider(settings)) return 'Other provider';
  if (candidate.model === LIGHT_MODELS[candidate.provider]()) return 'Light model (short questions)';
  return 'Fallback';
};

/** For the settings screen: which models are resting, and until when. Names only. */
const routerStatus = (settings) => ({
  routing: routingOn(settings),
  crossProvider: crossProviderOn(settings),
  lightModel: LIGHT_MODELS[resolveProvider(settings)](),
  route: routeFor(settings, 'main').map((candidate, index) => {
    const until = restingUntil(candidate);
    const entry = resting.get(restKey(candidate.provider, candidate.model)) || resting.get(restKey(candidate.provider, '*'));
    return {
      provider: candidate.provider,
      model: candidate.model,
      role: roleOf(settings, candidate, index),
      restingUntil: until ? new Date(until).toISOString() : null,
      reason: until ? entry?.reason || '' : '',
    };
  }),
});

/** UI-safe status. Never a key, never any part of one. */
const safeStatus = (settings) => {
  const provider = resolveProvider(settings);
  return {
    provider,
    providerLabel: PROVIDERS[provider].label,
    keyEnvVar: PROVIDERS[provider].envKey,
    keyConfigured: Boolean(ENV.key(provider)),
    masterEnvVars: ['AUTOMATION_AGENT_ENABLED', 'VERA_ENABLED'],
    masterEnabled: ENV.masterEnabled(),
    operational: isOperational(settings),
    model: resolveModel(settings),
    perUserDailyLimit: resolveUserDailyLimit(settings),
    dailyLimit: resolveDailyLimit(settings),
    providers: Object.values(PROVIDERS).map((p) => ({ id: p.id, label: p.label, envKey: p.envKey, keyPresent: Boolean(ENV.key(p.id)), defaultModel: p.defaultModel() })),
    router: routerStatus(settings),
  };
};

/** Map a failure to a safe, provider-neutral shape. Never the key or the raw payload. */
const sanitizeError = (err) => {
  if (err?.sanitized) return { code: err.code, message: err.message };
  let out = { code: 'unknown', message: 'The assistant request failed. Please try again.' };
  const reasons = err?.reasons || [];
  if (err?.code === 'all_resting') {
    out = {
      code: reasons.length && reasons.every((r) => /quota/.test(r)) ? 'quota_exhausted' : 'no_model',
      message: `No AI model VERA may use is answering${reasons.length ? ` (${reasons.join('; ')})` : ''}.`,
    };
  } else if (err?.code === 'not_configured') out = { code: 'not_configured', message: 'No AI model key is configured on the server.' };
  else if (isDailyQuota(err)) out = { code: 'quota_exhausted', message: "The AI model's daily quota is used up." };
  else if (noCredit(err)) out = { code: 'no_credit', message: 'The model account behind this key has no credit left.' };
  else if (keyRejected(err)) out = { code: 'auth_failed', message: "The assistant's API key was rejected." };
  else if (err?.status === 404) out = { code: 'model_unavailable', message: 'The configured model is not available for this API key.' };
  else if (rateLimited(err)) out = { code: 'rate_limited', message: 'The assistant is rate limited right now.' };
  else if (err?.status === 400) out = { code: 'bad_request', message: 'The assistant could not process that request.' };
  else if (err?.code === 'refused') out = { code: 'refused', message: 'The model declined to answer that.' };
  else if (timedOut(err)) out = { code: 'timeout', message: 'The assistant did not respond in time.' };
  else if (overloaded(err)) out = { code: 'overloaded', message: 'The AI model is overloaded right now.' };
  else if (err?.status >= 500) out = { code: 'provider_error', message: 'The model provider had a problem.' };
  for (const id of Object.keys(PROVIDERS)) {
    const key = ENV.key(id);
    if (key) out.message = out.message.split(key).join('****');
  }
  return out;
};

const toSafe = (err) => {
  const safe = sanitizeError(err);
  const error = new Error(safe.message);
  error.code = safe.code;
  error.sanitized = true;
  if (err?.status) error.status = err.status;
  if (err?.name === 'AbortError') error.name = 'AbortError';
  return error;
};

// ── The three adapters ───────────────────────────────────────────────────────
// Each runs a whole tool-calling conversation and returns the same shape:
// { text, inputTokens, outputTokens, stopReason, toolCalls: [{name, args}] }.
// `run(name, args)` executes one tool and returns its result.

const MAX_TOOL_STEPS = 6;

const stringify = (value) => {
  try {
    return JSON.stringify(value);
  } catch {
    return '{"ok":false,"error":"The tool result could not be read."}';
  }
};

const parseArgs = (text) => {
  try {
    const value = JSON.parse(text || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return null;
  }
};

const anthropicConversation = async ({ key, model, maxTokens, system, history, message, tools, run, signal, timeoutMs }) => {
  // No SDK retry: the router already moves on, and a retry after a slow first
  // attempt could only be cut off by the time budget.
  const client = new Anthropic({ apiKey: key, timeout: timeoutMs, maxRetries: 0 });
  const definitions = Object.entries(tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    input_schema: { type: 'object', properties: tool.parameters || {}, required: tool.required || [] },
  }));
  const firstUser = history.findIndex((turn) => turn.role === 'user');
  const messages = [
    ...(firstUser < 0 ? [] : history.slice(firstUser)).map((turn) => ({ role: turn.role, content: turn.content })),
    { role: 'user', content: message },
  ];
  const toolCalls = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
    const params = {
      model,
      max_tokens: thinksByDefault(model) ? Math.max(maxTokens, 2048) : maxTokens,
      system,
      messages,
      ...(definitions.length ? { tools: definitions } : {}),
      ...(acceptsEffort(model) ? { output_config: { effort: 'low' } } : {}),
    };
    const response = usesServerFallback(model)
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : await client.messages.create(params, { signal });
    inputTokens += response.usage?.input_tokens || 0;
    outputTokens += response.usage?.output_tokens || 0;
    if (response.stop_reason === 'refusal') throw Object.assign(new Error('refused'), { code: 'refused' });
    const uses = (response.content || []).filter((block) => block.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !uses.length) {
      return {
        text: (response.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim(),
        inputTokens,
        outputTokens,
        stopReason: response.stop_reason || '',
        toolCalls,
      };
    }
    // The assistant turn goes back whole and unchanged: it can carry thinking blocks.
    messages.push({ role: 'assistant', content: response.content });
    const results = [];
    for (const use of uses) {
      toolCalls.push({ name: use.name, args: use.input });
      const result = await run(use.name, use.input || {});
      results.push({ type: 'tool_result', tool_use_id: use.id, content: stringify(result) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { text: '', inputTokens, outputTokens, stopReason: 'too_many_steps', toolCalls };
};

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const toGeminiSchema = (properties = {}, required = []) => ({
  type: 'OBJECT',
  properties: Object.fromEntries(Object.entries(properties).map(([name, spec]) => [name, {
    type: String(spec.type || 'string').toUpperCase(),
    ...(spec.description ? { description: spec.description } : {}),
    ...(spec.enum ? { enum: spec.enum } : {}),
  }])),
  ...(required.length ? { required } : {}),
});

const httpError = (body, res) => Object.assign(new Error(body?.error?.message || `HTTP ${res.status}`), { status: res.status });

const geminiConversation = async ({ key, model, maxTokens, temperature, system, history, message, tools, run, signal }) => {
  const contents = [
    ...history.map((turn) => ({ role: turn.role === 'assistant' ? 'model' : 'user', parts: [{ text: turn.content }] })),
    { role: 'user', parts: [{ text: message }] },
  ];
  const declarations = Object.entries(tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters, tool.required),
  }));
  const toolCalls = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
    const res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      signal,
      // In a header, not the URL: a URL can end up in a log.
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature,
          // Flash models think by default, out of the same budget, and a short
          // answer came back empty. Off for those.
          ...(/flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const error = httpError(body, res);
      // How long a 429 lasts, and whether it is the day's quota: the router rests
      // the model for that long.
      const details = Array.isArray(body?.error?.details) ? body.error.details : [];
      const retryInfo = details.find((d) => /RetryInfo/.test(d?.['@type'] || ''));
      error.retryAfterMs = parseRetryDelay(retryInfo?.retryDelay) || parseRetryDelay(error.message);
      error.perDay = details.some((d) => (d?.violations || []).some((v) => /PerDay/i.test(v?.quotaId || '')));
      throw error;
    }
    inputTokens += body?.usageMetadata?.promptTokenCount || 0;
    outputTokens += body?.usageMetadata?.candidatesTokenCount || 0;
    const parts = body?.candidates?.[0]?.content?.parts || [];
    const calls = parts.filter((part) => part.functionCall);
    if (!calls.length) {
      return {
        text: parts.map((part) => part.text || '').join('').trim(),
        inputTokens,
        outputTokens,
        stopReason: body?.candidates?.[0]?.finishReason || '',
        toolCalls,
      };
    }
    // Echo the model turn back unchanged (it may carry thought signatures), then
    // answer every call in a single function-response turn.
    contents.push({ role: 'model', parts });
    const responses = [];
    for (const { functionCall } of calls) {
      const { name, args = {} } = functionCall;
      toolCalls.push({ name, args });
      const result = await run(name, args);
      responses.push({ functionResponse: { name, response: { result } } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  return { text: '', inputTokens, outputTokens, stopReason: 'too_many_steps', toolCalls };
};

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

/** Groq's rate-limit headers: requests per DAY and tokens per MINUTE. */
const groqLimits = (headers) => {
  const count = (name) => {
    const value = Number(headers.get(name));
    return Number.isFinite(value) && headers.get(name) !== null ? value : null;
  };
  return {
    requestsPerDay: count('x-ratelimit-limit-requests'),
    requestsLeft: count('x-ratelimit-remaining-requests'),
    requestsReset: headers.get('x-ratelimit-reset-requests'),
    tokensPerMinute: count('x-ratelimit-limit-tokens'),
    tokensLeft: count('x-ratelimit-remaining-tokens'),
    tokensReset: headers.get('x-ratelimit-reset-tokens'),
  };
};

const groqConversation = async ({ key, model, maxTokens, temperature, system, history, message, tools, run, signal }) => {
  const reasoning = /gpt-oss/.test(model);
  const definitions = Object.entries(tools).map(([name, tool]) => ({
    type: 'function',
    function: { name, description: tool.description, parameters: { type: 'object', properties: tool.parameters || {}, required: tool.required || [] } },
  }));
  const messages = [
    { role: 'system', content: system },
    ...history.map((turn) => ({ role: turn.role, content: turn.content })),
    { role: 'user', content: message },
  ];
  const toolCalls = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages,
        // Reasoning comes out of the same budget, so room is left for it.
        max_completion_tokens: reasoning ? maxTokens + 512 : maxTokens,
        temperature,
        ...(definitions.length ? { tools: definitions, tool_choice: 'auto' } : {}),
        ...(reasoning ? { reasoning_effort: 'low', include_reasoning: false } : {}),
      }),
    });
    usage.limits('groq', model, groqLimits(res.headers));
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const error = httpError(body, res);
      const after = Number(res.headers.get('retry-after'));
      if (Number.isFinite(after) && after > 0) error.retryAfterMs = after * 1000;
      error.perDay = /per day|\(RPD\)|\(TPD\)/i.test(error.message) || groqLimits(res.headers).requestsLeft === 0;
      throw error;
    }
    inputTokens += body?.usage?.prompt_tokens || 0;
    outputTokens += body?.usage?.completion_tokens || 0;
    const choice = body?.choices?.[0];
    const calls = choice?.message?.tool_calls || [];
    if (!calls.length) {
      return { text: String(choice?.message?.content || '').trim(), inputTokens, outputTokens, stopReason: choice?.finish_reason || '', toolCalls };
    }
    messages.push({ role: 'assistant', content: choice.message.content || '', tool_calls: calls });
    for (const call of calls) {
      const args = parseArgs(call.function?.arguments);
      toolCalls.push({ name: call.function?.name, args: args || {} });
      const result = args ? await run(call.function?.name, args) : { ok: false, error: 'The tool arguments were not valid JSON.' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: stringify(result) });
    }
  }
  return { text: '', inputTokens, outputTokens, stopReason: 'too_many_steps', toolCalls };
};

const ADAPTERS = { anthropic: anthropicConversation, gemini: geminiConversation, groq: groqConversation };

/**
 * One answer, through the router.
 * @param {object} settings
 * @param {object} opts
 * @param {string} opts.system
 * @param {Array<{role, content}>} opts.history
 * @param {string} opts.message
 * @param {object} opts.tools           name -> { description, parameters, required, run }
 * @param {string} [opts.tier]          "main" or "light"
 * @param {AbortSignal} [opts.signal]   the caller's own cancel
 * @param {string} [opts.feature]       how the call is counted on the Models tab
 * @param {object} [opts.prefer]        { provider, model } chosen in the chat: tried
 *                                      first; the rest of the route still answers
 * @param {Function} [opts.onAttempt]   called before each model: a new attempt must
 *                                      not keep what the failed one proposed
 * @returns {Promise<{provider, model, text, inputTokens, outputTokens, stopReason, toolCalls}>}
 */
const answerWithTools = async (settings, {
  system, history = [], message, tools = {}, tier = 'main', signal, feature = 'chat',
  prefer = null, onAttempt, configuredOnly = false, ignoreRest = false, exclude = [], timeoutMs: budgetMs, maxTokens,
} = {}) => {
  if (!ENV.key(resolveProvider(settings))) throw toSafe({ code: 'not_configured' });
  let route = configuredOnly
    ? [{ provider: resolveProvider(settings), model: resolveModel(settings) }]
    : routeFor(settings, tier).filter((c) => ENV.key(c.provider) && !exclude.some((x) => x.provider === c.provider && x.model === c.model));
  const chosen = prefer && !configuredOnly ? route.findIndex((c) => c.provider === prefer.provider && c.model === prefer.model) : -1;
  if (chosen > 0) route = [route[chosen], ...route.slice(0, chosen), ...route.slice(chosen + 1)];
  if (!route.length) throw toSafe({ code: 'all_resting', reasons: [] });
  if (configuredOnly) resting.delete(restKey(route[0].provider, route[0].model));

  const ready = ignoreRest ? route : route.filter((c) => !restingUntil(c));
  if (!ready.length) {
    // Every model is resting: answer at once rather than spend a request certain
    // to be refused, and say why each one is.
    const reason = (c) => (resting.get(restKey(c.provider, c.model)) || resting.get(restKey(c.provider, '*')))?.reason || 'not tried';
    throw toSafe({ code: 'all_resting', reasons: route.map((c) => `${c.model}: ${reason(c)}`) });
  }

  const budget = budgetMs || resolveTimeoutMs(settings);
  const started = Date.now();
  let lastError = null;
  const failures = [];
  for (let i = 0; i < ready.length; i += 1) {
    const candidate = ready[i];
    // No credit or a rejected key rests the whole provider: its next model would
    // only be refused the same way.
    if (!ignoreRest && restingUntil(candidate)) continue;
    const left = budget - (Date.now() - started);
    if (i > 0 && left < 5000) break;
    // The first try gets a share of the time when others could follow, so a slow
    // model leaves the next one room; the last gets what is left.
    const share = i === 0 && ready.length > 1 ? Math.max(8000, Math.round(budget * 0.45)) : left;
    const attemptMs = Math.min(share, left);
    const own = candidate.provider === resolveProvider(settings);
    const at = Date.now();
    onAttempt?.();
    try {
      const timeout = AbortSignal.timeout(attemptMs);
      const out = await ADAPTERS[candidate.provider]({
        key: ENV.key(candidate.provider),
        model: candidate.model,
        maxTokens: num(maxTokens, own ? resolveMaxTokens(settings) : ENV.maxTokens(candidate.provider)),
        temperature: own ? resolveTemperature(settings) : ENV.temperature(candidate.provider),
        timeoutMs: attemptMs,
        system,
        history,
        message,
        tools,
        run: async (name, args) => (tools[name] ? tools[name].run(args || {}) : { ok: false, error: `Unknown tool ${name}.` }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      // It answers: whatever it rested for is over.
      resting.delete(restKey(candidate.provider, candidate.model));
      strikes.delete(restKey(candidate.provider, candidate.model));
      usage.record({ provider: candidate.provider, model: candidate.model, ok: true, inputTokens: out.inputTokens, outputTokens: out.outputTokens, ms: Date.now() - at, feature });
      return { provider: candidate.provider, model: candidate.model, ...out };
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw Object.assign(new Error('The request was cancelled.'), { name: 'AbortError' });
      const { code } = sanitizeError(err);
      // Gemini: "limit: 20, model: ..."; Groq: "Limit 1000, Used 1000".
      const limit = Number((/\blimit:?\s*(\d+)/i.exec(String(err?.message || '')) || [])[1]) || null;
      usage.record({ provider: candidate.provider, model: candidate.model, ok: false, code, ms: Date.now() - at, feature, limit: isDailyQuota(err) ? limit : null });
      failures.push(`${candidate.model}: ${restFor(err)?.reason || code}`);
      // A request no model would take (a bad request, a refusal): stop here
      // rather than try the same on the next.
      if (!rest(candidate, err)) break;
    }
  }
  if (failures.length > 1) throw toSafe({ code: 'all_resting', reasons: failures });
  throw toSafe(lastError);
};

/**
 * A minimal round trip for the settings screen. The selected model first; when it
 * fails, the rest of the route, so the screen says both that the chosen model is
 * not answering and which model VERA is answering with instead.
 */
const testConnection = async (settings) => {
  const started = Date.now();
  const ping = { system: 'You are a connection test.', message: 'Reply with the single word: OK', maxTokens: 64, feature: 'test' };
  const firstShare = Math.max(8000, Math.round(resolveTimeoutMs(settings) * 0.45));
  let configuredError;
  try {
    const out = await answerWithTools(settings, { ...ping, configuredOnly: true, timeoutMs: firstShare });
    return { ok: true, provider: out.provider, model: out.model, reply: out.text.slice(0, 40), durationMs: Date.now() - started };
  } catch (err) {
    configuredError = sanitizeError(err);
    if (configuredError.code === 'not_configured') return { ok: false, ...configuredError, durationMs: Date.now() - started };
  }
  try {
    const selected = { provider: resolveProvider(settings), model: resolveModel(settings) };
    const out = await answerWithTools(settings, { ...ping, ignoreRest: true, exclude: [selected] });
    return { ok: true, degraded: true, configuredModel: selected.model, configuredError, provider: out.provider, model: out.model, reply: out.text.slice(0, 40), durationMs: Date.now() - started };
  } catch (err) {
    const others = sanitizeError(err);
    return { ok: false, code: others.code, message: `${resolveModel(settings)}: ${configuredError.message} ${others.message}`.trim(), durationMs: Date.now() - started };
  }
};

/** The model names a provider's key can use, for the settings screen. */
const listModels = async (providerId) => {
  const key = ENV.key(providerId);
  if (!key) return [];
  const timeout = AbortSignal.timeout(8000);
  if (providerId === 'gemini') {
    const res = await fetch(`${GEMINI_BASE}?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: timeout });
    if (!res.ok) throw toSafe({ status: res.status });
    const body = await res.json();
    return (body?.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name).replace(/^models\//, ''))
      .filter((name) => /gemini/.test(name) && !/(tts|image|embedding|audio|live|research)/.test(name));
  }
  if (providerId === 'groq') {
    const res = await fetch('https://api.groq.com/openai/v1/models', { headers: { authorization: `Bearer ${key}` }, signal: timeout });
    if (!res.ok) throw toSafe({ status: res.status });
    const body = await res.json();
    return (body?.data || []).map((m) => m.id).filter((id) => !/whisper|tts|guard|prompt/i.test(id));
  }
  const client = new Anthropic({ apiKey: key, timeout: 8000, maxRetries: 0 });
  const names = [];
  for await (const model of client.models.list()) names.push(model.id);
  return names;
};

const capabilitiesOf = (provider, model) => ({ light: model === LIGHT_MODELS[provider]?.() });

module.exports = {
  PROVIDERS,
  ENV,
  resolveProvider,
  resolveModel,
  resolveMaxTokens,
  resolveTimeoutMs,
  resolveUserDailyLimit,
  resolveDailyLimit,
  isOperational,
  safeStatus,
  sanitizeError,
  answerWithTools,
  testConnection,
  listModels,
  routeFor,
  routerStatus,
  capabilitiesOf,
  parseRetryDelay,
  // For tests: forget which models are resting.
  _resetRouter: () => {
    resting.clear();
    strikes.clear();
  },
};
