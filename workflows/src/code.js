/**
 * Logic for every n8n "Code" node, written as real functions so they can be
 * unit-tested (tests/unit.test.js) and then pasted into the workflow JSON by
 * scripts/build-workflows.js. Inside n8n the arguments below are globals
 * ($input, $, $env, $workflow), so the function BODY is what runs there.
 *
 * Rules: no template literals with backticks inside these bodies' string
 * building that depend on the generator, keep each function self-contained.
 */

// ---------------------------------------------------------------------------
// P1 Lead intake
// ---------------------------------------------------------------------------

/** Clean the raw webhook payload, validate the email, keep the browser identifiers. */
exports.normaliseLead = function ($input) {
  const item = $input.first().json;
  const raw = item.body !== undefined ? item.body : item;
  const headers = item.headers || {};
  const email = String(raw.email || '').trim().toLowerCase();
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const received_at = new Date().toISOString();
  const ip = String(headers['x-forwarded-for'] || raw.ip || '').split(',')[0].trim();
  return [{
    json: {
      valid,
      email,
      name: String(raw.name || '').trim(),
      budget_usd: Number(raw.budget_usd) || 0,
      why: String(raw.why || '').trim(),
      utm_source: raw.utm_source || 'direct',
      utm_campaign: raw.utm_campaign || '',
      fbp: raw.fbp || '',
      fbc: raw.fbc || '',
      // the same id the browser pixel used, so Meta can de-duplicate the two events
      event_id: raw.event_id || ('lead_' + email + '_' + received_at.slice(0, 10)),
      source_url: raw.source_url || '',
      ua: raw.ua || headers['user-agent'] || '',
      ip,
      received_at,
      raw, // the exact original payload, kept so a failed run can be replayed
    },
  }];
};

/** Read Claude's reply safely. Any problem falls back to "medium" instead of breaking the flow. */
exports.parseScore = function ($input, $) {
  const L = $('Normalise lead').first().json;
  const hs = $('HubSpot: upsert contact').first().json;
  const r = $input.first().json;
  let intent = 'medium';
  let reason = 'Scoring unavailable, defaulted to medium.';
  let scored = false;
  try {
    const text = (r && r.content && r.content[0] && r.content[0].text) || '';
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(m ? m[0] : text);
    if (['high', 'medium', 'low'].indexOf(parsed.intent) !== -1) {
      intent = parsed.intent;
      reason = String(parsed.reason || '').slice(0, 200);
      scored = true;
    }
  } catch (e) { /* keep the fallback */ }
  const hubspot_id = hs && hs.results && hs.results[0] ? hs.results[0].id : '';
  return [{ json: Object.assign({}, L, { intent, score_reason: reason, scored, hubspot_id }) }];
};

/** The Lead event to send to Meta, built from the scored lead. */
exports.prepareLeadEvent = function ($) {
  const L = $('Score lead (safe parse)').first().json;
  return [{
    json: {
      event_name: 'Lead', event_id: L.event_id, email: L.email, fbp: L.fbp, fbc: L.fbc,
      ip: L.ip, ua: L.ua, source_url: L.source_url,
    },
  }];
};

// ---------------------------------------------------------------------------
// P3 Payment to commission
// ---------------------------------------------------------------------------

/** Verify the Stripe signature (if a secret is set), then turn the event into a commission record. */
exports.verifyAndParseStripe = async function ($input, $env) {
  const crypto = require('crypto');
  const item = $input.first();
  let raw;
  if (item.binary && item.binary.data) {
    raw = (await this.helpers.getBinaryDataBuffer(0, 'data')).toString('utf8');
  } else {
    raw = JSON.stringify(item.json.body);
  }
  const secret = $env.STRIPE_WEBHOOK_SECRET || '';
  if (secret) {
    const sig = String((item.json.headers || {})['stripe-signature'] || '');
    const parts = {};
    sig.split(',').forEach(function (p) { const i = p.indexOf('='); if (i > 0) parts[p.slice(0, i)] = p.slice(i + 1); });
    const expected = crypto.createHmac('sha256', secret).update(parts.t + '.' + raw).digest('hex');
    const ok = !!parts.v1 && parts.v1.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
    const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
    if (!ok || !fresh) throw new Error('Invalid or expired Stripe signature');
  }
  const evt = JSON.parse(raw);
  if (evt.type !== 'checkout.session.completed') return [{ json: { skip: true, reason: 'ignored event type ' + evt.type } }];
  const s = evt.data.object;
  if (s.payment_status && s.payment_status !== 'paid') return [{ json: { skip: true, reason: 'not paid yet' } }];
  const amount = (s.amount_total || 0) / 100;
  const rate = Number($env.COMMISSION_RATE || 0.1);
  const email = String((s.customer_details && s.customer_details.email) || s.customer_email || '').trim().toLowerCase();
  return [{
    json: {
      skip: false,
      payment_id: s.payment_intent || s.id,
      email,
      name: (s.customer_details && s.customer_details.name) || '',
      amount,
      currency: String(s.currency || 'usd').toUpperCase(),
      rep: (s.metadata && s.metadata.rep) || s.client_reference_id || 'unassigned', // a Stripe Payment Link can carry ?client_reference_id=maya
      rate,
      commission: Math.round(amount * rate * 100) / 100,
      stripe_event_id: evt.id,
      created_at: new Date().toISOString(),
    },
  }];
};

/** Join the payment with what we stored at lead time (browser ids), and build the Purchase event. */
exports.preparePurchaseEvent = function ($) {
  const pay = $('Verify and parse Stripe event').first().json;
  const res = $('Airtable: find lead').first().json;
  const lead = (res.records && res.records[0] && res.records[0].fields) || {};
  return [{
    json: {
      event_name: 'Purchase',
      event_id: 'purchase_' + pay.payment_id, // stable per payment, so a resend never double counts
      email: pay.email,
      fbp: lead.fbp || '', fbc: lead.fbc || '', ip: lead.ip || '', ua: lead.ua || '',
      source_url: lead.source_url || '',
      value: pay.amount,
      currency: pay.currency,
    },
  }];
};

// ---------------------------------------------------------------------------
// P5 Send Meta event (Conversions API)
// ---------------------------------------------------------------------------

/** Accepts input from the sub-workflow call or from the replay webhook. */
exports.normaliseMetaEvent = function ($input, $env) {
  const item = $input.first().json;
  const j = item.body !== undefined ? item.body : item;
  const email = String(j.email || '').trim().toLowerCase();
  const ev = {
    event_name: String(j.event_name || ''),
    event_id: String(j.event_id || ''),
    email,
    fbp: j.fbp || '', fbc: j.fbc || '', ip: j.ip || '', ua: j.ua || '',
    source_url: j.source_url || '',
    value: j.value !== undefined && j.value !== null && j.value !== '' ? Number(j.value) : null,
    currency: j.currency || 'USD',
  };
  const valid = !!(ev.event_name && ev.event_id && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  const configured = !!($env.META_DATASET_ID && $env.META_ACCESS_TOKEN);
  return [{ json: Object.assign({}, ev, { valid, configured, input: j }) }];
};

/** Build the request body. The email has already been SHA-256 hashed by the Crypto node. */
exports.buildMetaBody = function ($input, $env) {
  const e = $input.first().json;
  const user_data = { em: [e.email_hash] };
  const web = !!(e.ua && e.source_url);
  if (e.ua) user_data.client_user_agent = e.ua;
  if (e.fbp) user_data.fbp = e.fbp;
  if (e.fbc) user_data.fbc = e.fbc;
  if (e.ip) user_data.client_ip_address = e.ip;
  const event = {
    event_name: e.event_name,
    event_time: Math.floor(Date.now() / 1000),
    event_id: e.event_id,
    action_source: web ? 'website' : 'system_generated',
    user_data,
  };
  if (web) event.event_source_url = e.source_url;
  if (e.value !== null && e.value !== undefined) event.custom_data = { value: e.value, currency: e.currency };
  const body = { data: [event] };
  if ($env.META_TEST_EVENT_CODE) body.test_event_code = $env.META_TEST_EVENT_CODE;
  return [{ json: Object.assign({}, e, { body }) }];
};

// ---------------------------------------------------------------------------
// P2 No-show recovery
// ---------------------------------------------------------------------------

exports.normaliseOutcome = function ($input) {
  const item = $input.first().json;
  const j = item.body !== undefined ? item.body : item;
  const email = String(j.email || '').trim().toLowerCase();
  const status = String(j.status || '').trim().toLowerCase();
  return [{
    json: {
      valid: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && ['no_show', 'showed'].indexOf(status) !== -1,
      email, name: String(j.name || '').trim(), status, at: new Date().toISOString(),
    },
  }];
};

/** Use Claude's draft if there is one, otherwise a safe template. */
exports.pickRecoveryMessage = function ($input, $) {
  const O = $('Normalise outcome').first().json;
  const r = $input.first().json;
  const draft = (r && r.content && r.content[0] && r.content[0].text) || '';
  const first = O.name ? O.name.split(' ')[0] : 'there';
  const text = draft.trim().length > 20 ? draft.trim()
    : 'Hi ' + first + ', we missed you on our call today. No problem at all. Reply to this email and we will find a new time.';
  const html = text.split(/\n+/).map(function (p) { return '<p>' + p.replace(/</g, '&lt;') + '</p>'; }).join('');
  return [{ json: Object.assign({}, O, { message_html: html, used_ai: draft.trim().length > 20 }) }];
};

// ---------------------------------------------------------------------------
// P4 Daily digest
// ---------------------------------------------------------------------------

exports.digestSummary = function ($) {
  const since = Date.now() - 24 * 3600 * 1000;
  const recs = function (name) { const j = $(name).first().json; return (j && j.records) || []; };
  const leads = recs('Airtable: recent leads').map(function (r) { return r.fields; })
    .filter(function (f) { return f.received_at && Date.parse(f.received_at) >= since; });
  const pays = recs('Airtable: recent commissions').map(function (r) { return r.fields; })
    .filter(function (f) { return f.created_at && Date.parse(f.created_at) >= since; });
  const open = recs('Airtable: open failures').length;
  const high = leads.filter(function (f) { return f.intent === 'high'; }).length;
  const revenue = pays.reduce(function (a, f) { return a + Number(f.amount || 0); }, 0);
  const commission = pays.reduce(function (a, f) { return a + Number(f.commission || 0); }, 0);
  const text = '*Daily digest*\n' +
    '- New leads (24h): ' + leads.length + ' (' + high + ' high intent)\n' +
    '- Payments (24h): ' + pays.length + ', revenue $' + revenue.toFixed(2) + ', commission $' + commission.toFixed(2) + '\n' +
    '- Open failed events: ' + open + (open ? ' (run the replay workflow once the cause is fixed)' : '');
  return [{ json: { text, leads: leads.length, high, payments: pays.length, revenue, commission, open } }];
};

// ---------------------------------------------------------------------------
// P6 Log failure / P7 Replay
// ---------------------------------------------------------------------------

/** Protects the admin-only endpoints (replay, digest). If ADMIN_KEY is set, the caller must send it. */
exports.checkAdminKey = function ($input, $env) {
  const item = $input.first().json;
  const key = (item.headers || {})['x-admin-key'] || '';
  if ($env.ADMIN_KEY && key !== $env.ADMIN_KEY) throw new Error('Missing or wrong x-admin-key header');
  return [{ json: { ok: true } }];
};

/** Shape one failed-events row from whatever the caller passed in. */
exports.shapeFailure = function ($input) {
  const j = $input.first().json;
  return [{
    json: {
      workflow: String(j.workflow || 'unknown'),
      step: String(j.step || 'unknown'),
      error: String(j.error || '').slice(0, 900),
      payload: JSON.stringify(j.payload === undefined ? {} : j.payload).slice(0, 90000),
      replay_path: String(j.replay_path || 'manual'),
      status: 'open',
      failed_at: new Date().toISOString(),
    },
  }];
};

/** One item per open failure that we know how to replay. */
exports.explodeFailed = function ($input) {
  const rows = ($input.first().json.records) || [];
  const out = [];
  rows.forEach(function (r) {
    const f = r.fields || {};
    if (['lead', 'meta-event'].indexOf(f.replay_path) === -1) return;
    let payload = {};
    try { payload = JSON.parse(f.payload || '{}'); } catch (e) { return; }
    out.push({ json: { record_id: r.id, replay_path: f.replay_path, payload } });
  });
  return out;
};
