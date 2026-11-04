# Lead-to-Cash Engine

### The revenue-operations autopilot for ad-driven businesses.

From ad click to paid customer, with every system in sync, every conversion tracked, every commission exact, and every failure caught before it costs you money.

> **Proprietary software.** Copyright (c) 2026 Yash Bodkhe. All rights reserved. See [LICENSE](LICENSE).

## The problem it solves

Most funnels are held together by copy-paste, spreadsheets and webhooks nobody is watching. Ad platforms report fewer conversions than payments show, hot leads wait hours for a reply, the same person lands in the CRM three times, a sales rep is paid twice because a payment event arrived twice, and a broken integration is found two weeks late.

## What it does

It runs on **n8n** and takes a lead from the first click to a paid customer:

- captures leads from a landing page and **scores intent with Claude** (with a safe fallback when the AI misbehaves)
- creates or updates the contact in **HubSpot** and logs it in **Airtable**, without duplicates
- alerts sales in **Slack** for high-intent leads
- sends **server-side Meta Conversions API** events (hashed email, shared `event_id` for de-duplication with the browser pixel)
- turns a signed **Stripe** payment into **exactly one commission row**, marks the customer won, and sends a Meta `Purchase` event with the order value
- runs **no-show recovery**: an AI-drafted email, a status change and a call log
- sends a **daily digest**
- when anything fails: retries, logs the payload to a **dead-letter table**, alerts Slack, and can **replay** the failure once you fix the cause

It runs in **demo mode** with no accounts at all (a bundled mock server stands in for every service), and switches to live services one block of `.env` at a time.

```mermaid
flowchart LR
  A[Landing page + Meta pixel] -->|POST /webhook/lead| B[P1 Lead intake]
  B --> C[HubSpot upsert]
  B --> D[Claude intent score]
  B --> E[Airtable log]
  B --> F[P5 Meta Lead event]
  B --> G[Slack alert if high intent]
  H[Stripe checkout.session.completed] -->|signed webhook| I[P3 Payment to commission]
  I --> J[Airtable commission, once per payment]
  I --> K[HubSpot: customer]
  I --> L[P5 Meta Purchase event]
  M[Booking tool] -->|no-show| N[P2 No-show recovery]
  B -. failure .-> O[P6 Log failure: Airtable + Slack]
  I -. failure .-> O
  F -. failure .-> O
  O --> P[P7 Replay failed events]
```

![Control room: live view of what each system received](docs/img/control-room.png)

## Quick start (demo mode, about 5 minutes)

You need Docker Desktop. For the tests you also need Node 20 or newer.

```bash
cp .env.example .env
docker compose --profile demo up
```

1. Open n8n at <http://localhost:5678> and create the owner account once. The 8 workflows are already imported and published.
2. Open the **control room** at <http://localhost:4010/demo.html>. Click through the buttons on the left and watch each system's received data appear on the right.
3. The landing page is at <http://localhost:4010>.

No Docker? Run the mock only with `npm run demo`, and run n8n yourself (see `docs/SETUP.md`).

## What is in the box

| Workflow | Trigger | What it does |
| --- | --- | --- |
| **P1 Lead intake** | `POST /webhook/lead` | Validate, respond at once, HubSpot upsert, Claude score, Airtable upsert, Meta Lead event, Slack alert or nurture |
| **P2 No-show recovery** | `POST /webhook/call-outcome` | AI-drafted email via Resend, lead status, call log, Slack |
| **P3 Payment to commission** | `POST /webhook/stripe` | Verify signature, one commission per payment, HubSpot customer, Meta Purchase, Slack |
| **P4 Daily digest** | 09:00 daily or `POST /webhook/digest` | Leads, revenue, commission and open failures to Slack |
| **P5 Send Meta event** | called by P1 and P3, or `POST /webhook/meta-event` | Hash email, build the event, POST to the Conversions API |
| **P6 Log failure** | called by all | Save the failed payload to Airtable and alert Slack |
| **P7 Replay failed events** | `POST /webhook/replay` | Re-send each open failure, mark it replayed |
| **P0 Error alert** | n8n error workflow | Catch-all alert for anything unexpected |

`replay` and `digest` need the header `x-admin-key: <ADMIN_KEY>`.

## Design decisions worth knowing

- **Respond first, work after.** The lead webhook answers in milliseconds, so the visitor never waits on a CRM.
- **Idempotent by construction.** Airtable writes are upserts (`performUpsert` on `email` or `payment_id`), HubSpot uses create-or-update by email, and Meta events carry a stable `event_id`. Stripe retrying, or you replaying, never double counts.
- **Acknowledge Stripe only after the commission is saved.** If saving fails, the workflow answers 500 and Stripe retries on its own.
- **Verify before trusting.** The Stripe signature (HMAC-SHA256 with a five minute tolerance) is checked in the first node. A forged call gets 401 and writes nothing.
- **AI is a helper, not a dependency.** Claude's reply is parsed defensively; any problem falls back to "medium" and the lead still flows.
- **Nothing is lost silently.** Every HTTP node retries; every failure path ends in the dead-letter table plus a Slack alert; an unhandled error reaches P0.
- **No secrets in git.** Workflows read credentials from environment variables. Workflow JSON is generated from `scripts/build-workflows.js` and the tested logic in `workflows/src/code.js`.

## Testing

```bash
npm test            # 27 unit and structure tests, no n8n needed
npm run test:e2e    # 17 end-to-end checks against running n8n + the mock server
npm run check       # fails if workflow JSON is out of date with the generator
```

The end-to-end suite posts real requests (including a correctly and an incorrectly signed Stripe webhook), then asks the mock services exactly what they received. It covers de-duplication, the 422 path, AI fallback, retries, dead-letter, replay, no-show recovery, the digest and admin-key protection.

## Going live

See `docs/SETUP.md` for the step-by-step: Slack, Airtable (`npm run airtable:setup` creates the tables), HubSpot, Claude, Resend, Meta Conversions API and Stripe test mode. Each service is switched from mock to real by changing one block in `.env`.

## Known limits (honest list)

- Tested on n8n 2.35.7 run directly with Node. The Docker Compose file is provided but was not run in the build environment, so run the quick start once and tell me if anything differs.
- Meta Graph API versions expire. `META_API_VERSION` in `.env` must be a current version from Meta's changelog.
- The browser pixel needs a real Meta pixel id and an https page to be verified in Meta's Test Events; server events can be verified from anywhere.
- `HUBSPOT_CUSTOM_PROPS=true` needs custom contact properties created in HubSpot first.
- The mock services imitate only the calls this engine makes. They are for demos and tests, not a full simulation of the real APIs.

## Layout

```
workflows/            importable n8n workflows (generated) + src/code.js (tested logic)
scripts/              build-workflows.js, airtable-setup.js, bootstrap.sh
mock/server.js        zero-dependency mock of HubSpot, Airtable, Slack, Meta, Claude, email
landing/              landing page with pixel + hidden fields, and the demo control room
tests/                unit tests and the end-to-end suite
docs/                 SETUP, WALKTHROUGH, DEMO-SCRIPT, PRODUCT, RUNBOOK
```

## License

Proprietary. All rights reserved. No copying, redistribution, hosting or reuse without written permission. See [LICENSE](LICENSE).
