# n8n + AI workflow automations (portfolio project)

Three production-style n8n workflows with LLM steps, error handling, retries and idempotency. They run end to end on a laptop with **no paid credentials**: a tiny local mock server stands in for the LLM, Google Sheets, Slack and Gmail, and every mock is swapped for the real service by editing one `Config` node per workflow.

Everything below was run on n8n 2.50.8 (self-hosted, localhost only). Numbers come from `results/results.json`, produced by `npm test`.

## What each automation saves you

| Workflow | Replaces this manual work | What you get |
|---|---|---|
| **1. Lead intake + AI qualification** | Reading every web-form enquiry, deciding which are worth a call, copying them into a sheet, typing a first reply | Junk and spam rejected at the door, duplicates ignored, every real lead scored 0-100 with a one-line summary, hot leads pinged to Slack within seconds, all leads logged to a sheet, a personalised reply waiting in Gmail drafts |
| **2. Invoice inbox to spreadsheet** | Opening each emailed PDF invoice and re-typing vendor, date, tax and total | PDF text extracted, fields pulled by the LLM, arithmetic and date checks run, clean invoices land in the sheet, anything suspicious (totals do not add up, future date, unreadable file) goes to a "needs review" queue with the reasons |
| **3. Daily AI digest** | Skimming several news feeds every morning | RSS feeds merged, anything already sent is skipped, the LLM writes a short digest, delivered to Slack and email at 07:30 |

Time saved depends on your volume; I have not measured it on real client data, so no hours-saved figure is claimed here. What I can show is that the logic is correct and failure-tolerant (see tests).

## Screenshots

| Workflow | Canvas | Successful execution |
|---|---|---|
| 1. Lead intake | ![](docs/lead-intake-canvas.png) | ![](docs/lead-intake-execution.png) |
| 2. Invoice inbox | ![](docs/invoice-inbox-canvas.png) | ![](docs/invoice-inbox-execution.png) |
| 3. Daily digest | ![](docs/daily-digest-canvas.png) | ![](docs/daily-digest-execution.png) |
| 0. Shared error handler | ![](docs/error-handler-canvas.png) | |

(The execution list on the left of those screenshots also shows the red runs that the fault-injection tests cause on purpose.)

## Design notes

* **Lead intake** (`workflows/01-lead-intake-ai-qualification.json`): Webhook `POST /webhook/lead-intake` -> Validate (email syntax, disposable domains, spam words, link count, honeypot field, minimum message length) -> look the email up in the leads sheet (dedupe) -> LLM returns JSON `{score, tier, summary, intent, budget_signal, next_step, reply_draft}` -> **schema check; on bad JSON, wrong schema or API outage a rule-based fallback score is used and the row is flagged `llm_status = fallback_*`** -> hot leads post to Slack -> row appended -> reply draft created. The LLM HTTP call is retried 3 times.
* **Invoice inbox** (`02-invoice-inbox-to-sheet.json`): Webhook `POST /webhook/invoice-inbox` (multipart, PDF in field `file`; stands in for the mailbox) -> Extract From File (PDF) -> fingerprint of the text (idempotency key, looked up in both result sheets so a re-sent PDF is a no-op) -> LLM extraction -> validation rules (required fields; subtotal + tax = total within 0.02; tax rate 0-30%; date valid, not in the future, not older than 730 days; known currency) -> `invoices` sheet or `needs_review` sheet + Slack ping.
* **Daily digest** (`03-daily-ai-digest.json`): Schedule 07:30 (or `POST /webhook/digest-run`) -> RSS Read per feed (a dead feed does not stop the run) -> de-duplicate inside the run -> compare with the `seen_articles` sheet -> LLM digest (plain-list fallback) -> Slack -> email -> **only then** mark articles as seen, so a failed delivery is retried on the next run instead of silently dropping stories.
* **Error handling** (`00-error-handler.json`): every workflow has this set as its Error Workflow. It posts a Slack alert and appends a row to the `errors` sheet. HTTP nodes that write data retry 3 times (1 s apart).
* **Config node**: each workflow starts with a `Config` node holding URLs, model name, prompts and thresholds. (n8n 2.x blocks `$env` in expressions by default, so config lives in a node instead of environment variables.)

## Run it locally

Requirements: Node 24+ (tested on 26.14), ~2 GB disk, a browser for the n8n UI. Windows or Linux; all launchers are Node scripts.

```bash
npm run setup        # creates .env (generated owner password), installs n8n into ./runtime, imports + publishes the 4 workflows
npm run mock         # terminal 1: mock LLM / sheets / Slack / Gmail on 127.0.0.1:4010
npm run n8n          # terminal 2: n8n on 127.0.0.1:5678 (state in ./.n8n)
npm run bootstrap    # once: creates the local owner account using credentials from .env
npm test             # fires all fixtures through the live workflows, writes results/
npm run shots        # regenerates docs/*.png (headless Edge/Chrome via playwright-core)
```

Set `BROWSER_PATH` if Edge/Chrome is not in a standard location. Sheet-like output is mirrored to `mock/out/*.csv` while the mock runs (leads.csv, invoices.csv, needs_review.csv, seen_articles.csv, errors.csv).

**Windows-only items I used:** the portable Node zip at `C:\pf\tools\node` and the Edge path in `scripts/screenshots.js`. On Ubuntu 24.04 use `nvm install 24` (or any Node >= 24) and `BROWSER_PATH=/usr/bin/chromium` (or Edge from Microsoft's apt repo); nothing else changes.

## Import into your own n8n (cloud or self-hosted)

1. Import in this order via *Workflows -> Import from file*: `00-error-handler.json`, then 01, 02, 03.
2. In each of 01-03, open *Settings -> Error workflow* and pick "00 Error Handler (shared)" (the JSON carries my local workflow ID, which cloud may rewrite).
3. **n8n Cloud cannot reach `127.0.0.1`.** Before activating there, point the `Config` node URLs at real services (next section); the mock only works for a self-hosted n8n on the same machine.
4. Self-hosted CLI alternative: `n8n import:workflow --input=workflows/01-....json` then `n8n publish:workflow --id=<id>` (this is what `npm run setup` does).
5. Activate the workflows. Webhook URLs are `<your-n8n>/webhook/lead-intake`, `/invoice-inbox`, `/digest-run`.

## Swapping the mocks for real services

All workflows talk to the outside world only through HTTP Request nodes whose URLs are set in `Config`. Each swap is local to one node.

| Mock | Real service | How |
|---|---|---|
| `POST /v1/messages` (Anthropic-shaped) | **Claude** | `Config.llm_url = https://api.anthropic.com/v1/messages`, `llm_model` = a current model id. In the "LLM" HTTP node replace the placeholder `x-api-key` header with an n8n **Header Auth credential** holding your key (keep `anthropic-version: 2023-06-01`). The "Parse" Code nodes already read `content[0].text`. |
| same | **OpenAI** | `llm_url = https://api.openai.com/v1/chat/completions`, use a Bearer credential, and change the body to `{model, messages:[{role:'system',content:prompt},{role:'user',content:...}]}`. The Parse nodes also accept `choices[0].message.content`. Alternatively delete the HTTP node and use the built-in OpenAI/Anthropic node, then connect it to the same Parse node. |
| `GET/POST /sheets/<tab>/rows` | **Google Sheets** | Create one spreadsheet with tabs `leads`, `invoices`, `needs_review`, `seen_articles`, `errors` (headers = the keys in the "Parse" node row objects). Replace each *Append* HTTP node with *Google Sheets -> Append row* (Google OAuth2 credential). Replace each *Lookup / Already processed? / Load seen articles* node with *Get row(s)* (filter on `email` or `doc_hash`; "Always output data" on). Because Sheets returns items rather than `{count}`, change the following IF to test that the first item has a value, e.g. `{{ !!$json.email }}`; in the digest, build the seen-id set from all returned items instead of `$json.rows`. |
| `POST /slack/webhook` | **Slack** | Set `Config.slack_url` to a Slack incoming-webhook URL. The body `{text: ...}` is already valid, no node change. Or swap in the Slack node. |
| `POST /email/drafts` | **Gmail** | Replace *Create reply draft* with *Gmail -> Draft -> Create* (to, subject, message from the same expressions); replace *Email: send digest* with *Gmail -> Message -> Send*. |
| Webhook "inbox" in workflow 2 | **A real mailbox** | Replace the webhook with *Email Trigger (IMAP)* or *Gmail Trigger* with "Download attachments". The Extract node already reads whichever binary property arrives first. |
| `Config.feeds` fixtures | **Real RSS feeds** | One URL per line. |

I did not run any of the real-service variants (no credentials were used in this project), so treat the table above as documented wiring that is untested against the live APIs.

## Test results

Command: `npm test` (runs `tests/gen-fixtures.js`, then `tests/run-tests.js`). Raw output: `results/results.json`, table: `results/results.md`. n8n 2.50.8 on Node 26.14, Windows 11, mock LLM delay 250 ms.

| Suite | Fixtures sent | Checks passed | Runs timed | p50 ms | p95 ms | max ms |
|---|---|---|---|---|---|---|
| Lead intake | 20 leads (12 valid, 5 junk, 3 duplicates) | 29/29 | 20 | 328 | 624 | 1611 |
| Invoice inbox | 10 PDFs (7 correct, 3 wrong totals) + duplicate re-send + 2 extras | 17/17 | 13 | 339 | 1038 | 1038 |
| Daily digest | 2 RSS fixtures (8 items, 1 shared story) | 7/7 | 3 | 369 | 427 | 427 |
| **Total** | | **53/53** | | | | |

Latency is the client-side round trip of the webhook call (includes the mock's 250 ms simulated LLM delay and n8n's own execution; it says nothing about real LLM latency). The 1611 ms max is the lead with an injected 503 that succeeds on retry after the 1 s retry wait; the 1038 ms invoice max is the slowest single invoice run (I did not investigate the cause).

What the checks cover:

* **Leads:** 12 rows in the sheet and 12 reply drafts; the 5 junk leads rejected with the right reason (invalid email, disposable domain, spam, too short, honeypot); the 3 duplicates (including different case / padding) ignored; 7 Slack alerts equal to the 7 hot rows; LLM returning prose instead of JSON and JSON with the wrong schema both fall back and are flagged; JSON wrapped in a code fence still parses; LLM outage (3 failed calls) still stores the lead; a 503 is retried; a sheet write that fails 3 times returns HTTP 500 and the Error Handler workflow posts a Slack alert and logs to `errors`.
* **Invoices:** the 7 correct PDFs land in `invoices` with extracted totals equal to the PDFs; the 3 wrong-total PDFs go to `needs_review` with `totals_mismatch` and a Slack ping; re-sending a PDF adds nothing; a future-dated invoice and a corrupt file go to review.
* **Digest:** 7 unique stories from 8 feed items, one Slack post + one email capped at 6 bullets; second run sends nothing; LLM down gives a plain-list digest; Slack down fails the run and marks nothing as seen; the next run re-delivers all 7.

## What didn't work / limitations

* **The "LLM" is a rule-based stub.** The mock scores leads with keyword rules and extracts invoice fields with regexes. All tests therefore prove the plumbing, validation, fallbacks and routing, not real model quality. Real Claude/OpenAI output was never run through these workflows.
* **No pdf-parse.** The brief mentioned pdf-parse; I used n8n's built-in *Extract From File* (PDF) node instead, because Code-node npm modules are not available on n8n Cloud. Scanned (image-only) PDFs would need OCR, which is not included; they would land in `needs_review` with `no_text_extracted`.
* **Test invoices are simple, one-page, generated PDFs.** Real vendors' layouts will be harder.
* **`npm install n8n` on Node 26 fails as shipped:** a native optional add-on (`@confluentinc/kafka-javascript`) does not compile. The fix in `scripts/setup.js` is `--ignore-scripts` followed by `npm rebuild sqlite3 isolated-vm`; n8n 2.50.8 then starts and runs fine on Node 26 (its `engines` field is `>=24`). My first install took about 25 minutes because the machine's CPU and disk were heavily loaded by other jobs.
* **Headless screenshots initially failed** (`Page.captureScreenshot` protocol error); adding `--disable-gpu` fixed it. `networkidle` never settles on the n8n UI, so the script waits for the canvas instead.
* **Idempotency relies on the sheet lookup** (not on n8n static data), so two truly simultaneous identical submissions could both pass the lookup. Fine for form volumes; for high concurrency add a unique-key store.
* **Error-handler workflow ID is fixed** (`WfErrHandler0001`) so the other three can reference it after import; on n8n Cloud you may need to re-select it (import step 2).
* Only n8n 2.50.8 was tested. Node `typeVersion`s may differ on much older versions.

## Layout

```
workflows/   importable JSON (no credentials inside)   build/gen-workflows.js  generator for them
mock/        local mock server + RSS fixtures          tests/   fixtures generator + end-to-end runner
scripts/     setup, start, bootstrap, screenshots      results/ test output      docs/  screenshots
runtime/     gitignored local n8n install              .n8n/    gitignored n8n database
```
