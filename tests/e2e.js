#!/usr/bin/env node
/**
 * End-to-end test against a running stack in DEMO MODE (n8n + mock server).
 *   npm run demo        (in another terminal)
 *   npm run test:e2e
 * It drives the engine exactly like the outside world does (a form post, a
 * signed Stripe webhook, a booking tool) and then asks the mock services what
 * they received.
 */
const crypto = require('crypto');

const N8N = process.env.N8N_URL || 'http://localhost:5678';
const MOCK = process.env.MOCK_URL || 'http://localhost:4010';
const STRIPE_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_demo';
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = async () => (await fetch(MOCK + '/__state')).json();
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
async function until(fn, ms = 20000, label = '') {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(500); }
  throw new Error('timed out waiting for ' + label);
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push([true, name]); console.log('  PASS  ' + name); }
  catch (e) { results.push([false, name + '  ->  ' + e.message]); console.log('  FAIL  ' + name + '\n        ' + e.message); }
}
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (c, msg) => { if (!c) throw new Error(msg); };

const lead = (o = {}) => ({
  name: 'Asha Rao', email: 'Asha@Example.com', budget_usd: 3000, why: 'Ready to launch this month',
  utm_source: 'meta', utm_campaign: 'fba-webinar', fbp: 'fb.1.1700000000.111', fbc: 'fb.1.1700000000.abc',
  event_id: 'lead_asha_1', source_url: 'https://example.com/webinar?utm_source=meta', ua: 'Mozilla/5.0 (e2e)', ...o,
});

function stripeEvent({ id, payment, email, amount, rep }) {
  return JSON.stringify({
    id, type: 'checkout.session.completed',
    data: { object: { id: 'cs_' + id, payment_intent: payment, payment_status: 'paid', amount_total: amount * 100, currency: 'usd', customer_details: { email, name: 'Asha Rao' }, metadata: { rep } } },
  });
}
const stripeSig = (raw, secret = STRIPE_SECRET) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=` + crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
};

(async () => {
  console.log(`\nLead-to-Cash Engine end-to-end test\n  n8n: ${N8N}\n  mock: ${MOCK}\n`);
  await fetch(MOCK + '/__health').catch(() => { console.error('Mock server is not running. Start it with: npm run demo'); process.exit(2); });
  await post(MOCK + '/__reset', {});

  // ---- P1: lead intake ------------------------------------------------------
  await test('P1 a valid lead is accepted immediately (HTTP 200)', async () => {
    const r = await post(N8N + '/webhook/lead', lead());
    eq(r.status, 200, 'status');
  });
  await test('P1 lead reaches HubSpot (one contact, email lower-cased), Airtable and Slack', async () => {
    const s = await until(async () => { const x = await state(); return x.airtable.Leads.length && x.slack.length && x.meta.events.length ? x : null; }, 20000, 'lead pipeline');
    eq(Object.keys(s.hubspot.contacts), ['asha@example.com'], 'hubspot contacts');
    const f = s.airtable.Leads[0].fields;
    eq(f.intent, 'high', 'AI intent');
    eq(f.utm_campaign, 'fba-webinar', 'utm kept');
    ok(f.fbp && f.fbc && f.ua, 'browser identifiers stored for the later Purchase event');
    ok(/HIGH-INTENT/.test(s.slack[0].text), 'high-intent Slack alert');
  });
  await test('P1 the Meta Lead event is server-side, SHA-256 hashed and carries the same event_id as the browser', async () => {
    const e = (await state()).meta.events[0];
    eq(e.event_name, 'Lead', 'event name'); eq(e.event_id, 'lead_asha_1', 'event id');
    eq(e.user_data.em[0], crypto.createHash('sha256').update('asha@example.com').digest('hex'), 'hashed email');
    eq(e.action_source, 'website', 'action_source'); ok(e.user_data.fbp && e.user_data.fbc, 'fbp and fbc sent');
    ok(e.test_event_code, 'test_event_code present while testing');
  });
  await test('P1 submitting the same lead again does not duplicate the contact or the row, and Meta de-duplicates', async () => {
    await post(N8N + '/webhook/lead', lead());
    const s = await until(async () => { const x = await state(); return x.meta.events.length >= 2 ? x : null; }, 20000, 'second meta event');
    eq(Object.keys(s.hubspot.contacts).length, 1, 'hubspot contacts'); eq(s.airtable.Leads.length, 1, 'lead rows');
    eq(s.meta.events[1].deduplicated, true, 'second event flagged as duplicate of the first');
  });
  await test('P1 an invalid email is rejected with HTTP 422 and nothing is written', async () => {
    const before = await state();
    const r = await post(N8N + '/webhook/lead', lead({ email: 'not-an-email' }));
    eq(r.status, 422, 'status'); await sleep(1500);
    const s = await state(); eq(s.airtable.Leads.length, before.airtable.Leads.length, 'lead rows');
  });
  await test('P1 a low-intent lead is logged but does not alert sales (nurture path)', async () => {
    const before = (await state()).slack.length;
    await post(N8N + '/webhook/lead', lead({ name: 'Sam', email: 'sam@example.com', budget_usd: 100, why: 'just browsing', event_id: 'lead_sam_1' }));
    const s = await until(async () => { const x = await state(); return x.airtable.Leads.length >= 2 && x.meta.events.length >= 3 ? x : null; }, 20000, 'low-intent lead');
    eq(s.airtable.Leads[1].fields.intent, 'low', 'intent'); await sleep(1000);
    eq((await state()).slack.length, before, 'no new Slack alert');
  });
  await test('P1 if Claude returns garbage the lead still flows with a safe "medium" fallback', async () => {
    await post(N8N + '/webhook/lead', lead({ name: 'Gary', email: 'gary@example.com', why: 'garbage-test', event_id: 'lead_gary_1' }));
    const s = await until(async () => { const x = await state(); return x.airtable.Leads.find((r) => r.fields.email === 'gary@example.com') ? x : null; }, 20000, 'fallback lead');
    eq(s.airtable.Leads.find((r) => r.fields.email === 'gary@example.com').fields.intent, 'medium', 'fallback intent');
  });

  // ---- P3: payment -> commission -> Purchase -------------------------------------
  const raw = stripeEvent({ id: 'evt_1', payment: 'pi_1', email: 'asha@example.com', amount: 497, rep: 'maya' });
  await test('P3 a signed Stripe payment creates one commission row (10% of 497 = 49.70)', async () => {
    const r = await post(N8N + '/webhook/stripe', raw, { 'Stripe-Signature': stripeSig(raw) });
    eq(r.status, 200, 'status');
    const s = await until(async () => { const x = await state(); return x.airtable.Commissions.length ? x : null; }, 20000, 'commission');
    const f = s.airtable.Commissions[0].fields;
    eq([f.payment_id, f.amount, f.commission, f.rep], ['pi_1', 497, 49.7, 'maya'], 'commission fields');
  });
  await test('P3 the customer is marked won in Airtable and as a customer in HubSpot, and sales is told', async () => {
    const s = await until(async () => { const x = await state(); return x.slack.some((m) => /PAYMENT/.test(m.text)) ? x : null; }, 20000, 'payment slack');
    eq(s.airtable.Leads.find((r) => r.fields.email === 'asha@example.com').fields.status, 'won', 'lead status');
    eq(s.hubspot.contacts['asha@example.com'].properties.lifecyclestage, 'customer', 'hubspot lifecycle');
  });
  await test('P3 a server-side Purchase event with the order value is sent, re-using the stored browser ids', async () => {
    const e = (await until(async () => { const x = await state(); return x.meta.events.find((v) => v.event_name === 'Purchase') ? x : null; }, 20000, 'purchase')).meta.events.find((v) => v.event_name === 'Purchase');
    eq(e.custom_data, { value: 497, currency: 'USD' }, 'value'); eq(e.event_id, 'purchase_pi_1', 'stable id');
    ok(e.user_data.fbp && e.user_data.fbc, 'fbp/fbc re-used from the lead');
  });
  await test('P3 Stripe delivering the same event twice does NOT create a second commission or Purchase', async () => {
    await post(N8N + '/webhook/stripe', raw, { 'Stripe-Signature': stripeSig(raw) });
    await sleep(3000);
    const s = await state();
    eq(s.airtable.Commissions.length, 1, 'commissions'); eq(s.meta.events.filter((v) => v.event_name === 'Purchase').length, 1, 'purchase events');
  });
  await test('P3 a forged Stripe signature is rejected and nothing is written', async () => {
    const forged = stripeEvent({ id: 'evt_evil', payment: 'pi_evil', email: 'evil@example.com', amount: 999, rep: 'x' });
    const r = await post(N8N + '/webhook/stripe', forged, { 'Stripe-Signature': stripeSig(forged, 'wrong_secret') });
    eq(r.status, 401, 'status'); await sleep(1500);
    eq((await state()).airtable.Commissions.length, 1, 'commissions');
  });

  // ---- P5/P6/P7: failure, alert, replay ---------------------------------------------
  await test('P6 when Meta is down: retried, logged to "Failed events", and Slack is alerted', async () => {
    await post(MOCK + '/__fail', { service: 'meta', count: 3 });
    await post(N8N + '/webhook/lead', lead({ name: 'Priya', email: 'priya@example.com', event_id: 'lead_priya_1' }));
    const s = await until(async () => { const x = await state(); return x.airtable['Failed events'].length ? x : null; }, 30000, 'failed event row');
    const f = s.airtable['Failed events'][0].fields;
    eq([f.step, f.status, f.replay_path], ['Meta: send event', 'open', 'meta-event'], 'failure row');
    ok(s.slack.some((m) => /FAILED/.test(m.text)), 'failure Slack alert');
  });
  await test('P7 after the cause is fixed, one call replays the failure and Meta receives the event', async () => {
    const r = await post(N8N + '/webhook/replay', {}, { 'x-admin-key': ADMIN_KEY });
    ok(r.status < 300, 'replay accepted');
    const s = await until(async () => { const x = await state(); return x.airtable['Failed events'][0].fields.status === 'replayed' && x.meta.events.some((e) => e.event_id === 'lead_priya_1') ? x : null; }, 30000, 'replay');
    ok(s, 'replayed');
  });

  // ---- P2: no-show recovery ----------------------------------------------------------
  await test('P2 a no-show triggers an AI-drafted recovery email, a status change and a call log', async () => {
    await post(N8N + '/webhook/call-outcome', { email: 'sam@example.com', name: 'Sam Lee', status: 'no_show' });
    const s = await until(async () => { const x = await state(); return x.email.length && x.airtable.Calls.length ? x : null; }, 25000, 'no-show recovery');
    eq(s.email[0].to, ['sam@example.com'], 'recipient'); ok(/missed you/i.test(s.email[0].html), 'email body');
    eq(s.airtable.Leads.find((r) => r.fields.email === 'sam@example.com').fields.status, 'no_show_recovery', 'lead status');
  });

  // ---- P4: digest + admin protection ----------------------------------------------------
  await test('P4 the daily digest summarises leads, revenue, commission and open failures', async () => {
    await post(N8N + '/webhook/digest', {}, { 'x-admin-key': ADMIN_KEY });
    const s = await until(async () => { const x = await state(); return x.slack.find((m) => /^\*Daily digest\*/.test(m.text)) ? x : null; }, 20000, 'digest');
    const text = s.slack.find((m) => /^\*Daily digest\*/.test(m.text)).text;
    ok(/Payments \(24h\): 1/.test(text) && /commission \$49\.70/.test(text), 'digest numbers: ' + text);
  });
  await test('Security: the digest endpoint refuses a call without the admin key', async () => {
    const n = (await state()).slack.filter((m) => /^\*Daily digest\*/.test(m.text)).length;
    await post(N8N + '/webhook/digest', {}); await sleep(2500);
    eq((await state()).slack.filter((m) => /^\*Daily digest\*/.test(m.text)).length, n, 'digest count');
  });

  const failed = results.filter((r) => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
