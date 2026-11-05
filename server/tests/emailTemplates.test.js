const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveClientBaseUrl, forgotPasswordTemplate } = require('../templates/emailTemplates');

const LIVE = 'https://embr3-onlinesystems.cloud/water-quality-monitoring';

test('a production server without CLIENT_URL links to the live site', () => {
  assert.equal(resolveClientBaseUrl({ NODE_ENV: 'production' }), LIVE);
});

test('an unset CLIENT_URL never falls back to localhost', () => {
  assert.equal(resolveClientBaseUrl({}), LIVE);
  assert.equal(resolveClientBaseUrl({ CLIENT_URL: '   ' }), LIVE);
});

test('production ignores local and private CLIENT_URL values', () => {
  for (const CLIENT_URL of [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
    'http://10.0.0.5:5173',
    'http://192.168.1.20:5173',
    'http://172.16.0.5:5173',
  ]) {
    assert.equal(resolveClientBaseUrl({ NODE_ENV: 'production', CLIENT_URL }), LIVE, CLIENT_URL);
  }
});

test('development keeps its local CLIENT_URL', () => {
  assert.equal(
    resolveClientBaseUrl({ CLIENT_URL: 'http://localhost:5173' }),
    'http://localhost:5173/water-quality-monitoring',
  );
  assert.equal(
    resolveClientBaseUrl({ CLIENT_URL: 'http://10.0.0.5:5173/' }),
    'http://10.0.0.5:5173/water-quality-monitoring',
  );
});

test('a public CLIENT_URL is honoured in production', () => {
  assert.equal(
    resolveClientBaseUrl({ NODE_ENV: 'production', CLIENT_URL: 'https://wqms.example.org/' }),
    'https://wqms.example.org/water-quality-monitoring',
  );
});

test('a public address that merely resembles a private one is kept', () => {
  assert.equal(
    resolveClientBaseUrl({ NODE_ENV: 'production', CLIENT_URL: 'https://172.32.0.5' }),
    'https://172.32.0.5/water-quality-monitoring',
  );
});

test('a CLIENT_URL that is not an http(s) URL is ignored', () => {
  assert.equal(resolveClientBaseUrl({ CLIENT_URL: 'embr3-onlinesystems.cloud' }), LIVE);
  assert.equal(resolveClientBaseUrl({ CLIENT_URL: 'localhost:5173' }), LIVE);
});

test('the base path is not doubled and can be disabled', () => {
  assert.equal(resolveClientBaseUrl({ CLIENT_URL: LIVE, NODE_ENV: 'production' }), LIVE);
  assert.equal(
    resolveClientBaseUrl({ CLIENT_URL: 'https://wqms.example.org', CLIENT_BASE_PATH: '' }),
    'https://wqms.example.org',
  );
});

test('the reset email links to the route and escapes the account name', () => {
  const token = 'a'.repeat(64);
  const { html } = forgotPasswordTemplate({ name: '<a href="https://evil.test">Bob</a>', resetToken: token });

  assert.match(html, new RegExp(`href="[^"]+/water-quality-monitoring/reset-password/${token}"`));
  assert.doesNotMatch(html, /href="https:\/\/evil\.test"/);
  assert.match(html, /&lt;a href=&quot;https:\/\/evil\.test&quot;&gt;Bob&lt;\/a&gt;/);
});
