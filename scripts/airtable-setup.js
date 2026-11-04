#!/usr/bin/env node
/**
 * Creates the four Airtable tables the engine needs, in an empty base.
 *
 *   AIRTABLE_TOKEN=pat... AIRTABLE_BASE_ID=app... node scripts/airtable-setup.js
 *
 * Your token needs the scopes: data.records:read, data.records:write,
 * schema.bases:read, schema.bases:write, and access to the base.
 * Safe to re-run: tables that already exist are skipped.
 */
const BASE_URL = process.env.AIRTABLE_BASE_URL || 'https://api.airtable.com';
const TOKEN = process.env.AIRTABLE_TOKEN;
const BASE = process.env.AIRTABLE_BASE_ID;
if (!TOKEN || !BASE) { console.error('Set AIRTABLE_TOKEN and AIRTABLE_BASE_ID first.'); process.exit(1); }

const text = (name) => ({ name, type: 'singleLineText' });
const long = (name) => ({ name, type: 'multilineText' });
const num = (name, precision = 0) => ({ name, type: 'number', options: { precision } });

// The first field of every table is its primary field and also the key the workflows upsert on.
const TABLES = [
  { name: 'Leads', description: 'Every lead, one row per email (upserted)', fields: [
    text('email'), text('name'), num('budget_usd'), long('why'), text('intent'), long('score_reason'), text('status'),
    text('utm_source'), text('utm_campaign'), text('fbp'), text('fbc'), long('ua'), text('ip'), text('event_id'),
    text('source_url'), text('hubspot_id'), text('received_at'),
  ] },
  { name: 'Commissions', description: 'One row per payment (upserted on payment_id, so never doubled)', fields: [
    text('payment_id'), text('email'), num('amount', 2), text('currency'), text('rep'), num('rate', 4), num('commission', 2), text('status'), text('created_at'),
  ] },
  { name: 'Failed events', description: 'Dead-letter table: anything that failed after retries, ready to replay', fields: [
    text('workflow'), text('step'), long('error'), long('payload'), text('replay_path'), text('status'), text('failed_at'), text('replayed_at'),
  ] },
  { name: 'Calls', description: 'Sales call outcomes (showed / no_show)', fields: [
    text('email'), text('name'), text('outcome'), text('recovery_sent'), text('at'),
  ] },
];

async function api(method, path, body) {
  const r = await fetch(BASE_URL + path, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path} -> HTTP ${r.status} ${JSON.stringify(j)}`);
  return j;
}

(async () => {
  const existing = new Set(((await api('GET', `/v0/meta/bases/${BASE}/tables`)).tables || []).map((t) => t.name));
  for (const t of TABLES) {
    if (existing.has(t.name)) { console.log('skip   ' + t.name + ' (already exists)'); continue; }
    await api('POST', `/v0/meta/bases/${BASE}/tables`, t);
    console.log('create ' + t.name);
  }
  console.log('\nDone. Open the base in Airtable and check the four tables.');
})().catch((e) => { console.error('\nFailed: ' + e.message); process.exit(1); });
