import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGithubCore } from '../src/github-core';

type Res = { status: number; body: any; headers?: any };

/** A core with fake tokens against a fake GitHub; `calls` records which token made which request. */
function make(tokens: string | undefined, handler: (token: string, method: string, path: string) => Res, now?: () => number) {
  const calls: { token: string; method: string; path: string }[] = [];
  const core = createGithubCore({
    token: tokens,
    allowedRepos: new Set(['*']),
    writeRepos: new Set(['*']),
    allowDefaultBranchWrites: false,
    now,
    send: async (token, method, path) => {
      calls.push({ token, method, path });
      return handler(token, method, path);
    },
  });
  const used = () => {
    const t = calls.map((c) => c.token);
    calls.length = 0;
    return t;
  };
  return { core, calls, used };
}

const ok: Res = { status: 200, body: {} };
const missing: Res = { status: 404, body: { message: 'Not Found' } };

test('a comma-separated GITHUB_TOKEN is split, blanks dropped, and the first token is the default', async () => {
  const { core, used } = make(' tokA ,, tokB ', () => ok);
  assert.equal(core.tokenCount, 2);
  assert.equal((await core.githubRequest('GET', '/user')).status, 200);
  assert.deepEqual(used(), ['tokA']);
});

test('a token that cannot reach a repo is skipped, and the one that works is remembered per repo and per owner', async () => {
  const { core, used } = make('tokA,tokB', (token, _m, path) => {
    const isO2 = path.startsWith('/repos/o2/');
    return token === 'tokA' ? (isO2 ? missing : ok) : isO2 ? ok : missing;
  });
  assert.equal((await core.githubRequest('GET', '/repos/o2/r/contents/x')).status, 200);
  assert.deepEqual(used(), ['tokA', 'tokB']);
  await core.githubRequest('GET', '/repos/o2/r/pulls');
  assert.deepEqual(used(), ['tokB'], 'repo hint');
  await core.githubRequest('GET', '/repos/o2/other');
  assert.deepEqual(used(), ['tokB'], 'owner hint');
  await core.githubRequest('GET', '/repos/o1/r');
  assert.deepEqual(used(), ['tokA'], 'another owner starts from the default token again');
});

test('writes move on to the next token too (a refused write changed nothing)', async () => {
  const { core, used } = make('tokA,tokB', (token) => (token === 'tokA' ? { status: 403, body: { message: 'Resource not accessible by personal access token' } } : { status: 201, body: {} }));
  const res = await core.githubRequest('PUT', '/repos/o/r/contents/a.txt', { content: 'x' });
  assert.equal(res.status, 201);
  assert.deepEqual(used(), ['tokA', 'tokB']);
});

test('a rejected token (401) rests 10 minutes, then is tried again', async () => {
  let t = 1_000_000;
  const { core, used } = make('tokA,tokB', (token) => (token === 'tokA' ? { status: 401, body: { message: 'Bad credentials' } } : ok), () => t);
  await core.githubRequest('GET', '/repos/o/r');
  assert.deepEqual(used(), ['tokA', 'tokB']);
  await core.githubRequest('GET', '/repos/p/r');
  assert.deepEqual(used(), ['tokB'], 'tokA is resting, so tokB goes first');
  assert.equal(core.githubTokenStatus()[0].state, 'resting');
  t += 601_000;
  await core.githubRequest('GET', '/repos/q/r');
  assert.deepEqual(used(), ['tokA', 'tokB'], 'rest is over');
});

test('a rate-limited token (429 with Retry-After) is skipped until the limit should have cleared', async () => {
  let t = 5_000_000;
  const { core, used } = make('tokA,tokB', (token) => (token === 'tokA' ? { status: 429, body: {}, headers: { 'retry-after': '30' } } : ok), () => t);
  await core.githubRequest('GET', '/repos/o/r');
  assert.deepEqual(used(), ['tokA', 'tokB']);
  await core.githubRequest('GET', '/repos/p/r');
  assert.deepEqual(used(), ['tokB']);
  t += 31_000;
  await core.githubRequest('GET', '/repos/q/r');
  assert.deepEqual(used(), ['tokA', 'tokB']);
});

test('a 403 with x-ratelimit-remaining 0 counts as a rate limit and rests until the reset time', async () => {
  const t = 9_000_000;
  const reset = String(Math.floor(t / 1000) + 120);
  const { core, used } = make('tokA,tokB', (token) => (token === 'tokA' ? { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } } : ok), () => t);
  await core.githubRequest('GET', '/repos/o/r');
  used();
  const st = core.githubTokenStatus()[0];
  assert.equal(st.state, 'resting');
  assert.equal(st.resting_for_seconds, 120);
});

test('validation errors, conflicts and server errors are returned as they are, never retried on another token', async () => {
  for (const status of [422, 409, 500, 502]) {
    const { core, used } = make('tokA,tokB', () => ({ status, body: { message: 'x' } }));
    const res = await core.githubRequest('POST', '/repos/o/r/pulls', {});
    assert.equal(res.status, status);
    assert.deepEqual(used(), ['tokA'], `status ${status}`);
  }
});

test('when every token is turned away the most informative answer is returned', async () => {
  const { core, used } = make('tokA,tokB,tokC', (token) => (token === 'tokA' ? { status: 401, body: { message: 'Bad credentials' } } : missing));
  const res = await core.githubRequest('GET', '/repos/o/nope');
  assert.equal(res.status, 404, 'a 404 says more than a bad-token 401');
  assert.deepEqual(used(), ['tokA', 'tokB', 'tokC']);

  const all401 = make('tokA,tokB', () => ({ status: 401, body: { message: 'Bad credentials' } }));
  assert.equal((await all401.core.githubRequest('GET', '/repos/o/r')).status, 401);
});

test('a single token behaves as before: one call, even when it answers 401 or 404', async () => {
  const a = make('only', () => ({ status: 401, body: {} }));
  assert.equal((await a.core.githubRequest('GET', '/repos/o/r')).status, 401);
  assert.deepEqual(a.used(), ['only']);
  const b = make('only', () => missing);
  assert.equal((await b.core.githubRequest('GET', '/repos/o/r/contents/x')).status, 404);
  assert.deepEqual(b.used(), ['only']);
});

test('token status never contains a token', async () => {
  const { core } = make('tokSECRETa,tokSECRETb', () => ok);
  await core.githubRequest('GET', '/repos/o/r');
  const out = JSON.stringify(core.githubTokenStatus());
  assert.ok(!/tokSECRET/.test(out));
  assert.equal(core.githubTokenStatus().length, 2);
});

test('a placeholder or empty GITHUB_TOKEN means no token: calls fail with a clear message instead of sending a fake one', async () => {
  for (const raw of ['not_set', '', undefined, ' , ']) {
    const { core, calls } = make(raw, () => ok);
    assert.equal(core.tokenCount, 0);
    await assert.rejects(() => core.githubRequest('GET', '/user'), /GITHUB_TOKEN has no usable token/);
    assert.equal(calls.length, 0);
  }
});
