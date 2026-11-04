#!/usr/bin/env node
/**
 * Mock services for the Lead-to-Cash Engine.
 *
 * One tiny zero-dependency server that imitates the parts of HubSpot, Airtable,
 * Slack, Meta Conversions API, Claude, Resend (email) the workflows talk to.
 * It lets you run and demo the whole engine with no accounts, and it lets the
 * test suite assert exactly what each system received.
 *
 *   node mock/server.js            -> http://localhost:4010
 *
 * Control endpoints (never exist on the real services):
 *   GET  /__state                  everything the mocks received
 *   POST /__reset                  clear all state and faults
 *   POST /__fail {service,count}   make the next N calls to a service return 500
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.MOCK_PORT || 4010);
const LANDING_DIR = path.join(__dirname, '..', 'landing');

const fresh = () => ({
  hubspot: { contacts: {} },
  airtable: { 'Leads': [], 'Commissions': [], 'Failed events': [], 'Calls': [] },
  slack: [],
  meta: { events: [], seen: {} },
  claude: [],
  email: [],
  calls: [],
});
let state = fresh();
let faults = {};

const uid = (p) => p + crypto.randomBytes(7).toString('hex');
const now = () => new Date().toISOString();

function send(res, code, body, type = 'application/json') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({ __raw: raw }); }
    });
  });
}

function maybeFail(service, res) {
  if ((faults[service] || 0) > 0) {
    faults[service] -= 1;
    send(res, 500, { error: `mock ${service} injected failure` });
    return true;
  }
  return false;
}

function requireBearer(req, res) {
  const h = req.headers['authorization'] || '';
  if (!/^Bearer\s+\S+/.test(h)) {
    send(res, 401, { error: 'missing or empty bearer token (is the env var set?)' });
    return false;
  }
  return true;
}

// ---- Airtable -------------------------------------------------------------
function matchFormula(formula, fields) {
  // supports {field}='value' only; anything else matches everything
  const m = /^\{([^}]+)\}\s*=\s*'([^']*)'$/.exec(formula || '');
  if (!m) return true;
  return String(fields[m[1]] ?? '') === m[2];
}

function airtable(req, res, url, body, table) {
  if (!requireBearer(req, res)) return;
  if (maybeFail('airtable', res)) return;
  if (!state.airtable[table]) state.airtable[table] = [];
  const rows = state.airtable[table];

  if (req.method === 'GET') {
    const f = url.searchParams.get('filterByFormula');
    let out = rows.filter((r) => matchFormula(f, r.fields));
    const max = Number(url.searchParams.get('maxRecords') || 0);
    if (max) out = out.slice(0, max);
    return send(res, 200, { records: out });
  }
  if (req.method === 'POST') {
    const created = (body.records || []).map((r) => ({ id: uid('rec'), createdTime: now(), fields: r.fields || {} }));
    rows.push(...created);
    return send(res, 200, { records: created });
  }
  if (req.method === 'PATCH') {
    const upsert = body.performUpsert && body.performUpsert.fieldsToMergeOn;
    const records = []; const createdRecords = []; const updatedRecords = [];
    for (const r of body.records || []) {
      let target = null;
      if (upsert) {
        target = rows.find((x) => upsert.every((k) => String(x.fields[k] ?? '') === String(r.fields[k] ?? '')));
      } else if (r.id) {
        target = rows.find((x) => x.id === r.id);
        if (!target) return send(res, 404, { error: { type: 'ROW_DOES_NOT_EXIST', message: 'record not found' } });
      }
      if (target) {
        Object.assign(target.fields, r.fields);
        updatedRecords.push(target.id);
        records.push(target);
      } else {
        const rec = { id: uid('rec'), createdTime: now(), fields: { ...r.fields } };
        rows.push(rec);
        createdRecords.push(rec.id);
        records.push(rec);
      }
    }
    return send(res, 200, { records, createdRecords, updatedRecords });
  }
  return send(res, 405, { error: 'method not allowed' });
}

// ---- HubSpot --------------------------------------------------------------
function hubspot(req, res, body) {
  if (!requireBearer(req, res)) return;
  if (maybeFail('hubspot', res)) return;
  const results = [];
  for (const input of body.inputs || []) {
    const email = String(input.id || '').toLowerCase();
    if (!email) return send(res, 400, { status: 'error', message: 'id (email) required' });
    const existing = state.hubspot.contacts[email];
    if (existing) {
      Object.assign(existing.properties, input.properties);
      existing.updatedAt = now();
      results.push({ id: existing.id, properties: existing.properties, new: false });
    } else {
      const c = { id: String(Object.keys(state.hubspot.contacts).length + 1001), properties: { ...input.properties }, createdAt: now(), updatedAt: now() };
      state.hubspot.contacts[email] = c;
      results.push({ id: c.id, properties: c.properties, new: true });
    }
  }
  return send(res, 200, { status: 'COMPLETE', results });
}

// ---- Meta Conversions API -------------------------------------------------
function meta(req, res, url, body) {
  if (maybeFail('meta', res)) return;
  const token = url.searchParams.get('access_token');
  if (!token) return send(res, 400, { error: { message: 'Missing access token', type: 'OAuthException', code: 190 } });
  const events = body.data;
  if (!Array.isArray(events) || !events.length) return send(res, 400, { error: { message: 'data must be a non-empty array', code: 100 } });
  const nowS = Math.floor(Date.now() / 1000);
  for (const e of events) {
    const bad = (msg) => send(res, 400, { error: { message: msg, type: 'OAuthException', code: 100 } });
    if (!e.event_name) return bad('event_name is required');
    if (!e.event_time || nowS - e.event_time > 7 * 86400) return bad('event_time missing or older than 7 days');
    if (!e.action_source) return bad('action_source is required');
    const ud = e.user_data || {};
    if (e.action_source === 'website') {
      if (!ud.client_user_agent) return bad('client_user_agent is required for website events');
      if (!e.event_source_url) return bad('event_source_url is required for website events');
    }
    if (!Array.isArray(ud.em) || !ud.em.every((h) => /^[a-f0-9]{64}$/.test(h))) return bad('user_data.em must be an array of lowercase SHA-256 hex hashes');
  }
  for (const e of events) {
    const key = `${e.event_name}|${e.event_id || ''}`;
    const deduped = !!(e.event_id && state.meta.seen[key]);
    if (e.event_id) state.meta.seen[key] = true;
    state.meta.events.push({ ...e, deduplicated: deduped, test_event_code: body.test_event_code || null, received_at: now() });
  }
  return send(res, 200, { events_received: events.length, messages: [], fbtrace_id: uid('mock') });
}

// ---- Claude ---------------------------------------------------------------
function claude(req, res, body) {
  if (maybeFail('claude', res)) return;
  if (!req.headers['x-api-key']) return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'x-api-key header missing' } });
  const prompt = (body.messages && body.messages[0] && body.messages[0].content) || '';
  state.claude.push({ model: body.model, prompt: String(prompt).slice(0, 400), at: now() });
  let text;
  if (/garbage-test/.test(prompt)) {
    text = 'Sorry, I cannot answer that in JSON.';
  } else if (/Write a short, friendly email/.test(prompt)) {
    text = 'Hi there, we missed you on our call today. No worries at all. Want to grab another time? Reply to this email and we will sort it out.';
  } else {
    const budget = Number((/budget_usd:\s*(\d+)/.exec(prompt) || [])[1] || 0);
    const why = ((/why:\s*(.*)/.exec(prompt) || [])[1] || '').toLowerCase();
    const urgent = /(ready|launch|start now|this month|asap|serious|invest)/.test(why);
    let intent = 'low'; let reason = 'Low budget and no urgency.';
    if (budget >= 2000 && urgent) { intent = 'high'; reason = 'Strong budget and clear urgency.'; }
    else if (budget >= 1000 || urgent) { intent = 'medium'; reason = 'Some budget or some urgency.'; }
    text = JSON.stringify({ intent, reason });
  }
  return send(res, 200, { id: uid('msg_'), type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn' });
}

// ---- main router ----------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' });
    return res.end();
  }

  // landing page (static)
  if (req.method === 'GET' && !p.startsWith('/__') && !p.startsWith('/hubspot') && !p.startsWith('/airtable')) {
    const file = p === '/' ? 'index.html' : p.replace(/^\/(landing\/)?/, '');
    const full = path.join(LANDING_DIR, file);
    if (full.startsWith(LANDING_DIR) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      const type = full.endsWith('.js') ? 'text/javascript' : full.endsWith('.css') ? 'text/css' : 'text/html';
      return send(res, 200, fs.readFileSync(full, 'utf8'), type);
    }
  }

  if (p === '/__health') return send(res, 200, { ok: true });
  if (p === '/__state') return send(res, 200, { ...state, meta: { events: state.meta.events }, faults });
  if (p === '/__reset' && req.method === 'POST') { state = fresh(); faults = {}; return send(res, 200, { ok: true }); }
  if (p === '/__fail' && req.method === 'POST') {
    const b = await readBody(req);
    faults[b.service] = Number(b.count || 1);
    return send(res, 200, { ok: true, faults });
  }

  const body = req.method === 'GET' ? {} : await readBody(req);

  if (p === '/hubspot/crm/v3/objects/contacts/batch/upsert' && req.method === 'POST') return hubspot(req, res, body);

  // Airtable schema API (used by scripts/airtable-setup.js)
  let m = /^\/airtable\/v0\/meta\/bases\/([^/]+)\/tables$/.exec(p);
  if (m) {
    if (!requireBearer(req, res)) return;
    state.schema = state.schema || [];
    if (req.method === 'GET') return send(res, 200, { tables: state.schema.map((t) => ({ id: t.id, name: t.name })) });
    if (state.schema.some((t) => t.name === body.name)) return send(res, 422, { error: { type: 'DUPLICATE_TABLE_NAME' } });
    const t = { id: uid('tbl'), name: body.name, fields: body.fields };
    state.schema.push(t); if (!state.airtable[body.name]) state.airtable[body.name] = [];
    return send(res, 200, t);
  }

  m = /^\/airtable\/v0\/([^/]+)\/(.+)$/.exec(p);
  if (m) return airtable(req, res, url, body, m[2]);

  if (p === '/slack' && req.method === 'POST') {
    if (maybeFail('slack', res)) return;
    state.slack.push({ text: body.text, at: now() });
    return send(res, 200, 'ok', 'text/plain');
  }

  m = /^\/meta\/([^/]+)\/([^/]+)\/events$/.exec(p);
  if (m && req.method === 'POST') return meta(req, res, url, body);

  if (p === '/claude/v1/messages' && req.method === 'POST') return claude(req, res, body);

  if (p === '/email/emails' && req.method === 'POST') {
    if (!requireBearer(req, res)) return;
    if (maybeFail('email', res)) return;
    state.email.push({ to: body.to, subject: body.subject, html: body.html, at: now() });
    return send(res, 200, { id: uid('email_') });
  }

  return send(res, 404, { error: `mock: no route for ${req.method} ${p}` });
});

server.listen(PORT, () => console.log(`mock services listening on http://localhost:${PORT}`));
