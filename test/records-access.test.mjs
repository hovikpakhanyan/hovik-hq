import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createIssuer, createMemoryStore, hashToken } from '../publisher/oauth.mjs';
import { handleMcp } from '../publisher/mcp.mjs';
import { recordPreflight, showingPreflight, inquiryPreflight } from '../publisher/records.mjs';

const CHALLENGE = createHash('sha256').update('verifier-value').digest('base64url');

function setup() {
  const store = createMemoryStore();
  const issuer = createIssuer({
    clientId: 'hq-static', redirectUris: ['https://grok.example/callback'],
    bootstrapCode: 'owner-bootstrap', resource: 'https://hq.example', store
  });
  return { store, issuer };
}

function dbStub(log) {
  return {
    publish: () => ({ ok: true }),
    status: () => ({ ok: true }),
    readResearch: () => ({ ok: true, count: 0, notes: [] }),
    publishDeal: () => ({ ok: true }),
    dealStatus: () => ({ ok: true }),
    recordList: (kind) => { log.push(['list', kind]); return { ok: true, kind, count: 0, records: [] }; },
    recordCreate: (kind, data) => { log.push(['create', kind, data]); return { ok: true, kind, id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', record: { data } }; },
    recordUpdate: (kind, id, patch) => { log.push(['update', kind, id, patch]); return { ok: true, kind, id, record: { data: patch } }; },
    showingAdd: (id, showing) => { log.push(['showing', id, showing]); return { ok: true, id, record: {} }; },
    inquiryAdd: (id, inquiry) => { log.push(['inquiry', id, inquiry]); return { ok: true, id, record: {} }; }
  };
}

async function oauthToken(issuer, scope) {
  const granted = await issuer.authorize({
    response_type: 'code', client_id: 'hq-static', redirect_uri: 'https://grok.example/callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope, bootstrap: 'owner-bootstrap'
  });
  const code = new URL(granted.redirect).searchParams.get('code');
  const tokens = await issuer.token({
    grant_type: 'authorization_code', client_id: 'hq-static',
    redirect_uri: 'https://grok.example/callback', code, code_verifier: 'verifier-value'
  });
  return tokens.access_token;
}

async function claudeToken(issuer, scope) {
  const registered = await issuer.register({
    client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback']
  });
  const clientId = registered.body.client_id;
  const granted = await issuer.authorize({
    response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope, bootstrap: 'owner-bootstrap'
  });
  const code = new URL(granted.redirect).searchParams.get('code');
  const tokens = await issuer.token({
    grant_type: 'authorization_code', client_id: clientId,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code, code_verifier: 'verifier-value'
  });
  return { token: tokens.access_token, clientId };
}

function call(issuer, db, token, name, args = {}) {
  return handleMcp({
    auth: issuer, db,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    authorization: 'Bearer ' + token
  });
}

test('metadata advertises the registration endpoint and all scopes', async () => {
  const { issuer } = setup();
  const meta = issuer.metadata();
  assert.equal(meta.registration_endpoint, 'https://hq.example/oauth/register');
  assert.deepEqual(meta.scopes_supported, ['research.publish', 'research.status.read', 'records.read', 'records.write']);
});

test('register accepts only the Claude callback and fixes records scopes', async () => {
  const { issuer } = setup();
  const bad = await issuer.register({ redirect_uris: ['https://evil.example/cb'] });
  assert.equal(bad.error, 'invalid_client_metadata');
  const noUri = await issuer.register({ client_name: 'Claude' });
  assert.equal(noUri.error, 'invalid_client_metadata');
  const confidential = await issuer.register({
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_post'
  });
  assert.equal(confidential.error, 'invalid_client_metadata');
  const ok = await issuer.register({
    client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback']
  });
  assert.equal(ok.status, 201);
  assert.match(ok.body.client_id, /^hqc_/);
  assert.equal(ok.body.scope, 'records.read records.write');
  assert.equal(ok.body.token_endpoint_auth_method, 'none');
  assert.deepEqual(ok.body.redirect_uris, ['https://claude.ai/api/mcp/auth_callback']);
});

test('registered client completes the code flow with the owner code', async () => {
  const { issuer } = setup();
  const { token, clientId } = await claudeToken(issuer, 'records.read records.write research.publish');
  assert.ok(token);
  // Requested scopes are narrowed to what the client may hold.
  const session = await issuer.introspect(token);
  assert.deepEqual(session.scope, ['records.read', 'records.write']);
  // A code minted for the registered client cannot be redeemed as the static client.
  const again = await issuer.authorize({
    response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope: 'records.read', bootstrap: 'owner-bootstrap'
  });
  const code = new URL(again.redirect).searchParams.get('code');
  const wrong = await issuer.token({
    grant_type: 'authorization_code', client_id: 'hq-static',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code, code_verifier: 'verifier-value'
  });
  assert.equal(wrong.error, 'invalid_grant');
  // A wrong redirect or a wrong owner code is refused.
  const badRedirect = await issuer.authorize({
    response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/evil',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope: 'records.read', bootstrap: 'owner-bootstrap'
  });
  assert.equal(badRedirect.error, 'invalid_redirect');
  const badCode = await issuer.authorize({
    response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope: 'records.read', bootstrap: 'nope'
  });
  assert.equal(badCode.error, 'access_denied');
});

test('a database owner code is accepted next to the env code', async () => {
  const { store, issuer } = setup();
  store._ownerCodes.set(hashToken('second-owner-code'), { revoked_at: null });
  const granted = await issuer.authorize({
    response_type: 'code', client_id: 'hq-static', redirect_uri: 'https://grok.example/callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope: 'research.publish', bootstrap: 'second-owner-code'
  });
  assert.ok(granted.redirect);
  assert.equal((await issuer.ownerGate('second-owner-code')).ok, true);
  store._ownerCodes.get(hashToken('second-owner-code')).revoked_at = Date.now();
  assert.equal((await issuer.ownerGate('second-owner-code')).error, 'access_denied');
});

test('static client stays research-only and cannot register scopes', async () => {
  const { issuer } = setup();
  const denied = await issuer.authorize({
    response_type: 'code', client_id: 'hq-static', redirect_uri: 'https://grok.example/callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', scope: 'records.write', bootstrap: 'owner-bootstrap'
  });
  assert.equal(denied.error, 'invalid_scope');
});

test('records tools work for a records token and never for research or key sessions', async () => {
  const { issuer } = setup();
  const log = [];
  const db = dbStub(log);
  const claude = await claudeToken(issuer, 'records.read records.write');
  const listed = await call(issuer, db, claude.token, 'list_records', { kind: 'listing' });
  assert.equal(listed.body.result.isError, false);
  const created = await call(issuer, db, claude.token, 'create_listing', {
    address: '10727 W Stallion Ranch Road', status: 'Active', price: 2450000, note: 'corner lot'
  });
  assert.equal(created.body.result.isError, false);
  assert.deepEqual(log[1], ['create', 'listing', { address: '10727 W Stallion Ranch Road', status: 'Active', price: 2450000, note: 'corner lot' }]);
  const updated = await call(issuer, db, claude.token, 'update_task', {
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', completed: true, completed_at: null
  });
  assert.equal(updated.body.result.isError, false);
  assert.deepEqual(log[2][3], { completed: true, completed_at: null });
  const showing = await call(issuer, db, claude.token, 'add_showing', {
    listing_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', date: '2026-12-12', time: '12:00', attendee: 'Mo'
  });
  assert.equal(showing.body.result.isError, false);
  assert.equal(log[3][2].added_at !== undefined, true);
  const inquiry = await call(issuer, db, claude.token, 'add_inquiry', {
    listing_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Daniel Moore', phone: '818-555-0100', note: 'asked about the barn'
  });
  assert.equal(inquiry.body.result.isError, false);
  assert.deepEqual(log[4][1], 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(log[4][2].name, 'Daniel Moore');
  const noName = await call(issuer, db, claude.token, 'add_inquiry', {
    listing_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', phone: '818-555-0100'
  });
  assert.equal(JSON.parse(noName.body.result.content[0].text).error_code, 'missing_field');
  // Unknown and forbidden fields never reach the database.
  const bad = await call(issuer, db, claude.token, 'create_task', { subject: 'x', owner_id: 'me' });
  assert.equal(JSON.parse(bad.body.result.content[0].text).error_code, 'forbidden_field');
  const noScope = await oauthToken(issuer, 'research.publish');
  const refused = await call(issuer, db, claude.token && noScope, 'create_task', { subject: 'x' });
  assert.equal(refused.status, 403);
  const key = await issuer.issueKey('claude', 'main');
  const keyRefused = await call(issuer, db, key.key, 'list_records', { kind: 'listing' });
  assert.equal(keyRefused.status, 403);
  // tools/list shows records tools to the records token only.
  const listForClaude = await handleMcp({
    auth: issuer, db, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, authorization: 'Bearer ' + claude.token
  });
  const names = listForClaude.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('create_listing') && names.includes('add_showing'));
  const listForGrok = await handleMcp({
    auth: issuer, db, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, authorization: 'Bearer ' + noScope
  });
  assert.equal(listForGrok.body.result.tools.some((tool) => tool.name === 'create_listing'), false);
});

test('record preflight shapes', () => {
  assert.deepEqual(recordPreflight('listing', { address: ' 1 Main St ', price: '2450000.00' }, 'create').data,
    { address: '1 Main St', price: 2450000 });
  assert.equal(recordPreflight('listing', { status: 'Active' }, 'create').error_code, 'missing_field');
  assert.equal(recordPreflight('task', {}, 'update').error_code, 'empty_update');
  assert.equal(recordPreflight('task', { subject: 'x'.repeat(200) }, 'create').error_code, 'invalid_field');
  assert.equal(recordPreflight('note', { body: 'b', sql: 'drop' }, 'create').error_code, 'forbidden_field');
  assert.equal(recordPreflight('note', { body: 'b', extra: 1 }, 'create').ok, true);
  const showing = showingPreflight({ date: '2026-02-30' });
  assert.equal(showing.error_code, 'invalid_field');
  assert.equal(showingPreflight({}).error_code, 'empty_showing');
  assert.equal(showingPreflight({ attendee: 'Mo' }).ok, true);
  assert.equal(inquiryPreflight({ name: 'Sam', email: 'sam@example.com' }).ok, true);
  assert.equal(inquiryPreflight({ phone: '555' }).error_code, 'missing_field');
});
