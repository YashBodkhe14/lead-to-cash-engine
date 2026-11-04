# The 5-minute Loom: script for this build

Goal: show one funnel working end to end, show that you build for failure, and show you can explain it.
Target length **4:40**. Speak plainly. Read the beats, not word for word.

## Before you record (10 min)

1. Decide which parts are **live** and which are the **mock** (HubSpot and email are often still the mock; that is fine). Write it down, you will say it out loud at the start.
2. Reset the data. Open these tabs in order: architecture diagram (README), landing page, control room, n8n *Executions*, Airtable, Slack, Meta *Test events*.
3. Hide tokens and keys. Do not show the n8n credentials or `.env`.
4. Close notifications. Test the microphone for 30 seconds.

## Timeline

| Time | On screen | Say |
| --- | --- | --- |
| **0:00 to 0:25** | Your face, then the diagram | "Hi, I'm Yash, a DevOps and cloud engineer in Pune. You asked for an automation I've built, so I built one for your kind of business: a coaching funnel. A lead comes in, gets scored, lands in the CRM, books a call, pays, and the commission and the Meta conversion are handled automatically. I built it in n8n over the last few days. Slack, Airtable and Meta are live in this recording; [HubSpot and email are the bundled mock]." |
| **0:25 to 1:00** | Diagram | Walk it left to right in one breath. Name the two guarantees: "every step is safe to repeat, and no failure is silent." |
| **1:00 to 2:00** | Landing page, then Slack, Airtable, n8n execution | Open the landing page with `?utm_source=meta&utm_campaign=fba-webinar`. Submit a real-looking lead. "The page answers instantly; the work happens in the background." Show the execution lighting up, the Slack alert with the AI score, the Airtable row with UTMs and browser ids. Submit again: "no duplicate row, because it's an upsert." |
| **2:00 to 2:45** | Meta Test events | "The pixel fired a Lead event in the browser; my server fired the same event with the same event ID. Meta recognises them as one. The email is SHA-256 hashed before it leaves my server, and I send the browser ID and click ID to improve matching." |
| **2:45 to 3:30** | Stripe payment, Airtable Commissions, Slack, Test events | Pay the test link (or control room). "Stripe sends a signed webhook; I verify the signature first. The commission is an upsert on the payment ID, so a retry can't pay a rep twice. Then the customer is marked won and a server-side Purchase event goes to Meta with the value, using the identifiers I stored at lead time." Click *Same payment again*: nothing doubles. |
| **3:30 to 4:15** | Control room *Take Meta down*, new lead, Failed events, Slack, *Replay* | "Now I'll break it. Meta is failing. The call retries three times, then the payload is saved here and I get this Slack alert. I fix the cause and replay: it's sent, marked replayed, no duplicates." |
| **4:15 to 4:45** | Your face | Two or three plain sentences about your real production work, **no screens, no system names, no numbers you can't share**. See `docs/WALKTHROUGH.md` for the vocabulary. Example shape: "At work I run the delivery and reliability side of a payments platform: pipelines, monitoring and alerting so failures are caught early. This build applies the same habits to a revenue funnel." |
| **4:45 to 5:00** | Your face | "The code, tests and README are on GitHub, linked below. I'd bring this same approach, build it, make it observable, make it recoverable, to your sales, finance and onboarding systems. I'm on a three-month notice period and I'm happy to talk through the timeline openly. Thanks for watching." |

## If you are short on time, cut in this order

1. The Bajaj paragraph (shorten it to one sentence).
2. The second landing-page submit.
3. Never cut: the Meta event, the payment-once proof, the failure and replay.

## Do and don't

- **Do** say clearly which services are live and which are mocked.
- **Do** pause one second after each result so the viewer can read it.
- **Don't** claim years of Make, n8n or CRM experience you don't have. Say what you built and when.
- **Don't** show employer information, keys, tokens or real customer data.
- **Don't** apologise for the demo domain. "I built it for a funnel like yours" is a strength.

## Loom description (paste under the video)

> Five-minute walkthrough of a Lead-to-Cash engine I built in n8n for a coaching-style funnel: lead capture and AI scoring, CRM and Airtable sync, de-duplicated server-side Meta Conversions API events, Stripe payment to a single commission, and failure alerts with replay. Code, tests and README: [GitHub link].
