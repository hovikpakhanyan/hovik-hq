import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import publisher from '../netlify/functions/publisher.mjs';

const secret = 'super-secret-value';
process.env.HQ_RESOURCE_URL = 'https://hq.hovikp.com';
process.env.HQ_OAUTH_CLIENT_ID = 'hq-client';
process.env.HQ_OWNER_BOOTSTRAP_CODE = 'owner-bootstrap-secret';
process.env.HQ_OAUTH_REDIRECT_URIS = 'https://connector.example/callback';
process.env.HQ_PUBLISHER_DATABASE_URL = `postgresql://hq_publisher.zjsvrfudkigjvvhlehdh:${secret}@127.0.0.1:1/postgres?sslmode=require`;

const challenge = createHash('sha256').update('verifier-value').digest('base64url');

function authorizeUrl(extra = '') {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'hq-client',
    redirect_uri: 'https://connector.example/callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'research.publish',
    state: '<script>'
  });
  return 'https://hq.hovikp.com/oauth/authorize?' + params.toString() + extra;
}

test('browser authorize GET returns a consent form and keeps the owner code out of the URL', async () => {
  const res = await publisher(new Request(authorizeUrl()));
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(html.includes('owner-bootstrap-secret'), false);
  assert.equal(html.includes(secret), false);
  assert.equal(html.includes('action="/oauth/authorize"'), true);
  assert.equal(html.includes('action="/oauth/authorize?'), false);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('https://connector.example/callback'), true);
});

test('a bootstrap secret in the authorize query is rejected and not reflected', async () => {
  const res = await publisher(new Request(authorizeUrl('&bootstrap=owner-bootstrap-secret')));
  const text = await res.text();
  assert.equal(res.status, 400);
  assert.equal(text.includes('owner-bootstrap-secret'), false);
  assert.match(text, /bootstrap_in_query/);
});

test('an oversized token body is 413 and the reader is not turned into a database call', async () => {
  const res = await publisher(new Request('https://hq.hovikp.com/oauth/token', {
    method: 'POST',
    body: 'x'.repeat(300000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  }));
  const text = await res.text();
  assert.equal(res.status, 413);
  assert.match(text, /"error":"oversize"/);
  assert.equal(text.includes(secret), false);
});

test('mcp without a bearer advertises protected-resource metadata', async () => {
  const res = await publisher(new Request('https://hq.hovikp.com/mcp', {
    method: 'POST',
    body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
    headers: { 'content-type': 'application/json' }
  }));
  const header = res.headers.get('www-authenticate');
  assert.equal(res.status, 401);
  assert.match(header, /resource_metadata="https:\/\/hq\.hovikp\.com\/\.well-known\/oauth-protected-resource"/);
  assert.match(header, /scope="research\.publish research\.status\.read records\.read records\.write"/);
});

test('a database failure is a generic unavailable response', async () => {
  const res = await publisher(new Request('https://hq.hovikp.com/oauth/token', {
    method: 'POST',
    body: 'grant_type=refresh_token&client_id=hq-client&refresh_token=nope',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  }));
  const text = await res.text();
  assert.equal(res.status, 503);
  assert.match(text, /"error":"unavailable"/);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('ECONNREFUSED'), false);
  assert.equal(text.includes('127.0.0.1'), false);
});

test('the service-role database url is refused before a connection', async () => {
  const previous = process.env.HQ_PUBLISHER_DATABASE_URL;
  process.env.HQ_PUBLISHER_DATABASE_URL = `postgresql://service_role.zjsvrfudkigjvvhlehdh:${secret}@127.0.0.1:1/postgres?sslmode=require`;
  const res = await publisher(new Request('https://hq.hovikp.com/.well-known/oauth-protected-resource'));
  const text = await res.text();
  process.env.HQ_PUBLISHER_DATABASE_URL = previous;
  assert.equal(res.status, 503);
  assert.match(text, /publisher_role_required/);
  assert.equal(text.includes(secret), false);
});

test('the key page GET is a no-store owner form without secrets', async () => {
  const res = await publisher(new Request('https://hq.hovikp.com/publisher/keys'));
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(html.includes('owner-bootstrap-secret'), false);
  assert.equal(html.includes(secret), false);
  assert.equal(html.includes('action="/publisher/keys"'), true);
  assert.equal(html.includes('type="password" name="bootstrap"'), true);
});

test('the key page refuses a cross-site post and a code in the query', async () => {
  const cross = await publisher(new Request('https://hq.hovikp.com/publisher/keys', {
    method: 'POST',
    body: 'action=issue&client=grok-bot&bootstrap=owner-bootstrap-secret',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }
  }));
  assert.equal(cross.status, 403);
  const query = await publisher(new Request('https://hq.hovikp.com/publisher/keys?bootstrap=owner-bootstrap-secret'));
  assert.equal(query.status, 400);
  assert.equal((await query.text()).includes('owner-bootstrap-secret'), false);
});

test('consent permits only the exact approved Claude callback', async () => {
  const prior = process.env.HQ_OAUTH_REDIRECT_URIS;
  const callbacks = ['https://claude.ai/api/mcp/auth_callback','https://claude.com/api/mcp/auth_callback'];
  process.env.HQ_OAUTH_REDIRECT_URIS = [prior,...callbacks].join(',');
  const sameOrigin = "form-action 'self'";
  const policy = res => res.headers.get('content-security-policy').split(';').map(s => s.trim()).find(s=>s.startsWith('form-action'));
  try {
    for (const callback of callbacks) {
      const url = new URL(authorizeUrl());
      url.searchParams.set('redirect_uri',callback);
      const res = await publisher(new Request(url));
      assert.equal(res.status,200);
      assert.equal(policy(res),`${sameOrigin} ${callback}`);
      assert.equal(res.headers.get('referrer-policy'),'no-referrer');
      assert.match(await res.text(),/action="\/oauth\/authorize"/);
    }
    for (const callback of ['https://claude.ai/another-path','https://claude.ai.example.com/api/mcp/auth_callback','https://claude.ai/api/mcp/auth_callback?different=1']) {
      const url = new URL(authorizeUrl());
      url.searchParams.set('redirect_uri',callback);
      const res = await publisher(new Request(url));
      assert.equal(res.status,400);
      assert.equal((await res.json()).error,'invalid_redirect');
    }
    assert.equal(policy(await publisher(new Request(authorizeUrl()))),sameOrigin);
    assert.equal(policy(await publisher(new Request('https://hq.hovikp.com/publisher/keys'))),sameOrigin);
  } finally {
    process.env.HQ_OAUTH_REDIRECT_URIS = prior;
  }
});

test('Claude consent uses GET on the return trip, and retains the narrow policy after a wrong code', async (t) => {
  const callback = 'https://claude.ai/api/mcp/auth_callback';
  const client = 'hqc_test-registered-client';
  let stored = false;
  const {default:pg} = await import('pg');
  t.mock.method(pg.Pool.prototype,'query',async (sql,args) => {
    if (sql.includes('oauth_client_get')) {
      assert.equal(args[0],client);
      return {rows:[{client_id:client,client_name:'Claude',redirect_uris:[callback],scopes:['records.read','records.write']}]};
    }
    if (sql.includes('oauth_hit')) return {rows:[{ok:true}]};
    if (sql.includes('owner_code_check')) return {rows:[{ok:false}]};
    if (sql.includes('oauth_save_code')) {stored=true; return {rows:[]};}
    assert.fail('unexpected query');
  });
  const post = bootstrap => publisher(new Request('https://hq.hovikp.com/oauth/authorize',{
    method:'POST',body:new URLSearchParams({client_id:client,redirect_uri:callback,code_challenge:challenge,code_challenge_method:'S256',scope:'records.read records.write',state:'test-state',bootstrap})
  }));
  const denied=await post('wrong');
  assert.equal(denied.status,401);
  assert.equal(stored,false);
  assert.match(denied.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai\/api\/mcp\/auth_callback;/);
  const accepted=await post('owner-bootstrap-secret');
  assert.equal(accepted.status,303);
  assert.equal(stored,true);
  const loc=new URL(accepted.headers.get('location'));
  assert.equal(loc.origin+loc.pathname,callback);
  assert.deepEqual([...loc.searchParams.keys()],['code','state']);
  assert.equal(loc.searchParams.get('state'),'test-state');
});
