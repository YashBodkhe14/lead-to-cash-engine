# Walkthrough: how it works, and how to explain it

Read this once with n8n open. Everything here is true of the code in this repo.

## The one idea behind the whole system

A funnel is a chain of systems that must agree: ad platform, page, CRM, payments, finance, sales. Each hand-off can fail or repeat. This engine is built around two guarantees:

1. **Safe to repeat.** Any step can run twice and the result is the same as running it once.
2. **Never silent.** Any step that fails is retried, then stored with its data, then announced, then replayable.

## P1 Lead intake (the main path)

| # | Node | Why it is there |
| --- | --- | --- |
| 1 | Webhook: lead | Receives the form post. Set to answer only when told to ("respond with a node"). |
| 2 | Normalise lead | Trims and lower-cases the email, validates it, keeps `fbp`, `fbc`, user agent, IP and the browser's `event_id`, and keeps the untouched original payload in `raw` for replay. |
| 3 | Valid email? | Bad input gets **422** and stops. Good input continues. |
| 4 | Respond 200 | The visitor gets an answer now. Everything after happens in the background, so a slow CRM never slows the page. |
| 5 | HubSpot: upsert contact | Create-or-update by email, so the same person is never duplicated. |
| 6 | Claude: score intent | Asks for `{"intent": high/medium/low}` only. Errors do not stop the flow. |
| 7 | Score lead (safe parse) | Finds the JSON even if wrapped in text. Anything unexpected becomes `medium`. |
| 8 | Airtable: upsert lead | One row per email. Stores the browser ids needed for the later Purchase event. |
| 9 | P5: send Meta Lead event | The server-side copy of the pixel's Lead event, with the same `event_id`. |
| 10 | High intent? | Yes: Slack alert to sales. No: nurture path. |

Each HubSpot and Airtable node has retries (3 tries, 2 seconds apart) and an **error output** wired to the failure logger.

## P5 Send Meta event (reusable)

- Called by P1 (Lead) and P3 (Purchase). Also callable over HTTP for replays.
- **Hash email (SHA-256)**: Meta wants identifiers hashed. The email is trimmed and lower-cased first, otherwise the hash will not match what Meta has.
- **Build Meta request**: `event_name`, `event_time`, `event_id`, `action_source`, `user_data` (hashed email, `fbp`, `fbc`, user agent, IP), and `custom_data` (value, currency) for purchases. If there is no browser data (a payment with no stored lead) the event is sent as `system_generated`.
- `test_event_code` is added only if set, so test traffic stays out of real reporting.
- If Meta is not configured, the step is skipped, not failed.

**Why `event_id` matters.** The browser pixel and your server both report the same lead. Meta de-duplicates two events with the same `event_name` and `event_id`. Without it, conversions are counted twice.

**Why store `fbp`/`fbc` at lead time.** A payment can happen days after the click. By then the browser is gone. Storing the identifiers lets the Purchase event still be matched to the ad click.

## P3 Payment to commission

1. **Verify and parse**: recomputes the Stripe HMAC signature over the raw body and rejects forged or stale calls (**401**).
2. **Upsert commission on `payment_id`**: the second delivery of the same payment cannot create a second row. The response says whether the row was *created* or *updated*.
3. **Acknowledge Stripe only after step 2 succeeds.** If saving fails, we answer 500 and Stripe retries by itself.
4. Only a *newly created* commission continues: HubSpot lifecycle `customer`, Airtable lead status `won`, Meta `Purchase` with the order value, Slack message. A duplicate delivery stops quietly.

## P6, P7, P0: failure handling

- **P6 Log failure** stores the workflow, the step, the error and the exact payload in Airtable *Failed events* (status `open`), then alerts Slack.
- **P7 Replay** reads open rows, re-sends each payload to the original webhook, and marks the row `replayed`. This is safe because of the upserts and stable event ids. If a replay fails, Slack says so and the row stays open.
- **P0 Error alert** is n8n's own error workflow, a catch-all for anything not handled above (for example, a code error).

## P2 and P4

- **P2** reacts to a booking tool saying `no_show` or `showed`. For no-shows, Claude drafts a short friendly email (a template is used if the AI fails), the email is sent, the lead status becomes `no_show_recovery`, the call is logged and Slack is told.
- **P4** runs every morning and on demand: leads in 24 hours, high-intent count, payments, revenue, commission and open failures.

## Interview questions to rehearse out loud

1. **What happens if Stripe sends the same webhook twice?** The commission is an upsert keyed on `payment_id`, so it is created once. The workflow checks the "created" list in the response and only then continues, so Meta and Slack also fire once. The Purchase `event_id` is built from the payment id, so even a resend to Meta would be de-duplicated.
2. **What if Meta is down?** The call retries three times. Then the payload is saved in the Failed events table and Slack is alerted. After the cause is fixed, one replay call re-sends it. Nothing is lost and nothing is duplicated.
3. **Why respond before doing the work?** Form posts should be fast and should never fail because a downstream system is slow. Failures are handled by retries and replay instead.
4. **Why hash the email, and how?** Ad platforms require hashed customer data so personal data is not sent in clear text. I trim and lower-case first, then SHA-256 and hex-encode.
5. **Why Airtable upserts instead of "search then create"?** Search-then-create has a race: two requests at once can both miss and both create. An upsert on a unique key is one atomic step.
6. **How do you stop the AI from breaking the flow?** I ask for JSON only, parse it defensively, validate the label against an allowed list, and fall back to `medium`. The lead flows either way, and the row records whether it was scored.
7. **How do you keep secrets safe?** They live in environment variables and `.env` (git-ignored). The workflow JSON contains only references such as `$env.AIRTABLE_TOKEN`, and a test fails if a token-looking string appears.
8. **How would this scale or change for a client?** Same workflows, a separate `.env` and n8n instance per client; adapters (HTTP nodes with configurable base URLs) swap HubSpot for GoHighLevel or Close, Airtable for a database, Resend for another email provider.
9. **What would you add next?** GoHighLevel and Close adapters, TikTok and Google conversion adapters, a booking-tool integration (Cal.com or Calendly) that feeds P2, QuickBooks invoice sync, a consent check before sending any conversion event, and a small dashboard.
10. **What are the limits of this build?** The demo uses a mock server in place of real services unless you switch them on; tracking needs consent handling in production; and Meta API versions and platform terms change, so the version is configurable.
