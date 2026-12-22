import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../runtime/app.mjs';
import { defaults } from '../server/reader.mjs';

const USER = '11111111-1111-4111-8111-111111111111';
const ENV = {
  SUPABASE_URL: 'https://supabase.example',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
  SUPABASE_SECRET_KEY: 'sb_secret_fixture',
  SUSTAIN_ALLOWED_EMAILS: 'reader@example.org',
};
const custom = { ...defaults(), topics: ['Green investment'], sort: 'newest' };
const missing = () => Response.json([]);
const stored = preferences => Response.json([{ preferences }]);
const inserted = () => new Response(null, { status: 201 });
const denied = () => Response.json({ code: '42501', message: 'private database detail' }, { status: 403 });

// Exercise both /api/me and the real Supabase client, replacing only its transport.
function fixture(...profileReplies) {
  const calls = [];
  const app = createApp({
    env: ENV,
    fetcher: async (input, options) => {
      const url = new URL(input), headers = new Headers(options.headers);
      if (url.pathname === '/auth/v1/user') {
        return Response.json({
          id: USER, email: 'reader@example.org',
          email_confirmed_at: headers.get('authorization') === 'Bearer verified' ? '2026-01-01' : null,
        });
      }
      if (url.pathname === '/rest/v1/sustain_saved_stories') return Response.json([]);
      if (url.pathname !== '/rest/v1/sustain_reader_preferences') throw new Error('Unexpected table');
      calls.push({ method: options.method, headers, query: url.searchParams, body: options.body && JSON.parse(options.body) });
      return profileReplies.shift() ?? denied();
    },
  });
  const me = (token = 'verified') => app(new Request('https://sustain.example/api/me', {
    headers: { Authorization: `Bearer ${token}`, 'oai-authenticated-user-id': 'forged-id' },
  }));
  return { me, calls };
}

test('a verified first visit creates private defaults once and reads the stored profile', async () => {
  const { me, calls } = fixture(missing(), inserted(), stored(defaults()), stored(defaults()));
  assert.equal((await me('unverified')).status, 401);
  assert.equal(calls.length, 0);
  for (let visit = 0; visit < 2; visit++) {
    const response = await me();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { preferences: defaults(), saved: [] });
  }
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'GET', 'GET']);
  for (const call of calls) {
    assert.equal(call.headers.get('apikey'), ENV.SUPABASE_SECRET_KEY);
    if (call.method === 'GET') assert.equal(call.query.get('user_id'), `eq.${USER}`);
  }
  const { body, query, headers } = calls[1];
  assert.equal(body.user_id, USER);
  assert.deepEqual(body.preferences, defaults());
  assert.ok(Number.isSafeInteger(body.updated_at) && body.updated_at > 0);
  assert.equal(query.get('on_conflict'), 'user_id');
  assert.match(headers.get('prefer'), /resolution=ignore-duplicates/);
});

test('existing preferences are returned without a write', async () => {
  const { me, calls } = fixture(stored(custom));
  const response = await me();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).preferences, custom);
  assert.deepEqual(calls.map(call => call.method), ['GET']);
});

test('a concurrent edit between the empty read and insert wins over defaults', async () => {
  const { me, calls } = fixture(missing(), inserted(), stored(custom));
  const response = await me();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).preferences, custom);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'GET']);
  assert.match(calls[1].headers.get('prefer'), /resolution=ignore-duplicates/);
});

test('profile failures never report unsaved defaults as a successful first visit', async () => {
  for (const replies of [
    [denied()],
    [missing(), denied()],
    [missing(), inserted(), denied()],
    [missing(), inserted(), missing()],
  ]) {
    const { me, calls } = fixture(...replies);
    const response = await me();
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private database detail|preferences|sb_secret/);
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST', 'GET'].slice(0, replies.length));
  }
});
