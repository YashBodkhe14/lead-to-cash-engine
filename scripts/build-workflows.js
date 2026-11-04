#!/usr/bin/env node
/**
 * Builds the importable n8n workflow JSON files in /workflows from compact
 * definitions plus the tested Code-node logic in workflows/src/code.js.
 *
 *   node scripts/build-workflows.js
 *
 * Why generate instead of hand-writing JSON? Workflow JSON is noisy to review.
 * Here the flow (nodes + links) reads like a spec, and the logic lives in real
 * JavaScript with unit tests.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const code = require('../workflows/src/code.js');

const OUT = path.join(__dirname, '..', 'workflows');

// ---- ids -----------------------------------------------------------------
const WF = {
  p0: 'L2Cp0ErrorAlert', p1: 'L2Cp1LeadIntake', p2: 'L2Cp2NoShowRecov', p3: 'L2Cp3PayCommiss',
  p4: 'L2Cp4DailyDigest', p5: 'L2Cp5SendMetaEvt', p6: 'L2Cp6LogFailure', p7: 'L2Cp7ReplayFailed',
};
const uuid = (s) => {
  const h = crypto.createHash('md5').update(s).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20, 32)].join('-');
};
const fnBody = (fn) => {
  const s = fn.toString();
  return s.slice(s.indexOf('{') + 1, s.lastIndexOf('}')).trim();
};

// ---- node factories --------------------------------------------------------
const webhook = (name, p, o = {}) => ({
  name, type: 'n8n-nodes-base.webhook', typeVersion: 2, webhookId: uuid('wh-' + p),
  parameters: {
    httpMethod: 'POST', path: p, responseMode: o.respond || 'onReceived',
    options: Object.assign({ allowedOrigins: '*' }, o.raw ? { rawBody: true } : {}),
  },
});
const codeNode = (name, fn) => ({ name, type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { jsCode: typeof fn === 'string' ? fn : fnBody(fn) } });
const ifNode = (name, left) => ({
  name, type: 'n8n-nodes-base.if', typeVersion: 2.2,
  parameters: {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [{ id: uuid('if-' + name), leftValue: left, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
      combinator: 'and',
    },
    looseTypeValidation: true, options: {},
  },
});
const respond = (name, status, bodyExpr) => ({
  name, type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.1,
  parameters: { respondWith: 'json', responseBody: bodyExpr, options: { responseCode: status } },
});
const noop = (name) => ({ name, type: 'n8n-nodes-base.noOp', typeVersion: 1, parameters: {} });
const exec = (name, id, o = {}) => Object.assign({
  name, type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2,
  parameters: { workflowId: { __rl: true, value: id, mode: 'id' }, options: {} },
}, o.continue ? { onError: 'continueRegularOutput' } : {});
const execTrigger = (name) => ({ name, type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, parameters: { inputSource: 'passthrough' } });

/** HTTP node. o.fail = true gives a second "error" output. o.soft = errors never stop the flow. */
const http = (name, o) => {
  const params = { method: o.method || 'POST', url: o.url, options: { timeout: 20000 } };
  if (o.headers) { params.sendHeaders = true; params.headerParameters = { parameters: Object.entries(o.headers).map(([k, v]) => ({ name: k, value: v })) }; }
  if (o.query) { params.sendQuery = true; params.queryParameters = { parameters: Object.entries(o.query).map(([k, v]) => ({ name: k, value: v })) }; }
  if (o.body) { params.sendBody = true; params.specifyBody = 'json'; params.jsonBody = o.body; }
  const n = { name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, parameters: params, retryOnFail: true, maxTries: o.tries || 3, waitBetweenTries: 2000 };
  if (o.fail) n.onError = 'continueErrorOutput';
  if (o.soft) n.onError = 'continueRegularOutput';
  return n;
};
const j = (expr) => '={{ JSON.stringify(' + expr + ') }}';

// ---- service helpers ---------------------------------------------------------
const AT = (table) => '={{ $env.AIRTABLE_BASE_URL }}/v0/{{ $env.AIRTABLE_BASE_ID }}/' + encodeURIComponent(table);
const atH = { Authorization: '=Bearer {{ $env.AIRTABLE_TOKEN }}' };
const hsUrl = '={{ $env.HUBSPOT_BASE }}/crm/v3/objects/contacts/batch/upsert';
const hsH = { Authorization: '=Bearer {{ $env.HUBSPOT_TOKEN }}' };
const claudeH = { 'x-api-key': '={{ $env.ANTHROPIC_API_KEY }}', 'anthropic-version': '2023-06-01' };
const claudeUrl = '={{ $env.ANTHROPIC_BASE }}/v1/messages';
const claudeBody = (promptExpr) => j("{ model: $env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 300, messages: [ { role: 'user', content: " + promptExpr + ' } ] }');
const slack = (name, textExpr) => http(name, { url: '={{ $env.SLACK_WEBHOOK_URL }}', body: j('{ text: ' + textExpr + ' }'), soft: true, tries: 2 });
const atUpsert = (name, table, mergeOn, fieldsExpr, o = {}) => http(name, {
  method: 'PATCH', url: AT(table), headers: atH, fail: o.fail !== false,
  body: j("{ performUpsert: { fieldsToMergeOn: [ '" + mergeOn + "' ] }, typecast: true, records: [ { fields: " + fieldsExpr + ' } ] }'),
});

/** Failure branch: shape the error, hand it to P6 (Airtable row + Slack alert). */
const failPair = (id, step, wfName, replay, payloadExpr) => [
  codeNode('Fail: ' + id,
    "const err = $input.first().json.error || {};\nreturn [{ json: { workflow: " + JSON.stringify(wfName) + ", step: " + JSON.stringify(step) +
    ", error: String(err.message || err.description || JSON.stringify(err)).slice(0, 500), replay_path: " + JSON.stringify(replay) +
    ", payload: " + payloadExpr + ' } }];'),
  exec('Log failure: ' + id, WF.p6, { continue: true }),
];

// ---- workflow assembler --------------------------------------------------------
function wf(id, name, nodes, links, o = {}) {
  const byName = {}; nodes.forEach((n) => { if (byName[n.name]) throw new Error('duplicate node name ' + n.name); byName[n.name] = n; });
  const conns = {}; const incoming = {};
  links.forEach(([from, to, out = 0]) => {
    if (!byName[from] || !byName[to]) throw new Error('bad link ' + from + ' -> ' + to + ' in ' + name);
    conns[from] = conns[from] || { main: [] };
    while (conns[from].main.length <= out) conns[from].main.push([]);
    conns[from].main[out].push({ node: to, type: 'main', index: 0 });
    incoming[to] = (incoming[to] || 0) + 1;
  });
  // simple layered layout: depth from the roots, rows in order
  const depth = {}; const queue = nodes.filter((n) => !incoming[n.name]).map((n) => n.name);
  queue.forEach((n) => { depth[n] = 0; });
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i];
    ((conns[cur] && conns[cur].main) || []).forEach((outs) => outs.forEach((c) => {
      if (depth[c.node] === undefined || depth[c.node] < depth[cur] + 1) { depth[c.node] = depth[cur] + 1; queue.push(c.node); }
    }));
  }
  const rows = {};
  nodes.forEach((n) => {
    const d = depth[n.name] || 0; rows[d] = (rows[d] || 0) + 1;
    n.position = [d * 300, rows[d] * 170 - 120];
    n.id = uuid(name + n.name);
  });
  const settings = { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all', saveManualExecutions: true };
  if (o.errorWorkflow !== false && id !== WF.p0) settings.errorWorkflow = WF.p0;
  return { id, name, nodes, connections: conns, active: !!o.active, settings, pinData: {}, tags: [] };
}

// =============================================================================
// P0 Error alert: anything that fails without being handled lands here
// =============================================================================
const p0 = wf(WF.p0, 'P0 Error alert', [
  { name: 'Error Trigger', type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, parameters: {} },
  slack('Slack: unhandled error', "'*n8n workflow failed:* ' + $json.workflow.name + '\\nStep: ' + (($json.execution && $json.execution.lastNodeExecuted) || '?') + '\\nError: ' + (($json.execution && $json.execution.error && $json.execution.error.message) || '') + '\\n' + (($json.execution && $json.execution.url) || '')"),
], [['Error Trigger', 'Slack: unhandled error']], { active: true });

// =============================================================================
// P1 Lead intake: form -> validate -> CRM -> AI score -> log -> Meta Lead -> route
// =============================================================================
const L = "$('Normalise lead').first().json";
const S = "$('Score lead (safe parse)').first().json";
const p1 = wf(WF.p1, 'P1 Lead intake', [
  webhook('Webhook: lead', 'lead', { respond: 'responseNode' }),
  codeNode('Normalise lead', code.normaliseLead),
  ifNode('Valid email?', '={{ $json.valid }}'),
  respond('Respond 200', 200, '={{ JSON.stringify({ ok: true, event_id: $json.event_id }) }}'),
  respond('Respond 422', 422, "={{ JSON.stringify({ ok: false, error: 'A valid email is required' }) }}"),
  http('HubSpot: upsert contact', {
    url: hsUrl, headers: hsH, fail: true,
    body: j("{ inputs: [ { idProperty: 'email', id: $json.email, properties: Object.assign({ firstname: $json.name }, $env.HUBSPOT_CUSTOM_PROPS === 'true' ? { utm_source: $json.utm_source, utm_campaign: $json.utm_campaign } : {}) } ] }"),
  }),
  http('Claude: score intent', {
    url: claudeUrl, headers: claudeH, soft: true, tries: 2,
    body: claudeBody("'You score sales leads for an Amazon-seller coaching program. Reply with JSON only, like {\"intent\":\"high|medium|low\",\"reason\":\"one short sentence\"}. High means a real budget and a clear reason to act now.\\nbudget_usd: ' + " + L + ".budget_usd + '\\nwhy: ' + " + L + '.why'),
  }),
  codeNode('Score lead (safe parse)', code.parseScore),
  atUpsert('Airtable: upsert lead', 'Leads', 'email', '{ email: $json.email, name: $json.name, budget_usd: $json.budget_usd, why: $json.why, intent: $json.intent, score_reason: $json.score_reason, utm_source: $json.utm_source, utm_campaign: $json.utm_campaign, fbp: $json.fbp, fbc: $json.fbc, ua: $json.ua, ip: $json.ip, event_id: $json.event_id, source_url: $json.source_url, hubspot_id: $json.hubspot_id, received_at: $json.received_at }'),
  codeNode('Prepare Lead event', code.prepareLeadEvent),
  exec('P5: send Meta Lead event', WF.p5, { continue: true }),
  ifNode('High intent?', "={{ " + S + ".intent === 'high' }}"),
  slack('Slack: high-intent alert', "'HIGH-INTENT LEAD: ' + " + S + '.name + " (" + ' + S + ".email + ')\\nBudget: $' + " + S + ".budget_usd + ' | Source: ' + " + S + ".utm_source + '/' + " + S + ".utm_campaign + '\\nWhy: ' + " + S + ".why + '\\nAI score: ' + " + S + '.score_reason'),
  noop('Nurture (no alert)'),
  ...failPair('HubSpot', 'HubSpot: upsert contact', 'P1 Lead intake', 'lead', L + '.raw'),
  ...failPair('Airtable lead', 'Airtable: upsert lead', 'P1 Lead intake', 'lead', L + '.raw'),
], [
  ['Webhook: lead', 'Normalise lead'], ['Normalise lead', 'Valid email?'],
  ['Valid email?', 'Respond 200', 0], ['Valid email?', 'Respond 422', 1],
  ['Respond 200', 'HubSpot: upsert contact'],
  ['HubSpot: upsert contact', 'Claude: score intent', 0], ['HubSpot: upsert contact', 'Fail: HubSpot', 1], ['Fail: HubSpot', 'Log failure: HubSpot'],
  ['Claude: score intent', 'Score lead (safe parse)'], ['Score lead (safe parse)', 'Airtable: upsert lead'],
  ['Airtable: upsert lead', 'Prepare Lead event', 0], ['Airtable: upsert lead', 'Fail: Airtable lead', 1], ['Fail: Airtable lead', 'Log failure: Airtable lead'],
  ['Prepare Lead event', 'P5: send Meta Lead event'], ['P5: send Meta Lead event', 'High intent?'],
  ['High intent?', 'Slack: high-intent alert', 0], ['High intent?', 'Nurture (no alert)', 1],
], { active: true });

// =============================================================================
// P2 No-show recovery
// =============================================================================
const O = "$('Normalise outcome').first().json";
const p2 = wf(WF.p2, 'P2 No-show recovery', [
  webhook('Webhook: call outcome', 'call-outcome'),
  codeNode('Normalise outcome', code.normaliseOutcome),
  ifNode('Valid outcome?', '={{ $json.valid }}'),
  noop('Ignored (invalid outcome)'),
  ifNode('No-show?', "={{ $json.status === 'no_show' }}"),
  http('Claude: draft recovery email', {
    url: claudeUrl, headers: claudeH, soft: true, tries: 2,
    body: claudeBody("'Write a short, friendly email (3 sentences, no subject line, no sign-off) to ' + ($json.name || 'a prospect') + ' who missed a sales call today. Offer an easy way to rebook. Plain text only.'"),
  }),
  codeNode('Pick message (AI or template)', code.pickRecoveryMessage),
  http('Resend: send email', {
    url: '={{ $env.EMAIL_BASE }}/emails', headers: { Authorization: '=Bearer {{ $env.RESEND_API_KEY }}' }, fail: true,
    body: j("{ from: $env.EMAIL_FROM, to: [ $json.email ], subject: 'We missed you. Want to reschedule?', html: $json.message_html }"),
  }),
  atUpsert('Airtable: mark no-show', 'Leads', 'email', "{ email: " + O + ".email, status: 'no_show_recovery' }", { fail: false }),
  atUpsert('Airtable: mark call completed', 'Leads', 'email', "{ email: " + O + ".email, status: 'call_completed' }", { fail: false }),
  atUpsert('Airtable: log call', 'Calls', 'email', "{ email: " + O + ".email, name: " + O + ".name, outcome: " + O + ".status, recovery_sent: " + O + ".status === 'no_show' ? 'yes' : 'no', at: " + O + '.at }', { fail: false }),
  slack('Slack: call note', O + ".status === 'no_show' ? 'No-show: recovery email sent to ' + " + O + ".email : 'Call completed with ' + " + O + '.email'),
  ...failPair('email', 'Resend: send email', 'P2 No-show recovery', 'manual', O),
], [
  ['Webhook: call outcome', 'Normalise outcome'], ['Normalise outcome', 'Valid outcome?'],
  ['Valid outcome?', 'No-show?', 0], ['Valid outcome?', 'Ignored (invalid outcome)', 1],
  ['No-show?', 'Claude: draft recovery email', 0], ['No-show?', 'Airtable: mark call completed', 1],
  ['Claude: draft recovery email', 'Pick message (AI or template)'], ['Pick message (AI or template)', 'Resend: send email'],
  ['Resend: send email', 'Airtable: mark no-show', 0], ['Resend: send email', 'Fail: email', 1], ['Fail: email', 'Log failure: email'], ['Log failure: email', 'Airtable: mark no-show'],
  ['Airtable: mark no-show', 'Airtable: log call', 0], ['Airtable: mark call completed', 'Airtable: log call', 0],
  ['Airtable: log call', 'Slack: call note'],
], { active: true });

// =============================================================================
// P3 Payment to commission: Stripe -> commission (once) -> CRM -> Meta Purchase
// =============================================================================
const P = "$('Verify and parse Stripe event').first().json";
const p3 = wf(WF.p3, 'P3 Payment to commission', [
  webhook('Webhook: stripe', 'stripe', { respond: 'responseNode', raw: true }),
  Object.assign(codeNode('Verify and parse Stripe event', code.verifyAndParseStripe), { onError: 'continueErrorOutput' }),
  respond('Respond 401 (bad signature)', 401, "={{ JSON.stringify({ ok: false, error: 'invalid signature' }) }}"),
  ifNode('Skip this event?', '={{ $json.skip }}'),
  respond('Respond 200 (ignored)', 200, "={{ JSON.stringify({ ok: true, ignored: true }) }}"),
  atUpsert('Airtable: upsert commission', 'Commissions', 'payment_id', '{ payment_id: $json.payment_id, email: $json.email, amount: $json.amount, currency: $json.currency, rep: $json.rep, rate: $json.rate, commission: $json.commission, status: \'earned\', created_at: $json.created_at }'),
  respond('Respond 200 (recorded)', 200, "={{ JSON.stringify({ ok: true }) }}"),
  respond('Respond 500 (Stripe will retry)', 500, "={{ JSON.stringify({ ok: false }) }}"),
  ifNode('New payment?', '={{ ($json.createdRecords || []).length > 0 }}'),
  noop('Duplicate delivery (ignored)'),
  http('Airtable: find lead', {
    method: 'GET', url: AT('Leads'), headers: atH, soft: true,
    query: { maxRecords: '1', filterByFormula: "={{ \"{email}='\" + " + P + ".email.replace(/'/g, \"\\\\'\") + \"'\" }}" },
  }),
  http('HubSpot: mark customer', {
    url: hsUrl, headers: hsH, fail: true,
    body: j("{ inputs: [ { idProperty: 'email', id: " + P + ".email, properties: { lifecyclestage: 'customer' } } ] }"),
  }),
  atUpsert('Airtable: mark lead won', 'Leads', 'email', "{ email: " + P + ".email, status: 'won' }"),
  codeNode('Prepare Purchase event', code.preparePurchaseEvent),
  exec('P5: send Meta Purchase event', WF.p5, { continue: true }),
  slack('Slack: payment', "'PAYMENT: $' + " + P + ".amount + ' ' + " + P + ".currency + ' from ' + " + P + ".email + '\\nRep: ' + " + P + ".rep + ' | commission $' + " + P + '.commission'),
  ...failPair('commission', 'Airtable: upsert commission', 'P3 Payment to commission', 'manual', P),
  ...failPair('HubSpot customer', 'HubSpot: mark customer', 'P3 Payment to commission', 'manual', P),
  ...failPair('lead won', 'Airtable: mark lead won', 'P3 Payment to commission', 'manual', P),
], [
  ['Webhook: stripe', 'Verify and parse Stripe event'], ['Verify and parse Stripe event', 'Skip this event?', 0], ['Verify and parse Stripe event', 'Respond 401 (bad signature)', 1],
  ['Skip this event?', 'Respond 200 (ignored)', 0], ['Skip this event?', 'Airtable: upsert commission', 1],
  ['Airtable: upsert commission', 'Respond 200 (recorded)', 0], ['Airtable: upsert commission', 'Respond 500 (Stripe will retry)', 1],
  ['Respond 500 (Stripe will retry)', 'Fail: commission'], ['Fail: commission', 'Log failure: commission'],
  ['Respond 200 (recorded)', 'New payment?'],
  ['New payment?', 'Airtable: find lead', 0], ['New payment?', 'Duplicate delivery (ignored)', 1],
  ['Airtable: find lead', 'HubSpot: mark customer'],
  ['HubSpot: mark customer', 'Airtable: mark lead won', 0], ['HubSpot: mark customer', 'Fail: HubSpot customer', 1],
  ['Fail: HubSpot customer', 'Log failure: HubSpot customer'], ['Log failure: HubSpot customer', 'Airtable: mark lead won'],
  ['Airtable: mark lead won', 'Prepare Purchase event', 0], ['Airtable: mark lead won', 'Fail: lead won', 1],
  ['Fail: lead won', 'Log failure: lead won'], ['Log failure: lead won', 'Prepare Purchase event'],
  ['Prepare Purchase event', 'P5: send Meta Purchase event'], ['P5: send Meta Purchase event', 'Slack: payment'],
], { active: true });

// =============================================================================
// P4 Daily digest (schedule + manual webhook)
// =============================================================================
const p4 = wf(WF.p4, 'P4 Daily digest', [
  { name: 'Schedule: every morning', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, parameters: { rule: { interval: [{ field: 'cronExpression', expression: '0 9 * * *' }] } } },
  webhook('Webhook: digest', 'digest', { respond: 'onReceived' }),
  codeNode('Check admin key', code.checkAdminKey),
  http('Airtable: recent leads', { method: 'GET', url: AT('Leads'), headers: atH, query: { pageSize: '100', 'sort[0][field]': 'received_at', 'sort[0][direction]': 'desc' } }),
  http('Airtable: recent commissions', { method: 'GET', url: AT('Commissions'), headers: atH, query: { pageSize: '100', 'sort[0][field]': 'created_at', 'sort[0][direction]': 'desc' } }),
  http('Airtable: open failures', { method: 'GET', url: AT('Failed events'), headers: atH, query: { filterByFormula: "{status}='open'" } }),
  codeNode('Build digest', code.digestSummary),
  slack('Slack: digest', '$json.text'),
], [
  ['Schedule: every morning', 'Airtable: recent leads'], ['Webhook: digest', 'Check admin key'], ['Check admin key', 'Airtable: recent leads'],
  ['Airtable: recent leads', 'Airtable: recent commissions'], ['Airtable: recent commissions', 'Airtable: open failures'],
  ['Airtable: open failures', 'Build digest'], ['Build digest', 'Slack: digest'],
], { active: true });

// =============================================================================
// P5 Send Meta event (reusable): Conversions API, hashed, de-duplicated
// =============================================================================
const p5 = wf(WF.p5, 'P5 Send Meta event', [
  execTrigger('When called by another workflow'),
  webhook('Webhook: meta-event (replay)', 'meta-event'),
  codeNode('Normalise Meta event', code.normaliseMetaEvent),
  ifNode('Valid and Meta configured?', '={{ $json.valid && $json.configured }}'),
  noop('Skipped (invalid input or Meta not configured)'),
  { name: 'Hash email (SHA-256)', type: 'n8n-nodes-base.crypto', typeVersion: 1, parameters: { action: 'hash', type: 'SHA256', value: '={{ $json.email }}', dataPropertyName: 'email_hash', encoding: 'hex' } },
  codeNode('Build Meta request', code.buildMetaBody),
  http('Meta: send event', {
    url: '={{ $env.META_BASE }}/{{ $env.META_API_VERSION }}/{{ $env.META_DATASET_ID }}/events?access_token={{ $env.META_ACCESS_TOKEN }}',
    body: '={{ JSON.stringify($json.body) }}', fail: true,
  }),
  ...failPair('Meta', 'Meta: send event', 'P5 Send Meta event', 'meta-event', "$('Normalise Meta event').first().json.input"),
], [
  ['When called by another workflow', 'Normalise Meta event'], ['Webhook: meta-event (replay)', 'Normalise Meta event'],
  ['Normalise Meta event', 'Valid and Meta configured?'],
  ['Valid and Meta configured?', 'Hash email (SHA-256)', 0], ['Valid and Meta configured?', 'Skipped (invalid input or Meta not configured)', 1],
  ['Hash email (SHA-256)', 'Build Meta request'], ['Build Meta request', 'Meta: send event'],
  ['Meta: send event', 'Fail: Meta', 1], ['Fail: Meta', 'Log failure: Meta'],
], { active: true });

// =============================================================================
// P6 Log failure (called by every other workflow)
// =============================================================================
const R = "$('Shape failure row').first().json";
const p6 = wf(WF.p6, 'P6 Log failure', [
  execTrigger('When called by another workflow'),
  codeNode('Shape failure row', code.shapeFailure),
  http('Airtable: save failure', { url: AT('Failed events'), headers: atH, soft: true, body: j('{ typecast: true, records: [ { fields: $json } ] }') }),
  slack('Slack: failure alert', "'FAILED: ' + " + R + ".workflow + ' / ' + " + R + ".step + '\\n' + " + R + ".error + '\\nReplay: ' + " + R + '.replay_path'),
], [
  ['When called by another workflow', 'Shape failure row'], ['Shape failure row', 'Airtable: save failure'], ['Airtable: save failure', 'Slack: failure alert'],
], { active: true });

// =============================================================================
// P7 Replay failed events (call it after you fix the cause)
// =============================================================================
const p7 = wf(WF.p7, 'P7 Replay failed events', [
  webhook('Webhook: replay', 'replay'),
  codeNode('Check admin key', code.checkAdminKey),
  http('Airtable: open failures', { method: 'GET', url: AT('Failed events'), headers: atH, query: { filterByFormula: "{status}='open'" } }),
  codeNode('Pick replayable rows', code.explodeFailed),
  http('Replay: POST payload', { url: '={{ $env.N8N_WEBHOOK_BASE }}/webhook/{{ $json.replay_path }}', body: j('$json.payload'), fail: true, tries: 2 }),
  slack('Slack: replay failed', "'REPLAY FAILED for ' + $('Pick replayable rows').item.json.replay_path + ' (row ' + $('Pick replayable rows').item.json.record_id + '): ' + (($json.error && $json.error.message) || 'unknown error') + '. The row stays open.'"),
  http('Airtable: mark replayed', {
    method: 'PATCH', url: AT('Failed events'), headers: atH, soft: true,
    body: j("{ records: [ { id: $('Pick replayable rows').item.json.record_id, fields: { status: 'replayed', replayed_at: new Date().toISOString() } } ] }"),
  }),
], [
  ['Webhook: replay', 'Check admin key'], ['Check admin key', 'Airtable: open failures'], ['Airtable: open failures', 'Pick replayable rows'],
  ['Pick replayable rows', 'Replay: POST payload'], ['Replay: POST payload', 'Airtable: mark replayed', 0], ['Replay: POST payload', 'Slack: replay failed', 1],
], { active: true });

// ---- validate and write ---------------------------------------------------------
const all = [p0, p1, p2, p3, p4, p5, p6, p7];
const check = (str, where) => {
  if (typeof str !== 'string' || str[0] !== '=') return;
  const open = (str.match(/\{\{/g) || []).length; const close = (str.match(/\}\}/g) || []).length;
  if (open !== close) throw new Error('Unbalanced {{ }} in ' + where + ': ' + str.slice(0, 120));
};
const walk = (o, where) => { if (o && typeof o === 'object') Object.entries(o).forEach(([k, v]) => (typeof v === 'string' ? check(v, where + '.' + k) : walk(v, where + '.' + k))); };
all.forEach((w) => w.nodes.forEach((n) => walk(n.parameters, w.name + ' / ' + n.name)));

fs.mkdirSync(OUT, { recursive: true });
const files = { p0: '0-error-alert', p1: '1-lead-intake', p2: '2-no-show-recovery', p3: '3-payment-to-commission', p4: '4-daily-digest', p5: '5-send-meta-event', p6: '6-log-failure', p7: '7-replay-failed-events' };
Object.entries({ p0, p1, p2, p3, p4, p5, p6, p7 }).forEach(([k, w]) => {
  fs.writeFileSync(path.join(OUT, files[k] + '.json'), JSON.stringify(w, null, 2) + '\n');
});
console.log('wrote ' + all.length + ' workflows to ' + OUT + ' (' + all.reduce((a, w) => a + w.nodes.length, 0) + ' nodes)');
