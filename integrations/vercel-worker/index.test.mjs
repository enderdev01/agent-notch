import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { Session } from './index.mjs';

const secret = 'a'.repeat(64);
const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))).toString('hex');
const url = 'https://worker.test';
function setup() {
  const values = new Map();
  const storage = {
    async get(k) { return values.get(k); },
    async put(k, v) { if (typeof k === 'object') Object.entries(k).forEach(([a,b]) => values.set(a,b)); else values.set(k,v); },
    async deleteAll() { values.clear(); }, async setAlarm() {}, async deleteAlarm() {}
  };
  const state = { storage, blockConcurrencyWhile: fn => fn(), waitUntil: () => {} };
  return { session: new Session(state, { VERCEL_CLIENT_ID:'id', VERCEL_CLIENT_SECRET:'secret', VERCEL_REDIRECT_URI:'https://worker.test/callback' }), values };
}
const req = (path, options) => new Request(url + path, options);

test('pairing rejects unauthorized access and callback replay', async () => {
  const { session } = setup();
  assert.equal((await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}))).status, 200);
  assert.equal((await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}))).status, 409);
  assert.equal((await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + 'b'.repeat(64)}}))).status, 401);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({access_token:'private', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
  try {
    assert.equal((await session.fetch(req('/callback?code=example'))).status, 200);
    assert.equal((await session.fetch(req('/callback?code=example'))).status, 400);
    const result = await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    assert.deepEqual(await result.json(), {status:'connected'});
    assert.equal((await session.fetch(req('/disconnect', {method:'POST',headers:{Authorization:'Bearer ' + secret}}))).status, 200);
    assert.equal((await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}))).status, 401);
  } finally { globalThis.fetch = oldFetch; }
});

test('expired pairing deletes an unclaimed authorization', async () => {
  const { session, values } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  values.set('expires', Date.now() - 1);
  values.set('token', 'private');
  assert.equal((await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}))).status, 410);
  assert.equal(values.size, 0);
});

test('a personal account installs with team_id null and calls Vercel without teamId', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname === '/v2/oauth/access_token') return Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id: null});
    assert.equal(url.pathname, '/v6/deployments');
    assert.equal(url.searchParams.get('teamId'), null);
    return Response.json({deployments: [], pagination: {next: null}});
  };
  try {
    assert.equal((await session.fetch(req('/callback?code=example'))).status, 200);
    await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    assert.equal((await session.fetch(req('/deployments', {headers:{Authorization:'Bearer ' + secret}}))).status, 200);
  } finally { globalThis.fetch = oldFetch; }
});

test('a failing token exchange answers 502 instead of throwing a 1101', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('network down'); };
  try {
    const response = await session.fetch(req('/callback?code=example'));
    assert.equal(response.status, 502);
    assert.match(response.headers.get('Content-Type') ?? '', /text\/html/);
    assert.match(await response.text(), /could not be completed/);
  } finally { globalThis.fetch = oldFetch; }
});

test('a non-JSON authorization response answers 502 instead of throwing', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>nope</html>', {status: 200, headers: {'Content-Type': 'text/html'}});
  try {
    const response = await session.fetch(req('/callback?code=example'));
    assert.equal(response.status, 502);
    assert.match(await response.text(), /Unexpected response from Vercel/);
  } finally { globalThis.fetch = oldFetch; }
});

test('a redirect from Vercel is refused instead of followed', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, {status: 302, headers: {Location: 'https://evil.test/'}});
  try {
    const response = await session.fetch(req('/callback?code=example'));
    assert.equal(response.status, 502);
    assert.match(await response.text(), /Vercel rejected the connection/);
  } finally { globalThis.fetch = oldFetch; }
});

test('disconnect revokes the Vercel token with client credentials', async () => {
  let revoked = null;
  const { session, values } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/v2/oauth/access_token') return Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
    if (url.pathname === '/login/oauth/token/revoke') {
      revoked = { auth: options.headers.Authorization, token: new URLSearchParams(options.body).get('token') };
      return new Response(null, {status: 200});
    }
    throw new Error('unexpected request: ' + url.pathname);
  };
  try {
    assert.equal((await session.fetch(req('/callback?code=example'))).status, 200);
    await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    values.set('shortToken', {value:'private-token', expiresAt:Date.now() + 3600_000});
    assert.equal((await session.fetch(req('/disconnect', {method:'POST', headers:{Authorization:'Bearer ' + secret}}))).status, 200);
    assert.equal(revoked.token, 'private-token');
    assert.match(revoked.auth, /^Basic /);
    assert.equal((await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}))).status, 401);
  } finally { globalThis.fetch = oldFetch; }
});

test('the callback renders a human page, including for an expired session', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
  try {
    const success = await session.fetch(req('/callback?code=example'));
    assert.equal(success.status, 200);
    assert.match(success.headers.get('Content-Type') ?? '', /text\/html/);
    assert.match(success.headers.get('Content-Security-Policy') ?? '', /style-src 'unsafe-inline'/);
    const html = await success.text();
    assert.match(html, /Agent Notch is connected/);
    assert.match(html, /close this tab/);
    assert.doesNotMatch(html, /private-token/);

    const replay = await session.fetch(req('/callback?code=example'));
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /This connection expired/);
  } finally { globalThis.fetch = oldFetch; }
});

test('disconnect still succeeds when revocation throws', async () => {
  const { session, values } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const path = new URL(input).pathname;
    if (path === '/v2/oauth/access_token') return Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
    if (path === '/login/oauth/token/revoke') throw new TypeError('network down');
    throw new Error('unexpected request: ' + path);
  };
  try {
    assert.equal((await session.fetch(req('/callback?code=example'))).status, 200);
    await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    values.set('shortToken', {value:'private-token', expiresAt:Date.now() + 3600_000});
    assert.equal((await session.fetch(req('/disconnect', {method:'POST', headers:{Authorization:'Bearer ' + secret}}))).status, 200);
    assert.equal((await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}))).status, 401);
  } finally { globalThis.fetch = oldFetch; }
});

test('deployments proxy scopes Vercel requests and never returns its token', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname === '/v2/oauth/access_token') return Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
    assert.equal(url.origin, 'https://api.vercel.com');
    assert.equal(url.searchParams.get('teamId'), 'team_123');
    assert.equal(url.searchParams.get('target'), 'production');
    return Response.json({deployments: [], pagination: {next: null}});
  };
  try {
    await session.fetch(req('/callback?code=example'));
    await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    const response = await session.fetch(req('/deployments?until=123', {headers:{Authorization:'Bearer ' + secret}}));
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /private-token/);
  } finally { globalThis.fetch = oldFetch; }
});


test('an expired Vercel token asks the client to reconnect and the callback is hardened', async () => {
  const { session } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname === '/v2/oauth/access_token') return Response.json({access_token:'private-token', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
    return new Response('unauthorized', {status: 401});
  };
  try {
    const callback = await session.fetch(req('/callback?code=example'));
    assert.equal(callback.headers.get('X-Content-Type-Options'), 'nosniff');
    await session.fetch(req('/status', {headers:{Authorization:'Bearer ' + secret}}));
    const response = await session.fetch(req('/deployments', {headers:{Authorization:'Bearer ' + secret}}));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {error: 'Expired'});
  } finally { globalThis.fetch = oldFetch; }
});

test('router rejects invalid state and rate-limited clients', async () => {
  assert.equal((await worker.fetch(req('/status?state=no'), {})).status, 400);
  const env = { RATE_LIMITER: { limit: async () => ({ success: false }) } };
  const limited = req('/status?state=' + 'a'.repeat(64), {headers:{'CF-Connecting-IP':'192.0.2.1'}});
  assert.equal((await worker.fetch(limited, env)).status, 429);
});

test('simulated installation stays isolated across devices and does not leak metadata', async () => {
  const devices = new Map();
  const env = {
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    SESSIONS: {
      idFromName: id => id,
      get(id) {
        if (!devices.has(id)) devices.set(id, setup().session);
        return devices.get(id);
      }
    }
  };
  const stateA = '1'.repeat(64), stateB = '2'.repeat(64);
  const call = (path, state, options = {}) => worker.fetch(req(`${path}?state=${state}`, {
    ...options, headers: {'CF-Connecting-IP':'192.0.2.1', ...options.headers}
  }), env);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    // Workers rejects "error"; manual is the only way to refuse redirects at the edge.
    assert.equal(options.redirect, 'manual');
    const path = new URL(input).pathname;
    if (path === '/v2/oauth/access_token') return Response.json({access_token:'server-secret', installation_id:'icfg_test', expires_in:3600, team_id:'team_123'});
    if (path === '/login/oauth/token/revoke') return new Response(null, {status: 200});
    assert.equal(options.headers.Authorization, 'Bearer server-secret');
    return Response.json({deployments:[{uid:'dpl_1',name:'demo',state:'BUILDING',meta:{githubRepo:'repo',privateField:'sensitive'},secret:'sensitive'}],pagination:{next:null}});
  };
  try {
    assert.equal((await call('/start', stateA, {method:'POST', headers:{'X-Pairing-Challenge':challenge}})).status, 200);
    assert.equal((await call('/start', stateB, {method:'POST', headers:{'X-Pairing-Challenge':'b'.repeat(64)}})).status, 200);
    assert.equal((await call('/status', stateB, {headers:{Authorization:'Bearer ' + secret}})).status, 401);
    const callback = req(`/callback?state=${stateA}&code=example`, {headers:{'CF-Connecting-IP':'192.0.2.1'}});
    assert.equal((await worker.fetch(callback, env)).status, 200);
    assert.deepEqual(await (await call('/status', stateA, {headers:{Authorization:'Bearer ' + secret}})).json(), {status:'connected'});
    const data = await (await call('/deployments', stateA, {headers:{Authorization:'Bearer ' + secret}})).text();
    assert.match(data, /dpl_1/);
    assert.doesNotMatch(data, /server-secret|sensitive/);
    assert.equal((await call('/disconnect', stateA, {method:'POST', headers:{Authorization:'Bearer ' + secret}})).status, 200);
    assert.equal((await call('/status', stateA, {headers:{Authorization:'Bearer ' + secret}})).status, 401);
  } finally { globalThis.fetch = previousFetch; }
});

const client = { headers: { Authorization: 'Bearer ' + secret } };
const poll = session => session.fetch(req('/deployments', client));
const paired = (values, data) => Object.entries({ challenge, claimed: true, ...data }).forEach(([k,v]) => values.set(k,v));
const feed = () => Response.json({deployments: [], pagination: {next: null}});

test('new pairing stores identity only and shares a cached short-lived token across polls', async t => {
  const { session, values } = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const path = new URL(input).pathname;
    if (path === '/v2/oauth/access_token') {
      const form = new URLSearchParams(options.body);
      if (form.get('code')) return Response.json({access_token:'unused-exchange-token', installation_id:'icfg_test', team_id:'team_123'});
      calls++;
      assert.equal(form.get('grant_type'), 'client_credentials');
      assert.equal(form.get('client_id'), 'id');
      assert.equal(form.get('client_secret'), 'secret');
      assert.equal(form.get('installation_id'), 'icfg_test');
      assert.equal(form.has('scope'), false);
      return Response.json({access_token:'short-' + calls, expires_in:600, installation_id:'icfg_test'});
    }
    assert.equal(path, '/v6/deployments');
    assert.equal(new URL(input).searchParams.get('teamId'), 'team_123');
    assert.equal(options.headers.Authorization, 'Bearer short-' + calls);
    return feed();
  });
  assert.equal((await session.fetch(req('/callback?code=example'))).status, 200);
  assert.equal(values.has('token'), false);
  assert.equal(values.get('installationId'), 'icfg_test');
  assert.equal(calls, 0);
  assert.equal((await session.fetch(req('/status', client))).status, 200);
  const parallel = await Promise.all([poll(session), poll(session)]);
  assert.deepEqual(parallel.map(r => r.status), [200, 200]);
  assert.equal(calls, 1);
  assert.equal((await poll(session)).status, 200);
  assert.equal(calls, 1);
  // A fresh object instance can keep using the persisted cache.
  assert.equal((await poll(new Session(session.state, session.env))).status, 200);
  assert.equal(calls, 1);
  values.get('shortToken').expiresAt = Date.now() + 30_000;
  assert.equal((await poll(session)).status, 200);
  assert.equal(calls, 2);
});

test('old sessions keep their exact legacy authorization until reconnect is required', async t => {
  const {session, values} = setup();
  paired(values, {token: 'legacy-token', team:'team_123'});
  let unauthorized = false;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.pathname, '/v6/deployments');
    assert.equal(url.searchParams.get('teamId'), 'team_123');
    assert.equal(options.headers.Authorization, 'Bearer legacy-token');
    return unauthorized ? new Response(null, {status:401}) : feed();
  });
  assert.equal((await poll(session)).status, 200);
  unauthorized = true;
  assert.equal((await poll(session)).status, 401);
  assert.equal(values.has('installationId'), false);
});

test('a rejected short token refreshes once and preserves personal-account scope', async t => {
  const {session, values} = setup();
  paired(values, {installationId:'icfg_test', team:'', shortToken:{value:'rejected', expiresAt:Date.now() + 3600_000}});
  let issued = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/v2/oauth/access_token') {
      issued++;
      return Response.json({access_token:'replacement', expires_in:3600});
    }
    assert.equal(url.searchParams.has('teamId'), false);
    return options.headers.Authorization === 'Bearer rejected' ? new Response(null, {status:401}) : feed();
  });
  assert.equal((await poll(session)).status, 200);
  assert.equal(issued, 1);
});

test('invalid grants ask for reconnect; upstream errors do not', async t => {
  const {session, values} = setup();
  paired(values, {installationId:'icfg_test', team:''});
  let response;
  t.mock.method(globalThis, 'fetch', async input => {
    assert.equal(new URL(input).pathname, '/v2/oauth/access_token');
    return response;
  });
  response = Response.json({error:{code:'invalid_client'}}, {status:401});
  assert.equal((await poll(session)).status, 502);
  response = Response.json({error:{code:'invalid_grant'}}, {status:400});
  assert.equal((await poll(session)).status, 401);
  response = Response.json({}, {status:429});
  assert.equal((await poll(session)).status, 429);
});

test('disconnect during a refresh does not restore the session or poll Vercel', async t => {
  const {session, values} = setup();
  paired(values, {installationId:'icfg_test', team:''});
  let started, resolve;
  const requested = new Promise(r => { started = r; });
  const response = new Promise(r => { resolve = r; });
  let revoked = false;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const path = new URL(input).pathname;
    if (path === '/v2/oauth/access_token') { started(); return response; }
    assert.equal(path, '/login/oauth/token/revoke');
    assert.equal(new URLSearchParams(options.body).get('token'), 'short');
    revoked = true;
    return new Response(null, {status:200});
  });
  const pending = poll(session);
  await requested;
  assert.equal((await session.fetch(req('/disconnect', {method:'POST', ...client}))).status, 200);
  resolve(Response.json({access_token:'short', expires_in:3600}));
  assert.equal((await pending).status, 401);
  assert.equal(values.size, 0);
  assert.equal(revoked, true);
});

test('new authorization without an installation ID is not saved as a legacy session', async t => {
  const {session, values} = setup();
  await session.fetch(req('/start', {method:'POST', headers:{'X-Pairing-Challenge':challenge}}));
  t.mock.method(globalThis, 'fetch', async () => Response.json({access_token:'old', team_id:'team_123'}));
  assert.equal((await session.fetch(req('/callback?code=example'))).status, 502);
  assert.equal(values.has('token'), false);
  assert.equal(values.has('installationId'), false);
});

test('temporary refresh failure backs off; cached tokens are never used after expiry', async t => {
  const {session, values} = setup();
  paired(values, {installationId:'icfg_test', team:'', shortToken:{value:'nearly-expired', expiresAt:Date.now() + 30_000}});
  let refreshes = 0, polls = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (new URL(input).pathname === '/v2/oauth/access_token') {
      refreshes++;
      return new Response(null, {status:503});
    }
    polls++;
    assert.equal(options.headers.Authorization, 'Bearer nearly-expired');
    return feed();
  });
  assert.equal((await poll(session)).status, 200);
  assert.equal((await poll(session)).status, 200);
  values.get('shortToken').expiresAt = Date.now() - 1;
  assert.equal((await poll(session)).status, 502);
  assert.equal(refreshes, 1);
  assert.equal(polls, 2);
});
