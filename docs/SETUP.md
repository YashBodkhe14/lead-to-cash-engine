# Setup: from GitHub to a recorded demo (about 4 hours)

Follow this top to bottom. Every part ends with a **checkpoint**: do not move on until it is true.
If you run short on time, the rule is simple: **Part A to C are mandatory, D is the part that impresses most, E and F are upgrades.**

| Time | Part | What you will have |
| --- | --- | --- |
| 0:00 to 0:25 | A. Install and run demo mode | The whole engine running on your laptop |
| 0:25 to 0:50 | B. GitHub | Your repo online, with CI |
| 0:50 to 1:20 | C. Understand it | You can explain every workflow |
| 1:20 to 2:20 | D. Go live: Slack, Airtable, Meta | Real alerts, a real log, a real verified CAPI event |
| 2:20 to 3:00 | E. Go live: Stripe, Claude, HubSpot, email | The full chain on real services |
| 3:00 to 4:00 | F. Rehearse, record, submit | The Loom and the form |

Part A alone already gives you a complete, honest demo. Everything after it makes the demo more real.

---

## Part A. Install and run demo mode (25 min)

**1. Install three things** (skip what you already have):
- Docker Desktop: <https://www.docker.com/products/docker-desktop/> (start it, wait for "Engine running")
- Node.js 22 (LTS): <https://nodejs.org>
- Git: <https://git-scm.com/downloads>

Check in a terminal: `docker --version`, `node -v`, `git --version`.

**2. Get the project.** Unzip the folder I gave you, then in a terminal:

```bash
cd lead-to-cash-engine
cp .env.example .env          # on Windows PowerShell: copy .env.example .env
docker compose --profile demo up
```

The first start downloads the n8n image (a few minutes). Wait until the log says n8n is ready.

**3. Open n8n** at <http://localhost:5678> and create the owner account (any email and password, this stays on your laptop). You will see **8 workflows** already imported and published (P0 to P7).

**4. Open the control room** at <http://localhost:4010/demo.html> and click, in this order: *New high-intent lead*, *Same lead again*, *Stripe payment*, *Same payment again*, *Take Meta down*, *New high-intent lead*, *Replay failed events*. Watch the right-hand panels.

**5. Run the tests** (in a second terminal, in the same folder):

```bash
npm test          # 27 unit tests
npm run test:e2e  # 17 end-to-end checks (needs the stack from step 2 running)
```

For the end-to-end tests to pass `ADMIN_KEY` must match your `.env`. By default it is `change-me`, which matches the control room too.

> **Checkpoint A:** the control room shows data in every panel, `npm test` is green, `npm run test:e2e` says 17/17.
> If Docker will not start the stack, tell me the exact error text. As a fallback you can run the mock with `npm run demo` and n8n with `npx n8n` (set the environment variables from `.env`, replacing `mock:4010` with `localhost:4010`).

---

## Part B. GitHub (25 min)

**1. Create the repository.** On <https://github.com> sign in, click **New repository**:
- Name: `lead-to-cash-engine`
- **Private** (this is your product: a public repo can be copied by anyone in seconds) and **leave "Add README / .gitignore / license" unticked**
- Create repository, and keep the page open.

**2. Push your code.** In the project folder:

```bash
git init -b main
git config user.name  "Yash Bodkhe"
git config user.email "your-github-email@example.com"
git add .
git status        # IMPORTANT: .env must NOT be in this list (it is ignored). Stop if it is.
git commit -m "Lead-to-Cash Engine: n8n workflows, mock services, tests, docs"
git remote add origin https://github.com/YOUR-USERNAME/lead-to-cash-engine.git
git push -u origin main
```

If Git asks you to sign in, use the browser prompt. If it fails, install the GitHub CLI (<https://cli.github.com>) and run `gh auth login`, then push again.

**3. Make it look professional** (5 min):
- Repository page, gear icon next to **About**: add the description *"RevOps automation on n8n: lead capture, AI scoring, server-side Meta CAPI, Stripe to commission, failure replay"* and topics `n8n`, `revops`, `automation`, `meta-conversions-api`, `stripe`, `airtable`, `hubspot`, `claude`.
- Open the **Actions** tab: the CI run should turn green (it runs the unit tests and checks the workflows are up to date).
- Do not make the repository public. To show people your work, use the showcase repository described in `docs/PRODUCT.md` (screenshots and README only, no code) and your Loom.

**4. Safety rule for the whole project.** Real keys live only in `.env` on your laptop. Never paste a key into a workflow, a README, a screenshot or the Loom. If you ever commit one by mistake, revoke the key immediately; deleting the commit is not enough.

> **Checkpoint B:** the repo is online, the README renders with the diagram, the CI badge/run is green, and `.env` is not in the repo.

---

## Part C. Understand what you built (30 min)

Read `docs/WALKTHROUGH.md` while clicking around the workflows in n8n. You need to be able to explain, without looking: the flow of P1, why upserts matter, what `event_id` does, why Stripe is acknowledged late, and what happens when Meta is down. The interview questions at the end of that file are the ones to rehearse out loud.

> **Checkpoint C:** you can explain the architecture diagram in 60 seconds without notes.

---

## Part D. Go live: Slack, Airtable, Meta (60 min)

Switch services from the mock to real ones **one at a time**. After each, edit `.env`, then apply it with:

```bash
docker compose --profile demo up -d --force-recreate n8n
```

and confirm in the control room (or the e2e test) that it still works. You can mix real and mock services freely.

### D1. Slack (10 min)
1. <https://api.slack.com/apps> > **Create New App** > *From scratch* > name it, pick your workspace (create a free workspace if needed).
2. **Incoming Webhooks** > turn on > **Add New Webhook to Workspace** > pick a channel (e.g. `#revops-alerts`).
3. Copy the URL into `.env`: `SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...`

### D2. Airtable (20 min)
1. <https://airtable.com> > create a base named *Lead-to-Cash*. Copy the base id from the URL (`airtable.com/appXXXXXXXX/...`).
2. <https://airtable.com/create/tokens> > create a **personal access token** with scopes `data.records:read`, `data.records:write`, `schema.bases:read`, `schema.bases:write`, and access to that base.
3. Create the four tables automatically:
   ```bash
   AIRTABLE_TOKEN=patXXXX AIRTABLE_BASE_ID=appXXXX npm run airtable:setup
   ```
   (PowerShell: `$env:AIRTABLE_TOKEN="patXXXX"; $env:AIRTABLE_BASE_ID="appXXXX"; npm run airtable:setup`)
4. In `.env` set `AIRTABLE_BASE_URL=https://api.airtable.com`, `AIRTABLE_BASE_ID=appXXXX`, `AIRTABLE_TOKEN=patXXXX`.

### D3. Meta Conversions API (30 min), the most valuable piece
1. <https://business.facebook.com> > **Events Manager** > **Connect data sources** > **Web** > create a dataset (pixel). Copy the **dataset ID**.
2. Dataset **Settings** > **Conversions API** > **Generate access token**. Copy it.
3. Dataset **Test events** tab: copy the **test event code** (looks like `TEST12345`).
4. `.env`:
   ```
   META_BASE=https://graph.facebook.com
   META_API_VERSION=<current version from developers.facebook.com/docs/graph-api/changelog>
   META_DATASET_ID=<dataset id>
   META_ACCESS_TOKEN=<token>
   META_TEST_EVENT_CODE=<test code>
   ```
5. In `landing/config.js` set `PIXEL_ID` to the same dataset id.
6. Open the landing page (<http://localhost:4010>), add `?utm_source=meta&utm_campaign=fba-webinar` to the address, submit the form, then open **Test events** in Events Manager.
   You should see a server `Lead` event with your event id. If the pixel also loads (it can need an https page), you will see the browser copy and Meta marks them **deduplicated**.
7. Take a **screenshot** of this screen for the README and the Loom (hide the access token).

> **Checkpoint D:** a lead submitted on the landing page produces a Slack message, a row in your real Airtable, and a `Lead` event visible in Meta Test events.
> If Test events shows nothing: check the dataset id, the token, the test code, and look in Airtable *Failed events* for the error text.

---

## Part E. Go live: Stripe, Claude, HubSpot, email (40 min)

### E1. Stripe test mode (15 min)
1. <https://dashboard.stripe.com> with **Test mode** on. Create a product ($497) and a **Payment Link**.
2. Install the Stripe CLI (<https://docs.stripe.com/stripe-cli>) and run:
   ```bash
   stripe login
   stripe listen --events checkout.session.completed --forward-to localhost:5678/webhook/stripe
   ```
   It prints a signing secret `whsec_...`. Put it in `.env` as `STRIPE_WEBHOOK_SECRET`, then re-create the n8n container.
3. Open your Payment Link, add `?client_reference_id=maya` to the URL (that becomes the sales rep), pay with the test card `4242 4242 4242 4242`, any future date and CVC, **using the same email as a lead you submitted**.
4. Check Airtable *Commissions* (one row, 10%), the lead's status *won*, and a `Purchase` event in Meta Test events.

### E2. Claude scoring (5 min)
<https://console.anthropic.com> > API keys > create a key (set a small spend limit). In `.env`: `ANTHROPIC_BASE=https://api.anthropic.com`, `ANTHROPIC_API_KEY=...`, and check the docs for a current small model name for `CLAUDE_MODEL`.

### E3. HubSpot (10 min)
Create a free HubSpot account, then create a **private app** (search "private app" in settings; HubSpot has been moving it under Development) with scopes `crm.objects.contacts.read` and `crm.objects.contacts.write`. In `.env`: `HUBSPOT_BASE=https://api.hubapi.com` and `HUBSPOT_TOKEN=...`.

### E4. Email for no-show recovery (10 min, optional)
<https://resend.com> > API key. `EMAIL_BASE=https://api.resend.com`, `RESEND_API_KEY=...`, `EMAIL_FROM="Launch Lab <onboarding@resend.dev>"`. On the free test sender you can only email your own account address, so test the no-show with your own email.

> **Checkpoint E:** one lead through to one payment works on real services. If one service gives you trouble, put it back to the mock and carry on; say so in the Loom.

---

## Part F. Rehearse, record, submit (60 min)

1. Read `docs/DEMO-SCRIPT.md`. Reset the data (control room > *Reset all demo data* for the mock parts, or clear your test rows in Airtable).
2. Rehearse twice with a timer. Aim for 4:40.
3. Record with Loom (<https://www.loom.com>, free plan, 5 minutes per video). Test the microphone first.
4. **Say which parts are live and which are the bundled mock.** Honesty here protects you.
5. Put the Loom link and the GitHub link in the application form and in your message to the recruiter.

## Optional: make it public (not needed for the demo)

To let a hosted landing page reach your laptop, run `cloudflared tunnel --url http://localhost:5678` (Cloudflare's free quick tunnel), then set `PUBLIC_URL` and `WEBHOOK_BASE` in `landing/config.js` to the tunnel address and host the landing folder on GitHub Pages. Tear the tunnel down when you finish.

## When something breaks

| Symptom | Check |
| --- | --- |
| n8n workflow shows an error in *Executions* | open the failed execution, the red node shows the exact error |
| Nothing arrives in Airtable | token scopes and base id; the mock returns a clear 401 when a token is empty, so a real 401 usually means a wrong or empty variable |
| Env change had no effect | you must re-create the container: `docker compose up -d --force-recreate n8n` |
| Stripe says signature invalid | `STRIPE_WEBHOOK_SECRET` must be the one printed by the current `stripe listen` session |
| Meta shows nothing | wrong dataset or token, missing `META_TEST_EVENT_CODE`, or an expired `META_API_VERSION` |
| Port already in use | stop the other program, or change the left side of `"5678:5678"` in `docker-compose.yml` |
