#!/usr/bin/env node
/*
 * Generates the four importable n8n workflow JSON files into ./workflows.
 * Workflows are authored as code so prompts/validation rules stay reviewable; the JSON is what you import.
 * Usage: node build/gen-workflows.js
 */
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'workflows');
fs.mkdirSync(OUT, { recursive: true });

const IDS = {
  lead: 'WfLeadIntake0001',
  invoice: 'WfInvoiceInbox01',
  digest: 'WfDailyDigest001',
  error: 'WfErrHandler0001',
};

// ---------------------------------------------------------------- tiny builder
class WF {
  constructor(id, name, settings = {}) {
    this.id = id; this.name = name; this.nodes = []; this.conn = {}; this.settings = { executionOrder: 'v1', ...settings };
  }
  add(name, type, typeVersion, pos, parameters = {}, extra = {}) {
    this.nodes.push({ parameters, id: `${this.id.toLowerCase()}-${this.nodes.length + 1}`, name, type, typeVersion, position: pos, ...extra });
    return name;
  }
  link(from, to, out = 0) {
    const c = (this.conn[from] ||= { main: [] });
    while (c.main.length <= out) c.main.push([]);
    c.main[out].push({ node: to, type: 'main', index: 0 });
  }
  json() {
    return { name: this.name, nodes: this.nodes, connections: this.conn, active: false, settings: this.settings, id: this.id, pinData: {}, tags: [] };
  }
  save(file) { fs.writeFileSync(path.join(OUT, file), JSON.stringify(this.json(), null, 2) + '\n'); }
}

// ---------------------------------------------------------------- node factories
const sticky = (wf, text, pos, size = [360, 160], color = 4) =>
  wf.add(`Note ${wf.nodes.length}`, 'n8n-nodes-base.stickyNote', 1, pos, { content: text, height: size[1], width: size[0], color });

const setCfg = (wf, name, pos, fields) =>
  wf.add(name, 'n8n-nodes-base.set', 3.4, pos, {
    assignments: { assignments: Object.entries(fields).map(([k, v], i) => ({ id: `cfg-${i}`, name: k, value: v, type: typeof v === 'number' ? 'number' : 'string' })) },
    includeOtherFields: true,
    options: {},
  });

const ifBool = (wf, name, pos, expr) =>
  wf.add(name, 'n8n-nodes-base.if', 2.2, pos, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [{ id: 'c1', leftValue: expr, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
      combinator: 'and',
    },
    options: {},
  });

const code = (wf, name, pos, js, extra = {}) =>
  wf.add(name, 'n8n-nodes-base.code', 2, pos, { jsCode: js }, extra);

const http = (wf, name, pos, method, url, body, extra = {}, headers) => {
  const p = { method, url, options: { timeout: 20000 } };
  if (headers) { p.sendHeaders = true; p.headerParameters = { parameters: Object.entries(headers).map(([n, v]) => ({ name: n, value: v })) }; }
  if (body !== undefined) { p.sendBody = true; p.specifyBody = 'json'; p.jsonBody = body; }
  return wf.add(name, 'n8n-nodes-base.httpRequest', 4.2, pos, p, extra);
};

const respond = (wf, name, pos, bodyExpr, code = 200) =>
  wf.add(name, 'n8n-nodes-base.respondToWebhook', 1.1, pos, { respondWith: 'json', responseBody: bodyExpr, options: { responseCode: code } });

const RETRY = { retryOnFail: true, maxTries: 3, waitBetweenTries: 1000 };
// LLM call: retried, and on final failure we continue so the "Parse" node can use its rule-based fallback.
const LLM_ERR = { ...RETRY, onError: 'continueRegularOutput' };
const LLM_HEADERS = { 'x-api-key': 'mock-key-replace-me', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
const cfg = (n, f) => `$('${n}').first().json.${f}`;

// ================================================================= 4. ERROR HANDLER
{
  const w = new WF(IDS.error, '00 Error Handler (shared)');
  w.add('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, [0, 200]);
  setCfg(w, 'Config', [220, 200], { slack_url: 'http://127.0.0.1:4010/slack/webhook', crm_url: 'http://127.0.0.1:4010' });
  code(w, 'Format error', [440, 200], `
const e = $input.first().json;
const wf = (e.workflow && e.workflow.name) || 'unknown workflow';
const node = (e.execution && e.execution.lastNodeExecuted) || 'unknown node';
const msg = (e.execution && e.execution.error && e.execution.error.message) || 'no message';
const id = e.execution && e.execution.id;
return [{ json: {
  text: ':rotating_light: Workflow failed: ' + wf + ' at node "' + node + '": ' + msg + (id ? ' (execution ' + id + ')' : ''),
  row: { at: new Date().toISOString(), workflow: wf, node, message: msg, execution_id: id || '', retry_of: (e.execution && e.execution.retryOf) || '' },
} }];`.trim());
  http(w, 'Alert Slack', [660, 120], 'POST', `={{ ${cfg('Config', 'slack_url')} }}`, `={{ JSON.stringify({ text: $json.text }) }}`, { retryOnFail: true, maxTries: 2, waitBetweenTries: 500, onError: 'continueRegularOutput' });
  http(w, 'Log to errors sheet', [880, 120], 'POST', `={{ ${cfg('Config', 'crm_url')} + '/sheets/errors/rows' }}`, `={{ JSON.stringify($('Format error').first().json.row) }}`, { onError: 'continueRegularOutput' });
  sticky(w, '## Shared error handler\nSet as "Error Workflow" in the Settings of every other workflow. Posts a Slack alert and logs a row to the `errors` sheet.\n\nSwap the two HTTP nodes for the Slack and Google Sheets nodes in production.', [180, 330], [420, 170]);
  w.link('Error Trigger', 'Config'); w.link('Config', 'Format error'); w.link('Format error', 'Alert Slack'); w.link('Alert Slack', 'Log to errors sheet');
  w.save('00-error-handler.json');
}

// ================================================================= 1. LEAD INTAKE
{
  const w = new WF(IDS.lead, '01 Lead Intake & AI Qualification', { errorWorkflow: IDS.error });
  const W = 'Lead Webhook';
  w.add(W, 'n8n-nodes-base.webhook', 2, [0, 300], { httpMethod: 'POST', path: 'lead-intake', responseMode: 'responseNode', options: {} }, { webhookId: 'a1b2c3d4-0001-4000-8000-000000000001' });
  setCfg(w, 'Config', [220, 300], {
    llm_url: 'http://127.0.0.1:4010/v1/messages',
    llm_model: 'claude-sonnet-4-5',
    crm_url: 'http://127.0.0.1:4010',
    slack_url: 'http://127.0.0.1:4010/slack/webhook',
    email_url: 'http://127.0.0.1:4010/email/drafts',
    lead_system_prompt: 'TASK:lead_qualification\nYou qualify inbound leads for an automation agency. Reply with ONLY a JSON object, no prose: {"score": integer 0-100, "tier": "hot"|"warm"|"cold", "summary": "one sentence", "intent": "short phrase", "budget_signal": "string", "next_step": "string", "reply_draft": "3-4 sentence friendly reply, no placeholders"}. Hot means a real project with budget or urgency.',
  });
  code(w, 'Validate & clean', [440, 300], `
const b = $input.first().json.body || {};
const s = (v) => String(v === undefined || v === null ? '' : v).trim();
const email = s(b.email).toLowerCase();
const lead = { name: s(b.name), email, company: s(b.company), phone: s(b.phone), message: s(b.message), source: s(b.source) || 'web-form' };
const reasons = [];
if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(email)) reasons.push('invalid_email');
if (lead.name.length < 2) reasons.push('missing_name');
if (lead.message.length < 15) reasons.push('message_too_short');
const dom = email.split('@')[1] || '';
if (['mailinator.com', 'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'yopmail.com'].includes(dom)) reasons.push('disposable_email');
if (/(viagra|casino|crypto giveaway|seo (services|packages)|backlinks|bit\\.ly|click here)/i.test(lead.message)) reasons.push('spam_content');
if ((lead.message.match(/https?:\\/\\//g) || []).length > 2) reasons.push('too_many_links');
if (s(b.website)) reasons.push('honeypot_filled');
return [{ json: { valid: reasons.length === 0, reasons, lead } }];`.trim());
  ifBool(w, 'Valid lead?', [660, 300], '={{ $json.valid }}');
  respond(w, 'Respond: rejected', [880, 480], `={{ JSON.stringify({ status: 'rejected', reasons: $('Validate & clean').first().json.reasons }) }}`, 422);
  http(w, 'Lookup duplicate', [880, 220], 'GET', `={{ ${cfg('Config', 'crm_url')} + '/sheets/leads/rows?email=' + encodeURIComponent($('Validate & clean').first().json.lead.email) }}`, undefined, RETRY);
  ifBool(w, 'Already in sheet?', [1100, 220], '={{ $json.count > 0 }}');
  respond(w, 'Respond: duplicate', [1320, 400], `={{ JSON.stringify({ status: 'duplicate', email: $('Validate & clean').first().json.lead.email }) }}`);
  http(w, 'LLM: qualify lead', [1320, 140], 'POST', `={{ ${cfg('Config', 'llm_url')} }}`,
    `={{ JSON.stringify({ model: ${cfg('Config', 'llm_model')}, max_tokens: 700, system: ${cfg('Config', 'lead_system_prompt')}, messages: [{ role: 'user', content: JSON.stringify($('Validate & clean').first().json.lead) }] }) }}`,
    LLM_ERR, LLM_HEADERS);
  code(w, 'Parse LLM result (with fallback)', [1540, 140], `
const lead = $('Validate & clean').first().json.lead;
const r = $input.first().json || {};
let out = null, status = 'llm_ok', err = '';
try {
  if (r.error) throw new Error('llm_call_failed');
  let txt = (r.content && r.content[0] && r.content[0].text) || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
  txt = String(txt).trim().replace(/^\`\`\`(?:json)?\\s*/i, '').replace(/\\s*\`\`\`$/, '');
  const m = txt.match(/\\{[\\s\\S]*\\}/);
  const j = JSON.parse(m ? m[0] : txt);
  const ok = Number.isFinite(j.score) && j.score >= 0 && j.score <= 100 && ['hot', 'warm', 'cold'].includes(j.tier) && typeof j.summary === 'string' && j.summary.length > 0;
  if (!ok) throw new Error('schema_mismatch');
  out = j;
} catch (e) {
  err = String(e.message);
  status = err === 'llm_call_failed' ? 'fallback_llm_error' : err === 'schema_mismatch' ? 'fallback_bad_schema' : 'fallback_bad_json';
}
if (!out) {
  // deterministic rule-based fallback so a lead is never lost or left unscored
  const t = lead.message.toLowerCase();
  let score = 25;
  for (const w of ['urgent', 'asap', 'budget', 'automat', 'integrat', 'quote', 'proposal', 'demo', 'crm', 'workflow']) if (t.includes(w)) score += 8;
  if (/\\$\\s?\\d/.test(t)) score += 15;
  score = Math.min(score, 100);
  const tier = score >= 70 ? 'hot' : score >= 45 ? 'warm' : 'cold';
  out = {
    score, tier, summary: 'LLM output unusable (' + status + '); rule-based score. Message: ' + lead.message.slice(0, 120),
    intent: 'unknown', budget_signal: 'unknown', next_step: 'Human review of this lead',
    reply_draft: 'Hi ' + (lead.name.split(' ')[0] || 'there') + ',\\n\\nThanks for getting in touch. I have received your message and will reply personally shortly.\\n\\nBest regards',
  };
}
const row = {
  received_at: new Date().toISOString(), name: lead.name, email: lead.email, company: lead.company, phone: lead.phone,
  message: lead.message, score: out.score, tier: out.tier, summary: out.summary, intent: out.intent || '', budget_signal: out.budget_signal || '',
  next_step: out.next_step || '', llm_status: status, source: lead.source,
};
return [{ json: { lead, result: out, llm_status: status, hot: out.tier === 'hot', row } }];`.trim());
  ifBool(w, 'Hot lead?', [1760, 140], '={{ $json.hot }}');
  http(w, 'Slack: hot lead alert', [1980, 40], 'POST', `={{ ${cfg('Config', 'slack_url')} }}`,
    `={{ JSON.stringify({ text: ':fire: Hot lead (' + $('Parse LLM result (with fallback)').first().json.result.score + '/100): ' + $('Parse LLM result (with fallback)').first().json.lead.name + ' <' + $('Parse LLM result (with fallback)').first().json.lead.email + '> - ' + $('Parse LLM result (with fallback)').first().json.result.summary + ' Next: ' + $('Parse LLM result (with fallback)').first().json.result.next_step }) }}`, RETRY);
  http(w, 'Append to leads sheet', [2200, 140], 'POST', `={{ ${cfg('Config', 'crm_url')} + '/sheets/leads/rows' }}`, `={{ JSON.stringify($('Parse LLM result (with fallback)').first().json.row) }}`, RETRY);
  http(w, 'Create reply draft', [2420, 140], 'POST', `={{ ${cfg('Config', 'email_url')} }}`,
    `={{ JSON.stringify({ to: $('Parse LLM result (with fallback)').first().json.lead.email, subject: 'Re: your enquiry', body: $('Parse LLM result (with fallback)').first().json.result.reply_draft, tier: $('Parse LLM result (with fallback)').first().json.result.tier, status: 'draft' }) }}`, RETRY);
  respond(w, 'Respond: processed', [2640, 140],
    `={{ JSON.stringify({ status: 'processed', score: $('Parse LLM result (with fallback)').first().json.result.score, tier: $('Parse LLM result (with fallback)').first().json.result.tier, hot: $('Parse LLM result (with fallback)').first().json.hot, llm_status: $('Parse LLM result (with fallback)').first().json.llm_status, draft: true }) }}`);

  sticky(w, '## 1. Intake\nWeb form POSTs JSON here. Junk (bad email, spam, honeypot, disposable domains) is rejected with 422. Duplicates are found by looking the email up in the leads sheet.', [0, 110], [640, 140]);
  sticky(w, '## 2. AI qualification\nLLM returns JSON (score, tier, summary, reply draft). Bad JSON, wrong schema or API failure falls back to a rule-based score so no lead is dropped. 3 retries on the HTTP call.', [1280, -80], [520, 150]);
  sticky(w, '## 3. Route\nHot leads ping Slack. Every lead is appended to the sheet and gets a reply draft in Gmail drafts.', [1960, -120], [520, 130]);
  sticky(w, '**Swap to real services**\nEdit the `Config` node (URLs/model). Replace "LLM: qualify lead" with Anthropic/OpenAI node, the sheet HTTP nodes with Google Sheets, Slack/Gmail nodes likewise. See README.', [0, 520], [420, 150], 6);

  w.link(W, 'Config'); w.link('Config', 'Validate & clean'); w.link('Validate & clean', 'Valid lead?');
  w.link('Valid lead?', 'Lookup duplicate', 0); w.link('Valid lead?', 'Respond: rejected', 1);
  w.link('Lookup duplicate', 'Already in sheet?');
  w.link('Already in sheet?', 'Respond: duplicate', 0); w.link('Already in sheet?', 'LLM: qualify lead', 1);
  w.link('LLM: qualify lead', 'Parse LLM result (with fallback)'); w.link('Parse LLM result (with fallback)', 'Hot lead?');
  w.link('Hot lead?', 'Slack: hot lead alert', 0); w.link('Hot lead?', 'Append to leads sheet', 1);
  w.link('Slack: hot lead alert', 'Append to leads sheet'); w.link('Append to leads sheet', 'Create reply draft'); w.link('Create reply draft', 'Respond: processed');
  w.save('01-lead-intake-ai-qualification.json');
}

// ================================================================= 2. INVOICE INBOX
{
  const w = new WF(IDS.invoice, '02 Invoice Inbox to Spreadsheet', { errorWorkflow: IDS.error });
  const W = 'Invoice Webhook (simulated inbox)';
  w.add(W, 'n8n-nodes-base.webhook', 2, [0, 300], { httpMethod: 'POST', path: 'invoice-inbox', responseMode: 'responseNode', options: {} }, { webhookId: 'a1b2c3d4-0002-4000-8000-000000000002' });
  setCfg(w, 'Config', [220, 300], {
    llm_url: 'http://127.0.0.1:4010/v1/messages',
    llm_model: 'claude-sonnet-4-5',
    crm_url: 'http://127.0.0.1:4010',
    slack_url: 'http://127.0.0.1:4010/slack/webhook',
    tolerance: 0.02,
    max_age_days: 730,
    invoice_system_prompt: 'TASK:invoice_extraction\nExtract invoice fields from the document text. Reply with ONLY a JSON object, no prose: {"vendor": string, "invoice_number": string, "invoice_date": "YYYY-MM-DD", "currency": "ISO code", "subtotal": number, "tax": number, "total": number}. Use null for anything you cannot find. Never guess numbers.',
  });
  w.add('Extract PDF text', 'n8n-nodes-base.extractFromFile', 1, [440, 300], { operation: 'pdf', binaryPropertyName: `={{ Object.keys($binary || {})[0] || 'file' }}`, options: {} }, { onError: 'continueRegularOutput' });
  code(w, 'Prepare & fingerprint', [660, 300], `
const j = $input.first().json || {};
const text = String(j.text || '').replace(/\\r/g, '').trim();
// FNV-1a over normalised text = idempotency key (same PDF re-sent => same key)
const norm = text.replace(/\\s+/g, ' ').toLowerCase();
const fnv = (s, seed) => { let h = seed >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };
const doc_hash = fnv(norm, 2166136261) + fnv(norm, 5381);
const hook = $('${W}').first();
const body = hook.json.body || {};
let filename = '';
try { const b = hook.binary || {}; filename = (b[Object.keys(b)[0]] || {}).fileName || ''; } catch (e) {}
return [{ json: { text, doc_hash, sender: String(body.sender || ''), subject: String(body.subject || ''), filename, extract_error: j.error ? String(j.error.message || j.error) : '' } }];`.trim());
  http(w, 'Already processed?', [880, 300], 'GET', `={{ ${cfg('Config', 'crm_url')} + '/sheets/invoices,needs_review/rows?doc_hash=' + $json.doc_hash }}`, undefined, RETRY);
  ifBool(w, 'Duplicate document?', [1100, 300], '={{ $json.count > 0 }}');
  respond(w, 'Respond: duplicate', [1320, 480], `={{ JSON.stringify({ status: 'duplicate', doc_hash: $('Prepare & fingerprint').first().json.doc_hash }) }}`);
  http(w, 'LLM: extract invoice fields', [1320, 220], 'POST', `={{ ${cfg('Config', 'llm_url')} }}`,
    `={{ JSON.stringify({ model: ${cfg('Config', 'llm_model')}, max_tokens: 500, system: ${cfg('Config', 'invoice_system_prompt')}, messages: [{ role: 'user', content: JSON.stringify({ text: $('Prepare & fingerprint').first().json.text.slice(0, 8000) }) }] }) }}`,
    LLM_ERR, LLM_HEADERS);
  code(w, 'Parse & validate', [1540, 220], `
const doc = $('Prepare & fingerprint').first().json;
const c = $('Config').first().json;
const r = $input.first().json || {};
const reasons = [];
let x = {};
try {
  if (r.error) throw new Error('llm_call_failed');
  let txt = (r.content && r.content[0] && r.content[0].text) || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
  txt = String(txt).trim().replace(/^\`\`\`(?:json)?\\s*/i, '').replace(/\\s*\`\`\`$/, '');
  const m = txt.match(/\\{[\\s\\S]*\\}/);
  x = JSON.parse(m ? m[0] : txt);
  if (typeof x !== 'object' || x === null) throw new Error('not_object');
} catch (e) { reasons.push('llm_output_unusable'); x = {}; }
if (doc.text.length < 20) reasons.push('no_text_extracted');
const num = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const f = { vendor: x.vendor ? String(x.vendor).trim() : '', invoice_number: x.invoice_number ? String(x.invoice_number).trim() : '', invoice_date: x.invoice_date ? String(x.invoice_date).trim() : '',
  currency: x.currency ? String(x.currency).trim().toUpperCase() : '', subtotal: num(x.subtotal), tax: num(x.tax), total: num(x.total) };
if (!f.vendor) reasons.push('missing_vendor');
if (!f.invoice_number) reasons.push('missing_invoice_number');
if (f.total === null || f.total <= 0) reasons.push('missing_or_nonpositive_total');
// date sanity
const d = /^\\d{4}-\\d{2}-\\d{2}$/.test(f.invoice_date) ? new Date(f.invoice_date + 'T00:00:00Z') : null;
if (!d || isNaN(d)) reasons.push('invalid_date');
else {
  const days = (Date.now() - d.getTime()) / 86400000;
  if (days < -1) reasons.push('date_in_future');
  if (days > Number(c.max_age_days)) reasons.push('date_too_old');
}
if (f.currency && !['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'INR'].includes(f.currency)) reasons.push('unknown_currency');
// arithmetic
if (f.total !== null && f.subtotal !== null && f.tax !== null) {
  if (Math.abs(f.subtotal + f.tax - f.total) > Number(c.tolerance)) reasons.push('totals_mismatch (subtotal ' + f.subtotal + ' + tax ' + f.tax + ' != total ' + f.total + ')');
  if (f.subtotal > 0 && (f.tax / f.subtotal < 0 || f.tax / f.subtotal > 0.3)) reasons.push('tax_rate_out_of_range');
} else if (f.total !== null) reasons.push('cannot_verify_totals');
const status = reasons.length ? 'needs_review' : 'ok';
const row = { processed_at: new Date().toISOString(), doc_hash: doc.doc_hash, filename: doc.filename, sender: doc.sender, subject: doc.subject, ...f, status, review_reasons: reasons.join('; ') };
return [{ json: { status, reasons, row } }];`.trim());
  ifBool(w, 'Passed validation?', [1760, 220], `={{ $json.status === 'ok' }}`);
  http(w, 'Append to invoices sheet', [1980, 120], 'POST', `={{ ${cfg('Config', 'crm_url')} + '/sheets/invoices/rows' }}`, `={{ JSON.stringify($('Parse & validate').first().json.row) }}`, RETRY);
  http(w, 'Append to needs_review queue', [1980, 340], 'POST', `={{ ${cfg('Config', 'crm_url')} + '/sheets/needs_review/rows' }}`, `={{ JSON.stringify($('Parse & validate').first().json.row) }}`, RETRY);
  http(w, 'Slack: review needed', [2200, 340], 'POST', `={{ ${cfg('Config', 'slack_url')} }}`,
    `={{ JSON.stringify({ text: ':warning: Invoice needs review: ' + ($('Parse & validate').first().json.row.vendor || 'unknown vendor') + ' #' + $('Parse & validate').first().json.row.invoice_number + ' - ' + $('Parse & validate').first().json.reasons.join(', ') }) }}`, { retryOnFail: true, maxTries: 2, waitBetweenTries: 500 });
  respond(w, 'Respond: result', [2420, 220],
    `={{ JSON.stringify({ status: $('Parse & validate').first().json.status, reasons: $('Parse & validate').first().json.reasons, vendor: $('Parse & validate').first().json.row.vendor, invoice_number: $('Parse & validate').first().json.row.invoice_number, total: $('Parse & validate').first().json.row.total }) }}`);

  sticky(w, '## Inbox (simulated)\nThis webhook stands in for the mailbox: multipart POST with a PDF in field `file`. In production replace with the **Email Trigger (IMAP)** or **Gmail Trigger** node (download attachments) - everything after it is unchanged.', [0, 60], [640, 150]);
  sticky(w, '## Idempotency\nA fingerprint of the extracted text is looked up in both result sheets. Re-sending the same PDF does nothing.', [860, 100], [420, 110]);
  sticky(w, '## Validation rules\nsubtotal + tax = total (tolerance), tax rate 0-30%, date real / not future / not older than max_age_days, required fields present, known currency. Any failure goes to the needs_review queue + Slack ping instead of the books.', [1500, 0], [600, 150]);
  w.link(W, 'Config'); w.link('Config', 'Extract PDF text'); w.link('Extract PDF text', 'Prepare & fingerprint'); w.link('Prepare & fingerprint', 'Already processed?');
  w.link('Already processed?', 'Duplicate document?');
  w.link('Duplicate document?', 'Respond: duplicate', 0); w.link('Duplicate document?', 'LLM: extract invoice fields', 1);
  w.link('LLM: extract invoice fields', 'Parse & validate'); w.link('Parse & validate', 'Passed validation?');
  w.link('Passed validation?', 'Append to invoices sheet', 0); w.link('Passed validation?', 'Append to needs_review queue', 1);
  w.link('Append to invoices sheet', 'Respond: result'); w.link('Append to needs_review queue', 'Slack: review needed'); w.link('Slack: review needed', 'Respond: result');
  w.save('02-invoice-inbox-to-sheet.json');
}

// ================================================================= 3. DAILY DIGEST
{
  const w = new WF(IDS.digest, '03 Daily AI Digest', { errorWorkflow: IDS.error });
  w.add('Schedule: every day 07:30', 'n8n-nodes-base.scheduleTrigger', 1.2, [0, 200], { rule: { interval: [{ field: 'days', triggerAtHour: 7, triggerAtMinute: 30 }] } });
  w.add('Webhook: run now', 'n8n-nodes-base.webhook', 2, [0, 400], { httpMethod: 'POST', path: 'digest-run', responseMode: 'lastNode', options: { responseData: 'firstEntryJson' } }, { webhookId: 'a1b2c3d4-0003-4000-8000-000000000003' });
  setCfg(w, 'Config', [220, 300], {
    llm_url: 'http://127.0.0.1:4010/v1/messages',
    llm_model: 'claude-sonnet-4-5',
    crm_url: 'http://127.0.0.1:4010',
    slack_url: 'http://127.0.0.1:4010/slack/webhook',
    email_url: 'http://127.0.0.1:4010/email/drafts',
    digest_to: 'team@example.com',
    max_items: 6,
    feeds: 'http://127.0.0.1:4010/rss/feed-a.xml\nhttp://127.0.0.1:4010/rss/feed-b.xml',
    digest_system_prompt: 'TASK:daily_digest\nYou write a short daily digest for busy readers. Input is JSON {items:[{title,link,source,snippet}]}. Reply with ONLY a JSON object: {"headline": string, "overview": "2 sentences", "bullets": [{"title": string, "summary": "max 25 words", "link": string, "source": string}]}. Do not invent facts that are not in the snippets.',
  });
  code(w, 'Feed list', [440, 300], `
return $input.first().json.feeds.split(/\\s+/).filter(Boolean).map((url) => ({ json: { url } }));`.trim());
  w.add('Read RSS', 'n8n-nodes-base.rssFeedRead', 1.2, [660, 300], { url: '={{ $json.url }}', options: {} }, { retryOnFail: true, maxTries: 2, waitBetweenTries: 1500, onError: 'continueRegularOutput', alwaysOutputData: true });
  code(w, 'Collect & dedupe within run', [880, 300], `
const seen = new Set(), articles = [], feed_errors = [];
for (const it of $input.all()) {
  const j = it.json;
  if (j.error) { feed_errors.push(String(j.error.message || j.error)); continue; }
  const link = j.link || '';
  const id = String(j.guid || link || j.title || '');
  if (!id || seen.has(id)) continue;
  seen.add(id);
  let source = ''; try { source = new URL(link).hostname; } catch (e) {}
  articles.push({ id, title: String(j.title || '').trim(), link, source, snippet: String(j.contentSnippet || j.content || '').replace(/<[^>]+>/g, '').trim().slice(0, 400), published: j.isoDate || j.pubDate || '' });
}
return [{ json: { articles, feed_errors } }];`.trim());
  http(w, 'Load seen articles', [1100, 300], 'GET', `={{ ${cfg('Config', 'crm_url')} + '/sheets/seen_articles/rows' }}`, undefined, RETRY);
  code(w, 'Keep only new', [1320, 300], `
const prev = new Set(($input.first().json.rows || []).map((r) => String(r.id)));
const col = $('Collect & dedupe within run').first().json;
const fresh = col.articles.filter((a) => !prev.has(a.id)).sort((a, b) => String(b.published).localeCompare(String(a.published)));
return [{ json: { new_articles: fresh, count: fresh.length, fetched: col.articles.length, feed_errors: col.feed_errors } }];`.trim());
  ifBool(w, 'Anything new?', [1540, 300], '={{ $json.count > 0 }}');
  w.add('Result: nothing new', 'n8n-nodes-base.set', 3.4, [1760, 500], {
    assignments: { assignments: [
      { id: 'r1', name: 'status', value: 'no_new_items', type: 'string' },
      { id: 'r2', name: 'fetched', value: `={{ $('Keep only new').first().json.fetched }}`, type: 'number' },
      { id: 'r3', name: 'new_items', value: 0, type: 'number' }] }, options: {},
  });
  http(w, 'LLM: write digest', [1760, 200], 'POST', `={{ ${cfg('Config', 'llm_url')} }}`,
    `={{ JSON.stringify({ model: ${cfg('Config', 'llm_model')}, max_tokens: 900, system: ${cfg('Config', 'digest_system_prompt')}, messages: [{ role: 'user', content: JSON.stringify({ items: $('Keep only new').first().json.new_articles.slice(0, Number(${cfg('Config', 'max_items')})).map((a) => ({ title: a.title, link: a.link, source: a.source, snippet: a.snippet })) }) }] }) }}`,
    LLM_ERR, LLM_HEADERS);
  code(w, 'Parse digest (with fallback)', [1980, 200], `
const c = $('Config').first().json;
const fresh = $('Keep only new').first().json.new_articles;
const r = $input.first().json || {};
let d = null, status = 'llm_ok';
try {
  if (r.error) throw new Error('llm_call_failed');
  let txt = (r.content && r.content[0] && r.content[0].text) || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
  txt = String(txt).trim().replace(/^\`\`\`(?:json)?\\s*/i, '').replace(/\\s*\`\`\`$/, '');
  const m = txt.match(/\\{[\\s\\S]*\\}/);
  d = JSON.parse(m ? m[0] : txt);
  if (!d.headline || !Array.isArray(d.bullets) || !d.bullets.length) throw new Error('schema');
} catch (e) { status = 'fallback_plain_list'; d = null; }
if (!d) d = { headline: fresh.length + ' new items', overview: 'Automatic summary unavailable; plain list below.', bullets: fresh.slice(0, Number(c.max_items)).map((a) => ({ title: a.title, summary: a.snippet.slice(0, 120), link: a.link, source: a.source })) };
const day = new Date().toISOString().slice(0, 10);
const lines = d.bullets.map((b) => '- ' + b.title + ': ' + b.summary + ' (' + b.link + ')');
const text = d.headline + '\\n' + (d.overview || '') + '\\n\\n' + lines.join('\\n');
return [{ json: { subject: 'Daily AI digest ' + day, text, slack_text: '*' + d.headline + '*\\n' + lines.join('\\n'), llm_status: status, items_in_digest: d.bullets.length } }];`.trim());
  http(w, 'Slack: post digest', [2200, 200], 'POST', `={{ ${cfg('Config', 'slack_url')} }}`, `={{ JSON.stringify({ text: $('Parse digest (with fallback)').first().json.slack_text }) }}`, RETRY);
  http(w, 'Email: send digest', [2420, 200], 'POST', `={{ ${cfg('Config', 'email_url')} }}`,
    `={{ JSON.stringify({ to: ${cfg('Config', 'digest_to')}, subject: $('Parse digest (with fallback)').first().json.subject, body: $('Parse digest (with fallback)').first().json.text, status: 'digest' }) }}`, RETRY);
  http(w, 'Mark articles as seen', [2640, 200], 'POST', `={{ ${cfg('Config', 'crm_url')} + '/sheets/seen_articles/rows' }}`,
    `={{ JSON.stringify($('Keep only new').first().json.new_articles.map((a) => ({ id: a.id, title: a.title, link: a.link, seen_at: new Date().toISOString() }))) }}`, RETRY);
  w.add('Result: digest sent', 'n8n-nodes-base.set', 3.4, [2860, 200], {
    assignments: { assignments: [
      { id: 'r1', name: 'status', value: 'sent', type: 'string' },
      { id: 'r2', name: 'new_items', value: `={{ $('Keep only new').first().json.count }}`, type: 'number' },
      { id: 'r3', name: 'items_in_digest', value: `={{ $('Parse digest (with fallback)').first().json.items_in_digest }}`, type: 'number' },
      { id: 'r4', name: 'llm_status', value: `={{ $('Parse digest (with fallback)').first().json.llm_status }}`, type: 'string' }] }, options: {},
  });
  sticky(w, '## Idempotent by design\n"Mark articles as seen" runs only AFTER Slack and email succeed. If delivery fails, nothing is marked and tomorrow\'s run re-includes the items. A dead feed does not stop the run (continue on error).', [1100, 80], [620, 130]);
  sticky(w, '**Swap to real services**\nEdit feed URLs / recipients in `Config`. LLM, Slack, email and sheet HTTP nodes map 1:1 to Anthropic/OpenAI, Slack, Gmail, Google Sheets nodes. See README.', [200, 90], [380, 150], 6);
  w.link('Schedule: every day 07:30', 'Config'); w.link('Webhook: run now', 'Config'); w.link('Config', 'Feed list'); w.link('Feed list', 'Read RSS');
  w.link('Read RSS', 'Collect & dedupe within run'); w.link('Collect & dedupe within run', 'Load seen articles'); w.link('Load seen articles', 'Keep only new');
  w.link('Keep only new', 'Anything new?'); w.link('Anything new?', 'LLM: write digest', 0); w.link('Anything new?', 'Result: nothing new', 1);
  w.link('LLM: write digest', 'Parse digest (with fallback)'); w.link('Parse digest (with fallback)', 'Slack: post digest'); w.link('Slack: post digest', 'Email: send digest');
  w.link('Email: send digest', 'Mark articles as seen'); w.link('Mark articles as seen', 'Result: digest sent');
  w.save('03-daily-ai-digest.json');
}
console.log('workflows written to', OUT);
