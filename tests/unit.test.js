// Unit tests for the Code-node logic and for the structure of the generated workflows.
// Run: npm test   (no n8n needed)
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const code = require('../workflows/src/code.js');

const input = (json, extra = {}) => ({ first: () => Object.assign({ json }, extra) });
const nodes = (map) => (name) => ({ first: () => ({ json: map[name] }), item: { json: map[name] } });

// ---- P1 ---------------------------------------------------------------------------
test('normaliseLead lower-cases and trims the email, and validates it', () => {
  const [{ json }] = code.normaliseLead(input({ body: { email: '  Asha@Example.COM ', name: ' Asha ', budget_usd: '2500' }, headers: {} }));
  assert.equal(json.email, 'asha@example.com'); assert.equal(json.valid, true);
  assert.equal(json.name, 'Asha'); assert.equal(json.budget_usd, 2500);
});
test('normaliseLead rejects a broken email', () => {
  for (const e of ['', 'nope', 'a@b', 'a b@c.com']) assert.equal(code.normaliseLead(input({ body: { email: e }, headers: {} }))[0].json.valid, false, e);
});
test('normaliseLead keeps the browser event_id, and makes a stable fallback id otherwise', () => {
  const a = code.normaliseLead(input({ body: { email: 'a@b.co', event_id: 'lead_x' }, headers: {} }))[0].json;
  assert.equal(a.event_id, 'lead_x');
  const b = code.normaliseLead(input({ body: { email: 'a@b.co' }, headers: {} }))[0].json;
  assert.match(b.event_id, /^lead_a@b\.co_\d{4}-\d{2}-\d{2}$/);
});
test('normaliseLead takes the first IP from x-forwarded-for and the user agent from the page or the header', () => {
  const j = code.normaliseLead(input({ body: { email: 'a@b.co' }, headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'UA-header' } }))[0].json;
  assert.equal(j.ip, '203.0.113.9'); assert.equal(j.ua, 'UA-header');
  assert.equal(code.normaliseLead(input({ body: { email: 'a@b.co', ua: 'UA-page' }, headers: { 'user-agent': 'UA-header' } }))[0].json.ua, 'UA-page');
});
test('normaliseLead keeps the original payload for replay', () => {
  const body = { email: 'a@b.co', why: 'x' };
  assert.deepEqual(code.normaliseLead(input({ body, headers: {} }))[0].json.raw, body);
});

const scoreCtx = (reply) => ({
  $input: input(reply),
  $: nodes({ 'Normalise lead': { email: 'a@b.co', name: 'A' }, 'HubSpot: upsert contact': { results: [{ id: '77' }] } }),
});
const parse = (reply) => { const c = scoreCtx(reply); return code.parseScore(c.$input, c.$)[0].json; };
const claudeText = (t) => ({ content: [{ type: 'text', text: t }] });
test('parseScore reads clean JSON from Claude', () => {
  const j = parse(claudeText('{"intent":"high","reason":"Budget and urgency."}'));
  assert.equal(j.intent, 'high'); assert.equal(j.scored, true); assert.equal(j.hubspot_id, '77');
});
test('parseScore copes with JSON wrapped in prose or code fences', () => {
  assert.equal(parse(claudeText('Sure!\n```json\n{"intent":"low","reason":"x"}\n```')).intent, 'low');
});
test('parseScore falls back to medium for garbage, an unknown label, an API error or an empty reply', () => {
  for (const reply of [claudeText('I cannot do that'), claudeText('{"intent":"super","reason":"x"}'), { error: { message: 'boom' } }, {}]) {
    const j = parse(reply); assert.equal(j.intent, 'medium'); assert.equal(j.scored, false);
  }
});

// ---- P3 -----------------------------------------------------------------------------
const stripeEvt = (over = {}) => JSON.stringify({
  id: 'evt_1', type: 'checkout.session.completed',
  data: { object: Object.assign({ id: 'cs_1', payment_intent: 'pi_1', payment_status: 'paid', amount_total: 33333, currency: 'usd', customer_details: { email: 'Buyer@Example.com' }, metadata: {} }, over) },
});
const sign = (raw, secret, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=` + crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
const runStripe = (raw, headers, env) => code.verifyAndParseStripe.call(
  { helpers: { getBinaryDataBuffer: async () => Buffer.from(raw) } },
  { first: () => ({ json: { headers }, binary: { data: {} } }) }, env);

test('Stripe: a correctly signed event becomes a commission record (rounded to cents)', async () => {
  const raw = stripeEvt();
  const [{ json }] = await runStripe(raw, { 'stripe-signature': sign(raw, 'whsec_x') }, { STRIPE_WEBHOOK_SECRET: 'whsec_x', COMMISSION_RATE: '0.1' });
  assert.equal(json.skip, false); assert.equal(json.payment_id, 'pi_1'); assert.equal(json.email, 'buyer@example.com');
  assert.equal(json.amount, 333.33); assert.equal(json.commission, 33.33); assert.equal(json.rep, 'unassigned'); assert.equal(json.currency, 'USD');
});
test('Stripe: the rep comes from metadata and the rate from the environment', async () => {
  const raw = stripeEvt({ metadata: { rep: 'maya' }, amount_total: 100000 });
  const [{ json }] = await runStripe(raw, { 'stripe-signature': sign(raw, 's') }, { STRIPE_WEBHOOK_SECRET: 's', COMMISSION_RATE: '0.15' });
  assert.equal(json.rep, 'maya'); assert.equal(json.commission, 150);
});
test('Stripe: client_reference_id works as the rep when there is no metadata', async () => {
  const raw = stripeEvt({ client_reference_id: 'dev' });
  const [{ json }] = await runStripe(raw, { 'stripe-signature': sign(raw, 's') }, { STRIPE_WEBHOOK_SECRET: 's' });
  assert.equal(json.rep, 'dev');
});
test('Stripe: a wrong, missing or expired signature is rejected', async () => {
  const raw = stripeEvt(); const env = { STRIPE_WEBHOOK_SECRET: 'right' };
  await assert.rejects(runStripe(raw, { 'stripe-signature': sign(raw, 'wrong') }, env), /signature/i);
  await assert.rejects(runStripe(raw, {}, env), /signature/i);
  await assert.rejects(runStripe(raw, { 'stripe-signature': sign(raw, 'right', Math.floor(Date.now() / 1000) - 3600) }, env), /signature/i);
});
test('Stripe: a tampered body is rejected', async () => {
  const raw = stripeEvt(); const sig = sign(raw, 'right');
  await assert.rejects(runStripe(raw.replace('33333', '99999'), { 'stripe-signature': sig }, { STRIPE_WEBHOOK_SECRET: 'right' }), /signature/i);
});
test('Stripe: other event types and unpaid sessions are skipped, not errors', async () => {
  const other = JSON.stringify({ id: 'e', type: 'charge.refunded', data: { object: {} } });
  assert.equal((await runStripe(other, {}, {}))[0].json.skip, true);
  assert.equal((await runStripe(stripeEvt({ payment_status: 'unpaid' }), {}, {}))[0].json.skip, true);
});
test('Purchase event id is stable per payment and re-uses the stored browser ids', () => {
  const $ = nodes({
    'Verify and parse Stripe event': { payment_id: 'pi_9', email: 'a@b.co', amount: 497, currency: 'USD' },
    'Airtable: find lead': { records: [{ fields: { fbp: 'fb.1', fbc: 'fb.2', ua: 'UA', ip: '1.2.3.4', source_url: 'https://x' } }] },
  });
  const j = code.preparePurchaseEvent($)[0].json;
  assert.equal(j.event_id, 'purchase_pi_9'); assert.equal(j.value, 497); assert.equal(j.fbp, 'fb.1'); assert.equal(j.ua, 'UA');
  const none = code.preparePurchaseEvent(nodes({ 'Verify and parse Stripe event': { payment_id: 'p', email: 'a@b.co', amount: 1, currency: 'USD' }, 'Airtable: find lead': { error: 'x' } }))[0].json;
  assert.equal(none.ua, '');
});

// ---- P5 -----------------------------------------------------------------------------
test('Meta body: website event needs user agent and URL; hashed email goes in an array; test code is optional', () => {
  const e = { event_name: 'Lead', event_id: 'lead_1', email_hash: 'a'.repeat(64), ua: 'UA', source_url: 'https://x', fbp: 'fb.1', fbc: '', ip: '1.1.1.1', value: null };
  const b = code.buildMetaBody(input(e), { META_TEST_EVENT_CODE: 'TEST1' })[0].json.body;
  const ev = b.data[0];
  assert.equal(ev.action_source, 'website'); assert.deepEqual(ev.user_data.em, ['a'.repeat(64)]);
  assert.equal(ev.user_data.client_user_agent, 'UA'); assert.equal(ev.event_source_url, 'https://x');
  assert.ok(!('fbc' in ev.user_data), 'empty fbc is not sent'); assert.ok(!('custom_data' in ev)); assert.equal(b.test_event_code, 'TEST1');
  assert.ok(!('test_event_code' in code.buildMetaBody(input(e), {})[0].json.body));
});
test('Meta body: no browser data means system_generated, and a value adds custom_data', () => {
  const ev = code.buildMetaBody(input({ event_name: 'Purchase', event_id: 'p', email_hash: 'b'.repeat(64), ua: '', source_url: '', value: 497, currency: 'USD' }), {})[0].json.body.data[0];
  assert.equal(ev.action_source, 'system_generated'); assert.deepEqual(ev.custom_data, { value: 497, currency: 'USD' });
});
test('normaliseMetaEvent validates and reports whether Meta is configured', () => {
  const ok = code.normaliseMetaEvent(input({ event_name: 'Lead', event_id: 'x', email: ' A@B.co ' }), { META_DATASET_ID: '1', META_ACCESS_TOKEN: 't' })[0].json;
  assert.equal(ok.valid, true); assert.equal(ok.configured, true); assert.equal(ok.email, 'a@b.co');
  const bad = code.normaliseMetaEvent(input({ event_name: 'Lead', email: 'a@b.co' }), {})[0].json;
  assert.equal(bad.valid, false); assert.equal(bad.configured, false);
  assert.equal(code.normaliseMetaEvent(input({ body: { event_name: 'Lead', event_id: 'x', email: 'a@b.co' } }), {})[0].json.valid, true, 'accepts the replay webhook shape');
});

// ---- P2 / P4 / P6 / P7 ------------------------------------------------------------------
test('normaliseOutcome accepts only no_show and showed with a valid email', () => {
  const v = (b) => code.normaliseOutcome(input({ body: b }))[0].json.valid;
  assert.equal(v({ email: 'a@b.co', status: 'no_show' }), true); assert.equal(v({ email: 'a@b.co', status: 'SHOWED' }), true);
  assert.equal(v({ email: 'a@b.co', status: 'maybe' }), false); assert.equal(v({ email: 'x', status: 'no_show' }), false);
});
test('recovery message uses the AI draft when present, a template otherwise, and escapes HTML', () => {
  const $ = nodes({ 'Normalise outcome': { email: 'a@b.co', name: 'Sam Lee', status: 'no_show' } });
  const ai = code.pickRecoveryMessage(input(claudeText('Hi Sam <b>x</b>, we missed you today. Want to rebook?')), $)[0].json;
  assert.equal(ai.used_ai, true); assert.ok(!ai.message_html.includes('<b>'));
  const tpl = code.pickRecoveryMessage(input({ error: 'down' }), $)[0].json;
  assert.equal(tpl.used_ai, false); assert.match(tpl.message_html, /Hi Sam/);
});
test('digest counts only the last 24 hours and sums revenue and commission', () => {
  const now = Date.now(); const iso = (h) => new Date(now - h * 3600e3).toISOString();
  const $ = nodes({
    'Airtable: recent leads': { records: [{ fields: { received_at: iso(1), intent: 'high' } }, { fields: { received_at: iso(30), intent: 'high' } }, { fields: { received_at: iso(2), intent: 'low' } }] },
    'Airtable: recent commissions': { records: [{ fields: { created_at: iso(3), amount: 497, commission: 49.7 } }, { fields: { created_at: iso(40), amount: 1000, commission: 100 } }] },
    'Airtable: open failures': { records: [{ fields: {} }] },
  });
  const j = code.digestSummary($)[0].json;
  assert.equal(j.leads, 2); assert.equal(j.high, 1); assert.equal(j.payments, 1); assert.equal(j.revenue, 497); assert.equal(j.open, 1);
  assert.match(j.text, /commission \$49\.70/);
});
test('admin key: enforced when set, open when not set', () => {
  assert.throws(() => code.checkAdminKey(input({ headers: {} }), { ADMIN_KEY: 'k' }), /admin-key/);
  assert.throws(() => code.checkAdminKey(input({ headers: { 'x-admin-key': 'no' } }), { ADMIN_KEY: 'k' }), /admin-key/);
  assert.ok(code.checkAdminKey(input({ headers: { 'x-admin-key': 'k' } }), { ADMIN_KEY: 'k' }));
  assert.ok(code.checkAdminKey(input({ headers: {} }), {}));
});
test('shapeFailure stores a replayable row, and explodeFailed only returns rows it can replay', () => {
  const row = code.shapeFailure(input({ workflow: 'P1', step: 'HubSpot', error: 'x'.repeat(2000), replay_path: 'lead', payload: { email: 'a@b.co' } }))[0].json;
  assert.equal(row.status, 'open'); assert.equal(row.error.length, 900); assert.deepEqual(JSON.parse(row.payload), { email: 'a@b.co' });
  const recs = [
    { id: 'r1', fields: { replay_path: 'lead', payload: '{"email":"a@b.co"}' } },
    { id: 'r2', fields: { replay_path: 'manual', payload: '{}' } },
    { id: 'r3', fields: { replay_path: 'meta-event', payload: '{broken' } },
  ];
  const out = code.explodeFailed(input({ records: recs })).map((i) => i.json);
  assert.deepEqual(out, [{ record_id: 'r1', replay_path: 'lead', payload: { email: 'a@b.co' } }]);
});

// ---- generated workflows -----------------------------------------------------------------
const WFDIR = path.join(__dirname, '..', 'workflows');
const workflows = fs.readdirSync(WFDIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(WFDIR, f), 'utf8')));
test('workflows: 8 files, unique ids, every Execute Workflow target exists, every link target exists', () => {
  assert.equal(workflows.length, 8);
  const ids = new Set(workflows.map((w) => w.id)); assert.equal(ids.size, 8);
  for (const w of workflows) {
    const names = new Set(w.nodes.map((n) => n.name));
    for (const [from, c] of Object.entries(w.connections)) { assert.ok(names.has(from), w.name + ': ' + from); c.main.flat().forEach((l) => assert.ok(names.has(l.node), w.name + ' -> ' + l.node)); }
    for (const n of w.nodes.filter((x) => x.type.endsWith('executeWorkflow'))) assert.ok(ids.has(n.parameters.workflowId.value), w.name + ': ' + n.name);
    if (w.settings.errorWorkflow) assert.ok(ids.has(w.settings.errorWorkflow));
  }
});
test('workflows: every node with an error output has that output connected (no silent failures)', () => {
  for (const w of workflows) for (const n of w.nodes.filter((x) => x.onError === 'continueErrorOutput')) {
    const outs = (w.connections[n.name] || { main: [] }).main; assert.ok(outs[1] && outs[1].length, w.name + ': ' + n.name + ' error output not connected');
  }
});
test('workflows: no secrets or real tokens are stored in the JSON, only env references', () => {
  const all = JSON.stringify(workflows);
  assert.ok(!/sk-ant-|xoxb-|EAA[A-Za-z0-9]{20,}|whsec_[a-z0-9]{10,}|pat[A-Za-z0-9]{14}\.[a-f0-9]{20}/.test(all));
  assert.ok(/\$env\.AIRTABLE_TOKEN/.test(all) && /\$env\.META_ACCESS_TOKEN/.test(all));
});
test('workflows: every HTTP node retries, and mutating Airtable calls are upserts (idempotent)', () => {
  for (const w of workflows) for (const n of w.nodes.filter((x) => x.type.endsWith('httpRequest'))) assert.equal(n.retryOnFail, true, w.name + ': ' + n.name);
  const p3 = workflows.find((w) => w.name.startsWith('P3'));
  assert.match(p3.nodes.find((n) => n.name === 'Airtable: upsert commission').parameters.jsonBody, /fieldsToMergeOn: \[ 'payment_id' \]/);
});
