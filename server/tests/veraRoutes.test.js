const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-for-hmac';
// Keys present, master switch off: nothing here may call a provider, and the tests
// check that a key's value never appears in a response.
['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'AUTOMATION_AGENT_ENABLED', 'VERA_ENABLED', 'AUTOMATION_AGENT_USER_LIMIT', 'AUTOMATION_AGENT_DAILY_LIMIT', 'VERA_USER_DAILY_LIMIT', 'VERA_DAILY_LIMIT'].forEach((name) => delete process.env[name]);
const SECRET_KEY = 'secret-groq-key-value';
process.env.GROQ_API_KEY = SECRET_KEY;

// In-memory stand-ins, so these tests never touch a database.
const stub = (relative, exports) => {
  const file = require.resolve(path.join('..', relative));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const lean = (value) => ({ lean: async () => value, select: () => lean(value) });
const settingsStore = new Map();
const logs = [];
const monthly = (values) => Array.from({ length: 12 }, (_, i) => values[i] ?? null);
const SHEETS = [{
  key: 'MEYCAUAYAN', name: 'MEYCAUAYAN RIVER', classInfo: 'CLASS C',
  periodLabels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  stations: [{ stnNo: 1, stnId: 'Perez Bridge', address: 'Pantoc', params: { 'DO (mg/L)': { monthly: monthly([3.35, 2.45]), avg: 2.9 } } }],
}];

stub('models/AppSetting.js', {
  findOne: ({ key }) => lean(settingsStore.get(key) || null),
  findOneAndUpdate: ({ key }, update) => {
    const doc = { key, value: update.value, updatedAt: new Date() };
    settingsStore.set(key, doc);
    return lean(doc);
  },
});
stub('models/WqmDataset.js', { findOne: ({ year }) => lean(year === 2026 ? { sheets: SHEETS, importedAt: new Date() } : null) });
stub('models/VeraLog.js', {
  create: async (row) => { logs.push(row); return row; },
  countDocuments: async (filter) => logs.filter((row) => !filter.userId || String(row.userId) === String(filter.userId)).length,
  find: () => ({ sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => logs.slice() }) }) }) }),
});
stub('middleware/authMiddleware.js', {
  protect: (req, res, next) => {
    const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ message: 'Not authorized' });
    req.user = { _id: `user-${role}-${req.get('x-test-user') || '1'}`, name: `Test ${role}`, role };
    return next();
  },
});

const veraRouter = require('../routes/vera');
const provider = require('../utils/vera/provider');

let server;
let base;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/vera', veraRouter);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/vera`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  delete process.env.GROQ_API_KEY;
});

const realFetch = global.fetch;
const call = async (method, url, { role, user, body } = {}) => {
  const res = await realFetch(`${base}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(role ? { 'x-test-role': role } : {}), ...(user ? { 'x-test-user': user } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

test.beforeEach(() => {
  settingsStore.clear();
  logs.length = 0;
  provider._resetRouter();
  // A route that reaches a provider here is a bug.
  global.fetch = async () => { throw new Error('no provider may be called in these tests'); };
});

test.afterEach(() => { global.fetch = realFetch; });

test('staff routes need a session; the public ones do not', async () => {
  assert.equal((await call('GET', '/status')).status, 401);
  assert.equal((await call('POST', '/chat', { body: { message: 'hi' } })).status, 401);
  assert.equal((await call('GET', '/settings')).status, 401);
  assert.equal((await call('GET', '/public-status')).status, 200);
});

test('the public pages are off until turned on', async () => {
  assert.deepEqual((await call('GET', '/public-status')).body, { enabled: false });
  assert.equal((await call('POST', '/public-chat', { body: { message: 'how do I sign in?' } })).status, 404);
});

test('turned on, a visitor gets help, no data, and is rate limited', async () => {
  const patched = await call('PATCH', '/settings', { role: 'developer', body: { publicEnabled: true } });
  assert.equal(patched.status, 200);
  const status = await call('GET', '/public-status');
  assert.equal(status.body.enabled, true);
  assert.ok(status.body.starterQuestions.length);

  const answer = await call('POST', '/public-chat', { body: { message: 'How do I request an account?', page: 'signin' } });
  assert.equal(answer.status, 200);
  assert.match(answer.body.answer, /pending/);
  assert.equal(answer.body.actions, undefined);
  assert.equal(logs.at(-1).action, 'public-chat');
  assert.equal(logs.at(-1).userId, undefined, 'a visitor is not identified');

  const data = await call('POST', '/public-chat', { body: { message: 'What is the latest DO at Meycauayan River?' } });
  assert.doesNotMatch(data.body.answer, /2\.45/, 'no monitoring figure reaches a visitor');

  let limited = null;
  for (let i = 0; i < 12 && !limited; i += 1) {
    const res = await call('POST', '/public-chat', { body: { message: `How do I sign in? ${i}` } });
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, 'the per-address limit applies');
});

test('a signed-in question is answered and logged without its text', async () => {
  const res = await call('POST', '/chat', { role: 'user', user: 'log', body: { message: 'What is the latest DO at Meycauayan River?', page: 'dashboard' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.source, 'fallback', 'the master switch is off');
  assert.match(res.body.answer, /2\.45/);
  const row = logs.at(-1);
  assert.equal(row.action, 'chat');
  assert.equal(row.source, 'fallback');
  assert.doesNotMatch(JSON.stringify(row), /Meycauayan/, 'neither the question nor the answer is stored');
});

test('the same message twice in a row is a double submit', async () => {
  const body = { message: 'How do I export data?' };
  assert.equal((await call('POST', '/chat', { role: 'user', user: 'dupe', body })).status, 200);
  assert.equal((await call('POST', '/chat', { role: 'user', user: 'dupe', body })).status, 429);
});

test('the daily limit stops a person', async () => {
  await call('PATCH', '/settings', { role: 'developer', body: { dailyLimitPerUser: 1 } });
  assert.equal((await call('POST', '/chat', { role: 'user', user: 'capped', body: { message: 'How do I export data?' } })).status, 200);
  const stopped = await call('POST', '/chat', { role: 'user', user: 'capped', body: { message: 'What does the Dashboard show?' } });
  assert.equal(stopped.status, 429);
  assert.match(stopped.body.message, /limit/);
});

test('VERA turned off answers nothing to staff', async () => {
  await call('PATCH', '/settings', { role: 'developer', body: { enabled: false } });
  assert.equal((await call('GET', '/status', { role: 'user' })).body.enabled, false);
  assert.equal((await call('POST', '/chat', { role: 'user', user: 'off', body: { message: 'hello there friend' } })).status, 503);
});

test('settings are for developers, and never carry a key', async () => {
  assert.equal((await call('GET', '/settings', { role: 'user' })).status, 403);
  assert.equal((await call('GET', '/settings', { role: 'admin' })).status, 403);
  assert.equal((await call('GET', '/models', { role: 'admin' })).status, 403);
  assert.equal((await call('GET', '/logs', { role: 'user' })).status, 403);
  const res = await call('GET', '/settings', { role: 'developer' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status.providers.find((p) => p.id === 'groq').keyPresent, true);
  assert.equal(res.body.status.masterEnabled, false);
  assert.equal(res.body.settings.publicEnabled, false);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(SECRET_KEY));
  assert.doesNotMatch(JSON.stringify((await call('GET', '/models', { role: 'developer' })).body), new RegExp(SECRET_KEY));
  assert.doesNotMatch(JSON.stringify((await call('GET', '/status', { role: 'developer' })).body), new RegExp(SECRET_KEY));
});

test('settings changes are validated', async () => {
  const bad = async (body) => (await call('PATCH', '/settings', { role: 'developer', body })).status;
  assert.equal(await bad({ provider: 'nonsense' }), 400);
  assert.equal(await bad({ model: 'bad model!' }), 400);
  assert.equal(await bad({ temperature: 9 }), 400);
  assert.equal(await bad({ roleAccess: { nobody: {} } }), 400);
  const good = await call('PATCH', '/settings', { role: 'developer', body: { provider: 'groq', model: 'openai/gpt-oss-120b', semanticCache: false, roleAccess: { user: { model: false } } } });
  assert.equal(good.status, 200);
  assert.equal(good.body.settings.model, 'openai/gpt-oss-120b');
  assert.equal(good.body.settings.semanticCache, false);
  assert.equal(good.body.roleAccess.find((r) => r.role === 'user').model, false);
});

test('the model picker is only offered where it can be used', async () => {
  assert.deepEqual((await call('GET', '/chat-models', { role: 'developer' })).body, { choice: false, models: [] }, 'master switch off');
  process.env.AUTOMATION_AGENT_ENABLED = 'true';
  try {
    assert.equal((await call('GET', '/chat-models', { role: 'user' })).body.choice, false, 'not for a viewer');
    const developer = await call('GET', '/chat-models', { role: 'developer' });
    assert.equal(developer.body.choice, true);
    assert.ok(developer.body.models.some((m) => m.provider === 'groq'));
    assert.doesNotMatch(JSON.stringify(developer.body), new RegExp(SECRET_KEY));
  } finally {
    delete process.env.AUTOMATION_AGENT_ENABLED;
  }
});

test('the Models and Logs tabs get what they read', async () => {
  await call('POST', '/chat', { role: 'user', user: 'tabs', body: { message: 'How do I export data?' } });
  const models = await call('GET', '/models', { role: 'developer' });
  assert.equal(models.status, 200);
  assert.ok(Array.isArray(models.body.models));
  assert.ok(models.body.cache && typeof models.body.cache.hits === 'number');
  assert.ok(models.body.totals);
  const log = await call('GET', '/logs', { role: 'developer' });
  assert.equal(log.status, 200);
  assert.ok(log.body.rows.length >= 1);
  assert.equal(typeof log.body.total, 'number');
});
