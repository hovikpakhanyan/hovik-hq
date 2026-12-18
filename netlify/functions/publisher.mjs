import { createIssuer, DCR_REDIRECTS } from '../../publisher/oauth.mjs';
import { handleMcp } from '../../publisher/mcp.mjs';
import { authorizeTransport, readWebBody } from '../../publisher/body.mjs';
import { createPgStore } from '../../publisher/pg-store.mjs';
import { publisherDbConfig } from '../../publisher/db-config.mjs';
import { keysHomePage, keysListPage, keyIssuedPage, keysErrorPage } from '../../publisher/keys-page.mjs';

const REQUIRED = ['HQ_RESOURCE_URL', 'HQ_OAUTH_CLIENT_ID', 'HQ_OWNER_BOOTSTRAP_CODE', 'HQ_OAUTH_REDIRECT_URIS', 'HQ_PUBLISHER_DATABASE_URL'];

function json(body, status = 200, extra = {}) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...extra } });
}

function configProblem() {
  if (REQUIRED.some((key) => !process.env[key])) return 'unconfigured';
  let origin;
  try { origin = new URL(process.env.HQ_RESOURCE_URL); }
  catch { return 'unconfigured'; }
  if (origin.protocol !== 'https:' || origin.username || origin.password) return 'unconfigured';
  try { publisherDbConfig(process.env.HQ_PUBLISHER_DATABASE_URL); }
  catch (err) { return err.code || 'unconfigured'; }
  return null;
}

let store;
function getStore() {
  if (!store) store = createPgStore(process.env.HQ_PUBLISHER_DATABASE_URL);
  return store;
}

function getIssuer() {
  const resource = process.env.HQ_RESOURCE_URL.replace(/\/$/, '');
  return createIssuer({
    clientId: process.env.HQ_OAUTH_CLIENT_ID,
    redirectUris: process.env.HQ_OAUTH_REDIRECT_URIS.split(',').map((s) => s.trim()).filter(Boolean),
    bootstrapCode: process.env.HQ_OWNER_BOOTSTRAP_CODE,
    resource,
    store: getStore()
  });
}

function oauthFields(params) {
  return {
    response_type: params.get('response_type') || 'code',
    client_id: params.get('client_id'),
    redirect_uri: params.get('redirect_uri'),
    code_challenge: params.get('code_challenge'),
    code_challenge_method: params.get('code_challenge_method'),
    scope: params.get('scope'),
    state: params.get('state'),
    bootstrap: params.get('bootstrap')
  };
}

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};

function page(html, status = 200) {
  return new Response(html, { status, headers: PAGE_HEADERS });
}

function consentResponse(html, status, redirectUri) {
  // Chromium applies form-action to the redirect as well as the initial POST.
  // Add only the exact, already validated Claude callback for this request.
  const callback = DCR_REDIRECTS.includes(redirectUri) ? ` ${redirectUri}` : '';
  return new Response(html, {
    status,
    headers: {
      ...PAGE_HEADERS,
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${callback}; base-uri 'none'; frame-ancestors 'none'`
    }
  });
}

const KEY_ERRORS = {
  rate_limited: 'Too many attempts. Wait ten minutes and try again.',
  access_denied: 'That owner code did not match.',
  unknown_client: 'Pick one of the listed clients.',
  too_many_active_keys: 'This client already has three active keys. Revoke one first.',
  bad_origin: 'This form must be sent from the HQ page itself.',
  server_unconfigured: 'The publisher is not configured.'
};

async function keysRoute(req, url, issuer) {
  const blocked = authorizeTransport(req.method, url.searchParams.has('bootstrap'));
  if (blocked) return json({ error: blocked.error }, blocked.status);
  if (req.method === 'GET') return page(keysHomePage());
  const origin = req.headers.get('origin');
  const expected = new URL(process.env.HQ_RESOURCE_URL).origin;
  if (origin !== null && origin !== expected) return page(keysErrorPage(KEY_ERRORS.bad_origin), 403);
  const taken = await takeBody(req);
  if (taken.response) return taken.response;
  const params = new URLSearchParams(taken.raw);
  const gate = await issuer.ownerGate(params.get('bootstrap') || '');
  if (!gate.ok) return page(keysErrorPage(KEY_ERRORS[gate.error] || 'Not allowed.'), gate.status || 401);
  const action = params.get('action');
  if (action === 'issue') {
    const issued = await issuer.issueKey(params.get('client') || '', params.get('label') || '');
    if (!issued.ok) return page(keysErrorPage(KEY_ERRORS[issued.error_code] || 'The key was not created.'), 400);
    return page(keyIssuedPage(issued, await issuer.listKeys()));
  }
  if (action === 'revoke') {
    const done = await issuer.revokeKey(params.get('id') || '');
    return page(keysListPage(await issuer.listKeys(), done ? 'Key revoked.' : 'That key was already revoked or not found.'));
  }
  if (action === 'list') return page(keysListPage(await issuer.listKeys()));
  return page(keysErrorPage('Unknown action.'), 400);
}

async function takeBody(req) {
  try { return { raw: await readWebBody(req) }; }
  catch (err) {
    const status = err.status === 413 ? 413 : 400;
    return { response: json({ error: status === 413 ? 'oversize' : 'bad_body' }, status) };
  }
}

async function route(req) {
  const problem = configProblem();
  if (problem) return json({ error: problem }, 503);
  const url = new URL(req.url);
  const issuer = getIssuer();
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    return json(issuer.protectedResource());
  }
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    return json(issuer.metadata());
  }
  if (url.pathname === '/oauth/authorize') {
    const blocked = authorizeTransport(req.method, url.searchParams.has('bootstrap'));
    if (blocked) return json({ error: blocked.error }, blocked.status);
    if (req.method === 'GET') {
      const fields = oauthFields(url.searchParams);
      const view = await issuer.consent(fields);
      if (view.error) return json({ error: view.error }, view.status || 400);
      return consentResponse(view.html, 200, fields.redirect_uri);
    }
    const taken = await takeBody(req);
    if (taken.response) return taken.response;
    const fields = oauthFields(new URLSearchParams(taken.raw));
    const result = await issuer.authorize(fields);
    if (result.html) return consentResponse(result.html, result.status || 200, fields.redirect_uri);
    if (result.redirect) {
      return new Response(null, {
        // A 303 sends a GET to Claude, never the owner-code POST body.
        status: DCR_REDIRECTS.includes(fields.redirect_uri) ? 303 : 302,
        headers: { location: result.redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
      });
    }
    return json({ error: result.error }, result.status || 400);
  }
  if (req.method === 'POST' && url.pathname === '/oauth/register') {
    const taken = await takeBody(req);
    if (taken.response) return taken.response;
    let meta;
    try { meta = JSON.parse(taken.raw || '{}'); }
    catch { return json({ error: 'invalid_client_metadata' }, 400); }
    const registered = await issuer.register(meta);
    return json(registered.body || { error: registered.error }, registered.status || 201);
  }
  if (req.method === 'POST' && url.pathname === '/oauth/token') {
    const taken = await takeBody(req);
    if (taken.response) return taken.response;
    const result = await issuer.token(Object.fromEntries(new URLSearchParams(taken.raw)));
    return json(result, result.error ? result.status : 200);
  }
  if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
    const taken = await takeBody(req);
    if (taken.response) return taken.response;
    await issuer.revoke(new URLSearchParams(taken.raw).get('token') || '');
    return json({});
  }
  if (url.pathname === '/publisher/keys') return keysRoute(req, url, issuer);
  if (req.method === 'POST' && url.pathname === '/mcp') {
    const taken = await takeBody(req);
    if (taken.response) return taken.response;
    const out = await handleMcp({
      auth: issuer,
      db: {
        publish: (payload) => getStore().query('select hq_private.publish_stock_research($1::jsonb) as result', [payload]).then((r) => r.rows[0].result),
        status: (id) => getStore().query('select hq_private.research_status($1::uuid) as result', [id]).then((r) => r.rows[0].result),
        publishDeal: (payload) => getStore().query('select hq_private.publish_deal($1::jsonb) as result', [payload]).then((r) => r.rows[0].result),
        readResearch: ({ limit, symbol, runId }) => getStore().query('select hq_private.read_stock_research($1::int, $2::text, $3::uuid) as result', [limit, symbol, runId]).then((r) => r.rows[0].result),
        dealStatus: (key) => getStore().query('select hq_private.deal_status($1::text) as result', [key]).then((r) => r.rows[0].result),
        recordList: (kind) => getStore().query('select hq_private.record_list($1::text) as result', [kind]).then((r) => r.rows[0].result),
        recordCreate: (kind, data) => getStore().query('select hq_private.record_create($1::text, $2::jsonb) as result', [kind, JSON.stringify(data)]).then((r) => r.rows[0].result),
        recordUpdate: (kind, id, patch) => getStore().query('select hq_private.record_update($1::text, $2::uuid, $3::jsonb) as result', [kind, id, JSON.stringify(patch)]).then((r) => r.rows[0].result),
        showingAdd: (id, showing) => getStore().query('select hq_private.showing_add($1::uuid, $2::jsonb) as result', [id, JSON.stringify(showing)]).then((r) => r.rows[0].result),
        inquiryAdd: (id, inquiry) => getStore().query('select hq_private.inquiry_add($1::uuid, $2::jsonb) as result', [id, JSON.stringify(inquiry)]).then((r) => r.rows[0].result)
      },
      body: taken.raw,
      authorization: req.headers.get('authorization') || ''
    });
    return json(out.body, out.status, out.headers || {});
  }
  return json({ error: 'not_found' }, 404);
}

export default async function publisher(req) {
  try { return await route(req); }
  catch {
    return json({ error: 'unavailable' }, 503);
  }
}

export const config = {
  path: [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
    '/oauth/*',
    '/publisher/keys',
    '/mcp'
  ]
};
