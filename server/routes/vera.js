// VERA — Virtual Environmental Response Assistant API.
//
//   Public (no session), off until a developer turns on "Public pages":
//   GET   /api/vera/public-status     launcher state, greeting, starters
//   POST  /api/vera/public-chat       ask VERA (no tools, no data, rate limited)
//
//   Any signed-in user:
//   GET   /api/vera/status            mode, greeting, starters
//   POST  /api/vera/chat              ask VERA
//   GET   /api/vera/chat-models       the models this account may choose in the chat
//
//   Admin/developer:
//   POST  /api/vera/actions/confirm   apply a VERA proposal
//
//   Developer:
//   GET   /api/vera/settings          read VERA settings and status
//   PATCH /api/vera/settings          change VERA settings
//   GET   /api/vera/settings/models   model names a provider's key can use
//   POST  /api/vera/settings/test     check the model connection
//   GET   /api/vera/models            router, usage and cache, for the Models tab
//   GET   /api/vera/logs              message metadata, for the Logs tab
//
// Security posture: input sanitised and length-capped; secrets never reach the
// model or the client; per-user, office-wide and burst limits; model calls time
// out; upstream errors are sanitised. Data changes are confirm-before-write with
// signed single-use tokens (utils/vera/actions.js). Questions and answers are
// never logged.

const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { adminProtect } = require('../middleware/adminMiddleware');
const WqmDataset = require('../models/WqmDataset');
const AppSetting = require('../models/AppSetting');
const VeraLog = require('../models/VeraLog');
const { validateSheets } = require('../utils/validateSheets');
const { FORECAST_MONTHS_KEY, clampForecastMonths } = require('../utils/forecastSettings');
const vera = require('../utils/vera/assistant');
const kb = require('../utils/vera/knowledge');
const provider = require('../utils/vera/provider');
const cache = require('../utils/vera/semanticCache');
const modelUsage = require('../utils/vera/modelUsage');
const policy = require('../utils/vera/policy');
const { verifyActionToken, markUsed, applyAction } = require('../utils/vera/actions');
const { YEARS } = require('../utils/vera/tools');

const SETTINGS_KEY = 'veraSettings';
const PUBLISHED_YEAR_KEY = 'visualizationYear';
const DEFAULT_SETTINGS = {
  enabled: true,
  provider: 'gemini',
  // Blank: the provider's own model from the environment.
  model: '',
  temperature: 0.2,
  maxOutputTokens: 1500,
  allowCrud: true,
  semanticCache: true,
  modelRouting: true,
  crossProviderFallback: true,
  chatModelChoice: true,
  // Off until a developer turns it on: it answers people who are not signed in.
  publicEnabled: false,
  requestTimeoutMs: 45000,
};
const PROVIDER_CHOICES = ['gemini', 'groq', 'anthropic', 'none'];

const loadSettings = async () => {
  const doc = await AppSetting.findOne({ key: SETTINGS_KEY }).lean();
  return {
    dailyLimitPerUser: provider.ENV.userDailyLimit(),
    dailyLimit: provider.ENV.dailyLimit(),
    ...DEFAULT_SETTINGS,
    ...(doc?.value || {}),
    updatedAt: doc?.updatedAt || null,
  };
};

const requireDeveloper = (req, res, next) => {
  if (req.user?.role !== 'developer') return res.status(403).json({ message: 'VERA settings are restricted to developers.' });
  return next();
};

// ── Limits ───────────────────────────────────────────────────────────────────
const startOfToday = () => {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return day;
};

/** One metadata row. Never the question or the answer. */
const writeLog = (row) => {
  VeraLog.create({
    ...row,
    code: row.code || null,
    toolCalls: row.toolCalls || [],
    hitIds: row.hitIds || [],
  }).catch((error) => console.error('VERA log write failed:', error.message));
};

// The daily caps are counted from the log, so a restart does not reset them.
// Best-effort: a counting failure must not block an answer.
const overDailyLimit = async (settings, userId) => {
  try {
    const perUser = provider.resolveUserDailyLimit(settings);
    if (perUser > 0 && userId && (await VeraLog.countDocuments({ userId, at: { $gte: startOfToday() } })) >= perUser) {
      return `You have reached today's VERA limit (${perUser} messages). Please try again tomorrow.`;
    }
    const everyone = provider.resolveDailyLimit(settings);
    if (everyone > 0 && (await VeraLog.countDocuments({ at: { $gte: startOfToday() } })) >= everyone) {
      return "VERA has reached today's limit for the office. Please try again tomorrow.";
    }
  } catch {
    /* counting is best-effort */
  }
  return null;
};

// Bursts are per process: they exist to stop a stuck browser or a script.
const BURST_WINDOW_MS = 60 * 1000;
const BURST_MAX = 12;
const bursts = new Map(); // userId -> timestamps

const overBurst = (userId) => {
  const now = Date.now();
  const recent = (bursts.get(userId) || []).filter((at) => now - at < BURST_WINDOW_MS);
  if (recent.length >= BURST_MAX) return true;
  recent.push(now);
  bursts.set(userId, recent);
  return false;
};

// The same message from the same person within seconds is a double submit.
const recentMessages = new Map(); // `${userId}|${message}` -> time
const isDuplicate = (userId, message) => {
  const now = Date.now();
  if (recentMessages.size > 500) {
    for (const [key, at] of recentMessages) if (now - at > 6000) recentMessages.delete(key);
  }
  const key = `${userId}|${message}`;
  const seen = recentMessages.get(key);
  recentMessages.set(key, now);
  return Boolean(seen && now - seen < 6000);
};

// The public pages, per address. The address is used here and never stored.
const PUBLIC_WINDOW_MS = 60 * 1000;
const publicRateMax = () => Number(process.env.VERA_PUBLIC_RATE_MAX) || 8;
const publicDayMax = () => Number(process.env.VERA_PUBLIC_DAILY_MAX) || 60;
const publicBuckets = new Map();

const checkPublicRate = (address) => {
  const now = Date.now();
  if (publicBuckets.size > 500) {
    for (const [key, bucket] of publicBuckets) if (now - bucket.dayStart > 86400000) publicBuckets.delete(key);
  }
  let bucket = publicBuckets.get(address);
  if (!bucket) {
    bucket = { windowStart: now, count: 0, dayStart: now, dayCount: 0 };
    publicBuckets.set(address, bucket);
  }
  if (now - bucket.windowStart >= PUBLIC_WINDOW_MS) Object.assign(bucket, { windowStart: now, count: 0 });
  if (now - bucket.dayStart >= 86400000) Object.assign(bucket, { dayStart: now, dayCount: 0 });
  if (bucket.dayCount >= publicDayMax()) return { ok: false, retryAfter: 3600, message: "VERA has reached today's limit for this connection. Please contact the office directly." };
  if (bucket.count >= publicRateMax()) return { ok: false, retryAfter: Math.ceil((PUBLIC_WINDOW_MS - (now - bucket.windowStart)) / 1000), message: "You're sending messages very quickly. Please wait a moment and try again." };
  bucket.count += 1;
  bucket.dayCount += 1;
  return { ok: true };
};

// ── Data for a chat ──────────────────────────────────────────────────────────
const readPublishedYear = async () => {
  const setting = await AppSetting.findOne({ key: PUBLISHED_YEAR_KEY }).lean();
  const year = Number(setting?.value ?? 2026);
  return YEARS.includes(year) ? year : 2026;
};

const readHorizon = async () => clampForecastMonths((await AppSetting.findOne({ key: FORECAST_MONTHS_KEY }).lean())?.value);

// One request may consult several years (compare_years); load each once.
const yearLoader = () => {
  const loaded = new Map();
  return (year) => {
    if (!loaded.has(year)) {
      loaded.set(year, WqmDataset.findOne({ year }).select('sheets').lean().then((doc) => doc?.sheets || []));
    }
    return loaded.get(year);
  };
};

const greetingRole = (role) => (role === 'admin' || role === 'developer' ? 'admin' : 'user');

// ── The models a person may choose in the chat ───────────────────────────────
const CHOOSES_MODEL = new Set(['admin', 'developer']);

const chatChoiceOpen = (settings, role) => settings.chatModelChoice !== false
  && CHOOSES_MODEL.has(role)
  && policy.accessFor(settings, role).model !== false
  && provider.isOperational(settings);

const routeDetails = (settings) => {
  const status = provider.routerStatus(settings);
  const idOf = (c) => `${c.provider}|${c.model}`;
  return {
    status,
    roles: Object.fromEntries(status.route.map((c) => [idOf(c), c.role])),
    keys: Object.fromEntries(Object.keys(provider.PROVIDERS).map((id) => [id, Boolean(provider.ENV.key(id))])),
    caps: Object.fromEntries(status.route.map((c) => [idOf(c), provider.capabilitiesOf(c.provider, c.model)])),
  };
};

/** Until when a model's allowance for the day is used up, or null while some is left. */
const usedUpUntil = (model, now = Date.now()) => {
  const requests = model.available?.requests;
  if (!requests || requests.left !== 0) return null;
  let until;
  if (requests.resetAt) until = new Date(requests.resetAt);
  else if (requests.at && requests.resetIn) until = new Date(new Date(requests.at).getTime() + modelUsage.durationMs(requests.resetIn));
  else until = model.quotaWindow?.resetsAt ? new Date(model.quotaWindow.resetsAt) : new Date(modelUsage.dayBounds('Asia/Manila', now).next);
  return until.getTime() > now ? until : null;
};

// Shared by everyone with the chat open for 15 seconds: the counts move slowly.
let standing = { at: 0, stamp: null, models: [] };
const chatStanding = async (settings) => {
  const now = Date.now();
  const stamp = settings.updatedAt ? new Date(settings.updatedAt).getTime() : 0;
  if (now - standing.at < 15000 && standing.stamp === stamp) return standing.models;
  const { status, roles, keys, caps } = routeDetails(settings);
  const report = await modelUsage.report({ route: status.route, roles, keys, days: 1, caps });
  const models = report.models.filter((m) => m.position && m.keyPresent).map((m) => ({
    id: `${m.provider}|${m.model}`,
    provider: m.provider,
    model: m.model,
    role: m.role,
    status: m.status,
    restingUntil: m.restingUntil,
    reason: m.reason || '',
    today: { calls: m.today.calls },
    left: m.available?.requests?.pct ?? null,
    limit: m.available?.requests?.of ?? m.quotaWindow?.limit ?? null,
    resetsAt: m.quotaWindow?.resetsAt || null,
    resetIn: m.available?.requests?.resetIn || null,
    usedUpUntil: usedUpUntil(m),
    paid: m.provider === 'anthropic',
    light: Boolean(m.capabilities?.light),
  }));
  standing = { at: now, stamp, models };
  return models;
};

/** The model chosen in the chat, when it is in the route and not used up: {prefer}, {usedUp} or {}. */
const chosenModel = async (settings, id) => {
  const [providerId, ...rest] = String(id || '').split('|');
  const model = rest.join('|');
  if (!providerId || !model) return {};
  if (!provider.routerStatus(settings).route.some((c) => c.provider === providerId && c.model === model)) return {};
  let current = null;
  try {
    current = (await chatStanding(settings)).find((m) => m.id === `${providerId}|${model}`);
  } catch {
    current = null; // the counts could not be read: the router still stands in if it refuses
  }
  if (current?.usedUpUntil && new Date(current.usedUpUntil).getTime() > Date.now()) return { usedUp: { model } };
  return { prefer: { provider: providerId, model } };
};

// ── The public pages ─────────────────────────────────────────────────────────
const publicEnabled = (settings) => settings.enabled !== false && settings.publicEnabled === true;

router.get('/public-status', async (req, res) => {
  try {
    const settings = await loadSettings();
    if (!publicEnabled(settings)) return res.json({ enabled: false });
    return res.json({
      enabled: true,
      name: kb.ASSISTANT_NAME,
      fullName: kb.ASSISTANT_FULL_NAME,
      modelAvailable: provider.isOperational(settings),
      greeting: kb.PUBLIC_GREETING,
      starterQuestions: kb.PUBLIC_STARTERS,
      maxInputChars: vera.MAX_INPUT_CHARS,
    });
  } catch {
    // An optional feature never breaks a public page.
    return res.json({ enabled: false });
  }
});

router.post('/public-chat', async (req, res) => {
  const message = vera.sanitizeInput(req.body?.message);
  if (!message) return res.status(400).json({ ok: false, message: 'Type a question for VERA.' });

  let settings;
  try {
    settings = await loadSettings();
  } catch {
    return res.status(503).json({ ok: false, message: 'VERA is unavailable right now.' });
  }
  if (!publicEnabled(settings)) return res.status(404).json({ ok: false, message: 'VERA is not available on this page.' });

  const gate = checkPublicRate(req.ip || 'unknown');
  if (!gate.ok) {
    res.set('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ ok: false, message: gate.message });
  }
  const limited = await overDailyLimit(settings, null);
  if (limited) return res.status(429).json({ ok: false, message: limited });

  const page = String(req.body?.page || '').slice(0, 60);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.resolveTimeoutMs(settings) + 2000);
  const started = Date.now();
  try {
    const result = await vera.answer({ message, history: req.body?.history, realm: 'public', page, settings, signal: controller.signal });
    writeLog({
      action: 'public-chat', role: 'public', page, source: result.source, usedModel: result.usedModel, provider: result.provider, model: result.model,
      tier: result.tier, guardrail: result.guardrail, code: result.errorCode, hitIds: result.hitIds, chars: message.length,
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: Date.now() - started,
    });
    return res.json({ ok: true, answer: result.answer, source: result.source, notice: result.notice, model: result.usedModel ? result.model : null });
  } catch (error) {
    if (error.name === 'AbortError') return res.status(504).json({ ok: false, message: 'VERA took too long to answer. Please try again.' });
    console.error('VERA public chat error:', provider.sanitizeError(error).code);
    return res.status(500).json({ ok: false, message: 'VERA could not answer that right now.' });
  } finally {
    clearTimeout(timer);
  }
});

// ── Signed-in routes ─────────────────────────────────────────────────────────
router.use(protect);

router.get('/status', async (req, res) => {
  const settings = await loadSettings().catch(() => ({ ...DEFAULT_SETTINGS }));
  const operational = provider.isOperational(settings) && policy.accessFor(settings, req.user.role).model !== false;
  res.json({
    enabled: settings.enabled !== false,
    mode: operational ? 'model' : 'fallback',
    modelAvailable: operational,
    name: kb.ASSISTANT_NAME,
    fullName: kb.ASSISTANT_FULL_NAME,
    greeting: kb.GREETING[greetingRole(req.user.role)],
    starterQuestions: kb.STARTERS[greetingRole(req.user.role)],
    canWrite: greetingRole(req.user.role) === 'admin' && settings.allowCrud !== false,
    maxInputChars: vera.MAX_INPUT_CHARS,
  });
});

router.get('/chat-models', async (req, res) => {
  try {
    const settings = await loadSettings();
    if (!chatChoiceOpen(settings, req.user.role)) return res.json({ choice: false, models: [] });
    return res.json({ choice: true, models: await chatStanding(settings) });
  } catch (error) {
    console.error('VERA chat-models error:', error.message);
    return res.json({ choice: false, models: [] });
  }
});

router.post('/chat', async (req, res, next) => {
  const started = Date.now();
  const message = vera.sanitizeInput(req.body?.message);
  const userId = String(req.user._id);
  const pageKey = String(req.body?.page || '').slice(0, 60);
  try {
    const settings = await loadSettings();
    if (settings.enabled === false) return res.status(503).json({ ok: false, message: 'VERA is turned off by the developer.' });
    if (!message) return res.status(400).json({ ok: false, message: 'Type a question for VERA.' });
    if (overBurst(userId)) return res.status(429).json({ ok: false, message: 'You are sending messages too quickly. Wait a moment and try again.' });
    if (isDuplicate(userId, message)) return res.status(429).json({ ok: false, message: 'That question was just sent. One moment.' });
    const limited = await overDailyLimit(settings, req.user._id);
    if (limited) return res.status(429).json({ ok: false, message: limited });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), provider.resolveTimeoutMs(settings) + 2000);
    req.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const { prefer = null, usedUp = null } = chatChoiceOpen(settings, req.user.role) ? await chosenModel(settings, req.body?.model) : {};
      const [defaultYear, horizon] = await Promise.all([readPublishedYear(), readHorizon()]);
      const result = await vera.answer({
        message,
        history: req.body?.history,
        page: kb.PAGE_LABELS[pageKey.split(':')[0]] || '',
        role: req.user.role,
        userId: req.user._id,
        settings,
        loadYear: yearLoader(),
        defaultYear,
        horizon,
        signal: controller.signal,
        prefer,
      });
      writeLog({
        action: 'chat', userId: req.user._id, userName: req.user.name, role: req.user.role, page: pageKey, source: result.source,
        usedModel: result.usedModel, provider: result.provider, model: result.model, tier: result.tier, guardrail: result.guardrail, code: result.errorCode,
        hitIds: result.hitIds, toolCalls: result.toolCalls, chars: message.length,
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, durationMs: Date.now() - started,
      });
      // Which model wrote the answer and, when it was not the one chosen, why.
      let modelNote;
      if (usedUp) modelNote = `${usedUp.model} has used up its allowance until it resets, so VERA chose.`;
      else if (prefer && result.usedModel && result.model !== prefer.model) modelNote = `${prefer.model} could not answer just now, so ${result.model} did.`;
      else if (prefer && !result.usedModel && result.source === 'fallback') modelNote = `${prefer.model} could not answer just now.`;
      return res.json({
        ok: true,
        answer: result.answer,
        source: result.source,
        actions: result.actions,
        notice: result.notice,
        model: result.usedModel ? result.model : null,
        modelNote,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (error.name === 'AbortError') return res.status(504).json({ ok: false, message: 'VERA took too long to answer. Try a narrower question.' });
    return next(error);
  }
});

router.post('/actions/confirm', adminProtect, async (req, res, next) => {
  try {
    const settings = await loadSettings();
    if (settings.allowCrud === false) return res.status(403).json({ message: 'Data changes through VERA are turned off.' });

    let payload;
    try {
      payload = verifyActionToken(req.body?.token, req.user._id);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    const { action } = payload;
    const doc = await WqmDataset.findOne({ year: action.year }).select('sheets importedAt').lean();
    if (!doc) return res.status(404).json({ message: `WQM ${action.year} is not stored.` });

    let sheets;
    try {
      sheets = applyAction(doc.sheets, action);
    } catch (error) {
      return res.status(error.status || 400).json({ message: error.message });
    }
    const invalid = validateSheets(sheets);
    if (invalid) return res.status(400).json({ message: invalid });

    // Guard against a save that landed between our read and this write.
    const saved = await WqmDataset.findOneAndUpdate(
      { year: action.year, importedAt: doc.importedAt },
      { $set: { sheets, importedAt: new Date() } },
      { returnDocument: 'after' },
    ).select('importedAt').lean();
    if (!saved) return res.status(409).json({ message: 'The data changed while applying this. Ask VERA again.' });

    markUsed(payload.jti, payload.exp);
    return res.json({ ok: true, year: action.year, type: action.type, summary: action.summary, importedAt: saved.importedAt });
  } catch (error) {
    return next(error);
  }
});

// ── Developer settings ───────────────────────────────────────────────────────
router.get('/settings', requireDeveloper, async (req, res, next) => {
  try {
    const settings = await loadSettings();
    res.json({
      settings,
      providerChoices: PROVIDER_CHOICES,
      // Presence and names only: a key itself never leaves the server.
      status: provider.safeStatus(settings),
      roleAccess: policy.describe(settings),
      capabilities: policy.CAPABILITIES,
      cache: cache.stats(),
    });
  } catch (error) {
    next(error);
  }
});

const BOOLEAN_SETTINGS = ['enabled', 'allowCrud', 'semanticCache', 'modelRouting', 'crossProviderFallback', 'chatModelChoice', 'publicEnabled'];

router.patch('/settings', requireDeveloper, async (req, res, next) => {
  const body = req.body || {};
  const changes = {};
  BOOLEAN_SETTINGS.forEach((key) => {
    if (body[key] !== undefined) changes[key] = Boolean(body[key]);
  });
  if (body.provider !== undefined) {
    if (!PROVIDER_CHOICES.includes(body.provider)) return res.status(400).json({ message: `Provider must be one of ${PROVIDER_CHOICES.join(', ')}.` });
    changes.provider = body.provider;
  }
  if (body.model !== undefined) {
    const model = String(body.model).trim();
    if (model && !/^[a-z0-9][a-z0-9./\-]{2,80}$/i.test(model)) return res.status(400).json({ message: 'Model id looks invalid.' });
    changes.model = model;
  }
  const numeric = [['temperature', 0, 1], ['maxOutputTokens', 256, 8192], ['dailyLimitPerUser', 0, 5000], ['dailyLimit', 0, 100000], ['requestTimeoutMs', 5000, 120000]];
  for (const [key, min, max] of numeric) {
    if (body[key] === undefined) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value) || value < min || value > max) return res.status(400).json({ message: `${key} must be between ${min} and ${max}.` });
    changes[key] = value;
  }
  if (body.roleAccess !== undefined) {
    const parsed = policy.parse(body.roleAccess);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    changes.roleAccess = parsed.value;
  }
  try {
    const { updatedAt, ...stored } = await loadSettings();
    const doc = await AppSetting.findOneAndUpdate(
      { key: SETTINGS_KEY },
      { key: SETTINGS_KEY, value: { ...stored, ...changes }, updatedBy: req.user._id },
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true },
    ).lean();
    const settings = { ...DEFAULT_SETTINGS, ...doc.value, updatedAt: doc.updatedAt };
    return res.json({ settings, status: provider.safeStatus(settings), roleAccess: policy.describe(settings) });
  } catch (error) {
    return next(error);
  }
});

router.get('/settings/models', requireDeveloper, async (req, res) => {
  const providerId = String(req.query.provider || '');
  if (!provider.PROVIDERS[providerId]) return res.json({ models: [], live: false });
  try {
    return res.json({ models: await provider.listModels(providerId), live: true });
  } catch (error) {
    return res.json({ models: [], live: false, message: provider.sanitizeError(error).message });
  }
});

router.post('/settings/test', requireDeveloper, async (req, res) => {
  const settings = await loadSettings();
  const result = await provider.testConnection(settings);
  return res.status(result.ok ? 200 : 502).json(result);
});

router.get('/models', requireDeveloper, async (req, res, next) => {
  try {
    const settings = await loadSettings();
    const { status, roles, keys, caps } = routeDetails(settings);
    const report = await modelUsage.report({ route: status.route, roles, keys, days: 14, caps });
    res.json({
      ...report,
      router: { routing: status.routing, crossProvider: status.crossProvider, lightModel: status.lightModel },
      masterEnabled: provider.ENV.masterEnabled(),
      providers: provider.safeStatus(settings).providers,
      cache: cache.stats(),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/logs', requireDeveloper, async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.source) filter.source = String(req.query.source);
    if (req.query.role) filter.role = String(req.query.role);
    const size = Math.min(200, Math.max(1, Number(req.query.pageSize) || 25));
    const current = Math.max(1, Number(req.query.page) || 1);
    const [rows, total] = await Promise.all([
      VeraLog.find(filter).sort({ at: -1 }).skip((current - 1) * size).limit(size).lean(),
      VeraLog.countDocuments(filter),
    ]);
    res.json({ rows, total, page: current, pageSize: size });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
