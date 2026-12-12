function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

export function consentPage(fields, errorText) {
  const names = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'scope', 'state'];
  const hidden = names.map((name) =>
    `<input type="hidden" name="${name}" value="${escapeHtml(fields[name] || '')}">`
  ).join('');
  const error = errorText ? `<p style="color:#b91c1c"><strong>${escapeHtml(errorText)}</strong></p>` : '';
  const scopes = String(fields.scope || '').split(/\s+/).filter(Boolean);
  const records = scopes.some((s) => s.startsWith('records.'));
  const title = records ? 'Allow HQ records access' : 'Allow HQ research';
  const client = fields.client_name ? `<p>Client: ${escapeHtml(fields.client_name)}</p>` : '';
  const what = records
    ? '<p>The redirect below is the only destination this consent will use. Approving it lets that client read, create, and update HQ listings, tasks, and notes, and add showings to a listing. Writes save directly, with no further approval step.</p>'
    : '<p>The redirect below is the only destination this consent will use. Approving it lets that client publish research notes, publish listing, pipeline, and escrow records, and read publication status.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${error}
${client}
${what}
<p>This does not approve trades, messages, deletes, credential changes, or any other action.</p>
<p>Redirect: ${escapeHtml(fields.redirect_uri || '')}</p>
<p>Scopes: ${escapeHtml(fields.scope || '')}</p>
<form method="post" action="/oauth/authorize" autocomplete="off">
${hidden}
<label>Owner code <input type="password" name="bootstrap" autocomplete="off" required></label>
<button type="submit">Allow this client</button>
</form>
</body>
</html>`;
}
