# Claude records access

This file is the contract for the claude.ai custom connector that reads and
writes HQ records. Owner instruction of 2026-12-11: Claude gets write access;
writes go straight in with no approval step; the connection uses OAuth, not a
plain key. Nothing in this change applies the migration or connects Claude.

## What ships

- `POST /oauth/register`: dynamic client registration (RFC 7591). Only the two
  Claude callback URLs (`https://claude.ai/api/mcp/auth_callback` and
  `https://claude.com/api/mcp/auth_callback`) are accepted, and a registered
  client always carries exactly `records.read` and `records.write`. A
  registration grants nothing by itself: every token still needs the owner
  code at the consent page.
- `hq_private.owner_codes`: extra owner codes, SHA-256 hex only, accepted next
  to the Netlify-held bootstrap code at the consent page and `/publisher/keys`.
- Records MCP tools, OAuth sessions only, never a publisher key:
  - `list_records` (`records.read`): read listings, tasks, or notes.
  - `create_listing` / `update_listing`, `create_task` / `update_task`,
    `create_note` / `update_note` (`records.write`). Fields are whitelisted to
    the app's own shapes (`desk.js`): listings take address, status, price and
    net_est in dollars, note, terms, mls; tasks take subject, note, priority,
    completed, completed_at; notes take name and body.
  - `add_showing` (`records.write`): appends `{date, time, attendee, note,
    added_at}` to the listing's `data.showings` list.
  - `add_inquiry` (`records.write`): appends `{name, phone, email, note,
    added_at}` to the listing's `data.inquiries` list — people who inquired,
    with contact info. The record detail panel renders both lists.
- Consent page: shows the client name and, for records scopes, says plainly
  that writes save directly.

The static env client (Grok) keeps its two research scopes and cannot request
records scopes. Publisher keys are unchanged and can never call records tools.

## Apply

1. Apply `supabase/migrations/20261211200000_records_access.sql` to project
   `zjsvrfudkigjvvhlehdh`, then `supabase/migrations/20261211210000_listing_inquiries.sql`.
2. Deploy the code (push to main auto-deploys). No Netlify environment change
   is needed.
3. Add an owner code for the owner to type at the consent page: insert its
   SHA-256 hex into `hq_private.owner_codes`. Deliver the plaintext through a
   vault link, never chat.
4. In Claude: Customize → Connectors → Add custom connector →
   `https://hq.hovikp.com/mcp` → sign-in method OAuth → automatic registration
   (DCR). The browser opens the HQ consent page; the owner types the owner
   code and approves. Claude then holds an OAuth grant with `records.read` and
   `records.write`.

## Limits

- Writes are capped at 240 per hour and reads at 600 per hour across all
  records calls, counted in Postgres.
- `list_records` returns at most 200 rows per call.
- Registration is rate-limited like authorize and token.

## Revoke and rollback

- Disconnect in Claude, then remove the grant: take the client id from
  `hq_private.oauth_clients` and delete its rows; existing tokens die with the
  client on next refresh, and `/oauth/revoke` kills a token immediately.
- Revoke an owner code:
  `update hq_private.owner_codes set revoked_at = now() where label = '...';`
- Roll back the objects:

```sql
drop function if exists hq_private.inquiry_add(uuid, jsonb);
drop function if exists hq_private.showing_add(uuid, jsonb);
drop function if exists hq_private.record_update(text, uuid, jsonb);
drop function if exists hq_private.record_create(text, jsonb);
drop function if exists hq_private.record_list(text);
drop function if exists hq_private.record_table(text);
drop function if exists hq_private.owner_code_check(text);
drop table if exists hq_private.owner_codes;
drop function if exists hq_private.oauth_client_get(text);
drop function if exists hq_private.oauth_client_register(text, text, text[], text[]);
drop table if exists hq_private.oauth_clients;
```

The research publisher, OAuth token store, and publisher keys are untouched
and keep working.
