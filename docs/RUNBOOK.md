# Runbook

For whoever runs the engine day to day.

## What you will see

| Signal | Meaning | What to do |
| --- | --- | --- |
| Slack: `HIGH-INTENT LEAD` | A hot lead arrived | Sales follows up |
| Slack: `PAYMENT` | A payment was recorded, commission earned | Nothing, informational |
| Slack: `FAILED: <workflow> / <step>` | A step failed after three tries and was saved | See "A step failed" below |
| Slack: `n8n workflow failed` | An unexpected error (P0 catch-all) | Open *Executions* in n8n, read the red node |
| Slack: `REPLAY FAILED` | A replay did not succeed; the row stays open | Fix the cause, replay again |
| Slack: `Daily digest` | Morning summary | Read open failures; should be 0 |

## A step failed

1. Read the Slack alert: it names the workflow, the step and the error text.
2. Open Airtable > **Failed events**, find the `open` row. The `payload` column holds the exact data that failed.
3. Fix the cause. Typical causes: an expired or wrong token, a service outage, a changed API field.
4. Replay everything that is open:
   ```bash
   curl -X POST http://localhost:5678/webhook/replay -H "x-admin-key: $ADMIN_KEY"
   ```
5. Check the row became `replayed`. Rows with `replay_path = manual` are not replayed automatically (they are partial failures after the commission or lead was already saved); fix them by hand and set status to `done`.

Replays are safe: the writes are upserts and Meta events carry stable ids.

## Everyday operations

| Task | How |
| --- | --- |
| Change the commission rate | Edit `COMMISSION_RATE` in `.env`, then `docker compose up -d --force-recreate n8n` |
| Assign a payment to a rep | Add `?client_reference_id=<rep>` to the Stripe Payment Link URL, or set `metadata.rep` on the checkout session |
| Rotate a token | Create the new token, update `.env`, re-create the container, then revoke the old token |
| Update the Meta API version | Set `META_API_VERSION` to a current version from Meta's changelog; test in Test events |
| Go from testing to production on Meta | Clear `META_TEST_EVENT_CODE` once events look right in Test events |
| Run the digest now | `curl -X POST http://localhost:5678/webhook/digest -H "x-admin-key: $ADMIN_KEY"` |
| Change a workflow | Edit `scripts/build-workflows.js` or `workflows/src/code.js`, run `npm run build && npm test`, commit; to load it into n8n set `FORCE_REIMPORT=1` for one start (this overwrites edits made in the n8n editor, so export first) |
| Upgrade n8n | Change the image tag in `docker-compose.yml`, back up the volume first, start it, and run `npm run test:e2e` in demo mode |

## Endpoints

| Method and path | Auth | Body |
| --- | --- | --- |
| `POST /webhook/lead` | none (public, from the landing page) | `name, email, budget_usd, why, utm_source, utm_campaign, fbp, fbc, event_id, source_url, ua` |
| `POST /webhook/stripe` | Stripe signature | Stripe's `checkout.session.completed` event |
| `POST /webhook/call-outcome` | none (restrict in production) | `{ email, name, status: "no_show" or "showed" }` |
| `POST /webhook/meta-event` | none (used for replay) | `event_name, event_id, email, fbp, fbc, ip, ua, source_url, value, currency` |
| `POST /webhook/replay` | `x-admin-key` | empty |
| `POST /webhook/digest` | `x-admin-key` | empty |

In production, put n8n behind https, allow only the paths you need through your proxy, and restrict `call-outcome` and `meta-event` by IP or a shared secret.

## Backups

- Workflows: in git (this repo).
- n8n data (execution history, owner account): the `n8n_data` Docker volume. Back it up with `docker run --rm -v lead-to-cash-engine_n8n_data:/data -v "$PWD":/backup alpine tar czf /backup/n8n_data.tgz -C /data .`
- Business data: Airtable and HubSpot are the source of truth; use their own export or backup features.

## Common errors

| Error | Likely cause |
| --- | --- |
| `401` from a service | Empty or wrong token variable; env changes need a container re-create |
| `Invalid or expired Stripe signature` | Wrong `STRIPE_WEBHOOK_SECRET`, an old `stripe listen` session, or a clock more than five minutes off |
| Meta `400` with code 100 | A field in the wrong shape, an unhashed or non-lowercase email, or a missing user agent on a website event |
| Meta event appears but is not matched | Too few identifiers: check `fbp`, `fbc`, IP and user agent are being stored |
| Events counted twice in Meta | `event_name` or `event_id` differs between browser and server |
| Airtable `422` | A field name in the workflow does not exist in the table; run `npm run airtable:setup` on a fresh base |
| `Cannot find module 'crypto'` in a Code node | `NODE_FUNCTION_ALLOW_BUILTIN=crypto` is missing on the n8n container |
