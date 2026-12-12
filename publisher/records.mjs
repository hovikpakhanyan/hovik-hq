// Argument validation for the records tools (listings, tasks, notes, showings).
// Mirrors the app's own shapes: desk.js reads data.address / data.status /
// data.price / data.net_est / data.note / data.terms / data.mls on listings and
// data.subject / data.note / data.priority / data.completed / data.completed_at
// on tasks. Only whitelisted fields pass; forbidden names are rejected anywhere
// in the payload.

const FORBIDDEN = new Set([
  'owner_id', 'destination', 'sql', 'query', 'credential', 'credentials', 'secret', 'secrets',
  'service_role', 'password', 'api_key', 'access_token', 'project_ref', 'project_id'
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const INVALID = Symbol('invalid');

function forbiddenKey(value) {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = forbiddenKey(item);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN.has(key)) return key;
    const hit = forbiddenKey(value[key]);
    if (hit) return hit;
  }
  return null;
}

function text(max) {
  return (v) => {
    if (typeof v !== 'string') return INVALID;
    const trimmed = v.trim();
    return trimmed && trimmed.length <= max ? trimmed : INVALID;
  };
}

function longText(max) {
  // Free-text bodies: not trimmed to empty-required, may clear with ''.
  return (v) => (typeof v === 'string' && v.length <= max ? v : INVALID);
}

function dollars(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 9e12) return v;
  if (typeof v === 'string' && /^\d+(\.\d{1,2})?$/.test(v.trim())) return Number(v.trim());
  return INVALID;
}

function bool(v) {
  return typeof v === 'boolean' ? v : INVALID;
}

function isoDateTime(v) {
  if (v === null) return null; // clearing a timestamp is allowed (task reopened)
  if (typeof v !== 'string') return INVALID;
  const time = new Date(v).getTime();
  return Number.isNaN(time) ? INVALID : new Date(time).toISOString();
}

function dateOnly(v) {
  if (typeof v !== 'string' || !DATE.test(v)) return INVALID;
  const [year, month, day] = v.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return INVALID;
  return v;
}

// Whitelisted fields per kind. A picker runs only when the argument is present,
// and returns the cleaned value or INVALID to fail the whole call.
const LISTING_FIELDS = {
  address: text(180),
  status: text(80),
  price: dollars,
  net_est: dollars,
  note: longText(2000),
  terms: longText(2000),
  mls: text(40)
};

const TASK_FIELDS = {
  subject: text(180),
  note: longText(4000),
  priority: text(40),
  completed: bool,
  completed_at: isoDateTime
};

const NOTE_FIELDS = {
  name: text(180),
  body: longText(8000)
};

const SHOWING_FIELDS = {
  date: dateOnly,
  time: text(40),
  attendee: text(120),
  note: longText(500)
};

const INQUIRY_FIELDS = {
  name: text(120),
  phone: text(40),
  email: text(120),
  note: longText(500)
};

const KIND_FIELDS = { listing: LISTING_FIELDS, task: TASK_FIELDS, note: NOTE_FIELDS };
const KINDS = Object.keys(KIND_FIELDS);

function clean(fields, args, required) {
  const data = {};
  for (const [key, pick] of Object.entries(fields)) {
    if (args[key] === undefined) continue;
    const value = pick(args[key]);
    if (value === INVALID) return { ok: false, error_code: 'invalid_field', field: key };
    data[key] = value;
  }
  for (const key of required) {
    if (data[key] === undefined) return { ok: false, error_code: 'missing_field', field: key };
  }
  return { ok: true, data };
}

export function validKind(kind) {
  return KINDS.includes(kind) ? kind : null;
}

export function validId(value) {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}

export function recordPreflight(kind, args, mode) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error_code: 'invalid_payload' };
  }
  if (Buffer.byteLength(JSON.stringify(args)) > 65536) return { ok: false, error_code: 'oversize' };
  const bad = forbiddenKey(args);
  if (bad) return { ok: false, error_code: 'forbidden_field', field: bad };
  const required = mode === 'create' ? (kind === 'task' ? ['subject'] : kind === 'note' ? ['body'] : ['address']) : [];
  const result = clean(KIND_FIELDS[kind], args, required);
  if (!result.ok) return result;
  if (mode === 'update' && !Object.keys(result.data).length) {
    return { ok: false, error_code: 'empty_update' };
  }
  return result;
}

export function showingPreflight(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error_code: 'invalid_payload' };
  }
  const bad = forbiddenKey(args);
  if (bad) return { ok: false, error_code: 'forbidden_field', field: bad };
  const result = clean(SHOWING_FIELDS, args, []);
  if (!result.ok) return result;
  if (!Object.keys(result.data).length) return { ok: false, error_code: 'empty_showing' };
  result.data.added_at = new Date().toISOString();
  return result;
}

export function inquiryPreflight(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error_code: 'invalid_payload' };
  }
  const bad = forbiddenKey(args);
  if (bad) return { ok: false, error_code: 'forbidden_field', field: bad };
  const result = clean(INQUIRY_FIELDS, args, ['name']);
  if (!result.ok) return result;
  result.data.added_at = new Date().toISOString();
  return result;
}
