#!/usr/bin/env node
/*
 * End-to-end tests: fires fixtures through the RUNNING n8n workflows (production webhooks) and checks
 * the resulting state in the mock services. No dependencies, Node >= 18.
 *
 *   node tests/run-tests.js            (n8n on :5678 and mock on :4010 must be running, workflows active)
 *
 * Env: N8N_URL (default http://127.0.0.1:5678), MOCK_URL (default http://127.0.0.1:4010)
 */
const fs = require('fs');
const path = require('path');

const N8N = process.env.N8N_URL || 'http://127.0.0.1:5678';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:4010';
const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');

const results = { started_at: new Date().toISOString(), node: process.version, suites: {}, checks: [], runs: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]); };

async function mock(method, p, body) {
  const r = await fetch(MOCK + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const state = () => mock('GET', '/admin/state');

async function timed(suite, label, fn) {
  const t0 = performance.now();
  let res, err;
  try { res = await fn(); } catch (e) { err = e; }
  const ms = Math.round(performance.now() - t0);
  const rec = { suite, label, ms, http: res && res.status, body: res && res.body, error: err ? String(err) : undefined };
  results.runs.push(rec);
  return rec;
}
const postJson = async (p, body) => {
  const r = await fetch(N8N + '/webhook/' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text(); let b; try { b = JSON.parse(text); } catch { b = { raw: text }; }
  return { status: r.status, body: b };
};
const postPdf = async (file, extra = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(path.join(FIX, 'invoices', file))], { type: 'application/pdf' }), file);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const r = await fetch(N8N + '/webhook/invoice-inbox', { method: 'POST', body: fd });
  const text = await r.text(); let b; try { b = JSON.parse(text); } catch { b = { raw: text }; }
  return { status: r.status, body: b };
};

function check(suite, name, ok, detail) {
  results.checks.push({ suite, name, ok: !!ok, detail: detail === undefined ? undefined : detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${suite}] ${name}${ok || detail === undefined ? '' : '  -> ' + JSON.stringify(detail)}`);
}
async function waitFor(fn, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }

// ------------------------------------------------------------------------------------------ leads
async function leads() {
  const S = 'leads';
  await mock('POST', '/admin/reset');
  const leads = JSON.parse(fs.readFileSync(path.join(FIX, 'leads.json'), 'utf8'));
  const sendLead = (l) => { const { id, expect, ...body } = l; return postJson('lead-intake', body); };
  for (const l of leads) {
    const rec = await timed(S, `lead ${l.id}`, () => sendLead(l));
    const b = rec.body || {}; const e = l.expect;
    let ok = rec.http === (e.status === 'rejected' ? 422 : 200) && b.status === e.status;
    if (e.tier) ok = ok && b.tier === e.tier;
    if (e.llm_status) ok = ok && b.llm_status === e.llm_status;
    if (e.reason) ok = ok && (b.reasons || []).includes(e.reason);
    check(S, `lead ${l.id} -> ${e.status}${e.tier ? '/' + e.tier : ''}${e.llm_status ? '/' + e.llm_status : ''}${e.reason ? '/' + e.reason : ''}`, ok, ok ? undefined : { http: rec.http, body: b });
  }
  const st = await state();
  const expProcessed = leads.filter((l) => l.expect.status === 'processed').length;
  const expHot = leads.filter((l) => l.expect.tier === 'hot').length;
  const rows = st.sheets.leads || [];
  check(S, `sheet has exactly ${expProcessed} rows (no junk, no dupes)`, rows.length === expProcessed, rows.length);
  check(S, `unique emails in sheet`, new Set(rows.map((r) => r.email)).size === rows.length);
  check(S, `${expProcessed} reply drafts created`, st.drafts.length === expProcessed, st.drafts.length);
  const hotRows = rows.filter((r) => r.tier === 'hot').length;
  check(S, `Slack hot alerts == hot rows in sheet (${hotRows}) and >= ${expHot}`, st.slack.length === hotRows && hotRows >= expHot, { slack: st.slack.length, hotRows });
  check(S, 'fallback rows flagged in sheet (2)', rows.filter((r) => String(r.llm_status).startsWith('fallback')).length === 2);

  // LLM fully down -> every call fails -> fallback, lead still stored
  await mock('POST', '/admin/fault', { target: 'llm', count: 3 });
  const down = await timed(S, 'llm down', () => postJson('lead-intake', { name: 'Llm Down Case', email: 'down@resilient.example', company: 'Resilient', message: 'We want to automate our order workflow, budget $5,000, quote please.' }));
  check(S, 'LLM outage (3 failures) -> fallback_llm_error, lead still processed', down.http === 200 && down.body.llm_status === 'fallback_llm_error', down.body);
  await mock('POST', '/admin/fault', { target: 'llm', count: 0 });

  // Retry: sheet write fails twice then succeeds -> workflow succeeds (3 tries)
  await mock('POST', '/admin/fault', { target: 'crm', count: 2 });
  const retry = await timed(S, 'retry crm', () => postJson('lead-intake', { name: 'Retry Case', email: 'retry@resilient.example', company: 'Resilient', message: 'Looking for help with a workflow for weekly reporting please.' }));
  const st2 = await state();
  check(S, 'sheet write failing twice -> retried, lead stored once', retry.http === 200 && retry.body.status === 'processed' && (st2.sheets.leads || []).filter((r) => r.email === 'retry@resilient.example').length === 1, { http: retry.http, body: retry.body });
  await mock('POST', '/admin/fault', { target: 'crm', count: 0 });

  // Error workflow: sheet write fails on all 3 tries -> execution errors -> Error Handler alerts Slack + logs row
  const slackBefore = (await state()).slack.length;
  await mock('POST', '/admin/fault', { target: 'crm', count: 3 });
  const fail = await timed(S, 'hard failure', () => postJson('lead-intake', { name: 'Hard Fail', email: 'fail@resilient.example', company: 'Resilient', message: 'Looking for help with a workflow for weekly reporting please.' }));
  check(S, 'sheet write failing 3x -> webhook returns 500', fail.http === 500, fail.http);
  const alerted = await waitFor(async () => { const s = await state(); return (s.sheets.errors || []).length >= 1 && s.slack.length > slackBefore ? s : null; });
  check(S, 'Error Handler workflow posted Slack alert + logged to errors sheet', !!alerted, alerted ? alerted.sheets.errors[0] : 'no alert within 15 s');
  await mock('POST', '/admin/fault', { target: 'crm', count: 0 });
}

// ------------------------------------------------------------------------------------------ invoices
async function invoices() {
  const S = 'invoices';
  await mock('POST', '/admin/reset');
  const man = JSON.parse(fs.readFileSync(path.join(FIX, 'invoices', 'manifest.json'), 'utf8'));
  for (const m of man) {
    const rec = await timed(S, m.file, () => postPdf(m.file, { sender: 'billing@' + m.vendor.toLowerCase().replace(/[^a-z]/g, '') + '.example', subject: 'Invoice ' + m.invoice_number }));
    const b = rec.body || {};
    const ok = rec.http === 200 && b.status === m.expect && b.invoice_number === m.invoice_number && Math.abs(Number(b.total) - m.total) < 0.005 && (m.expect === 'ok' || (b.reasons || []).some((r) => r.startsWith(m.reason)));
    check(S, `${m.file} (${m.vendor}) -> ${m.expect}${m.reason ? '/' + m.reason : ''}`, ok, ok ? undefined : { http: rec.http, body: b });
  }
  const okN = man.filter((m) => m.expect === 'ok').length, badN = man.length - okN;
  const st = await state();
  check(S, `invoices sheet has ${okN} rows`, (st.sheets.invoices || []).length === okN, (st.sheets.invoices || []).length);
  check(S, `needs_review queue has ${badN} rows`, (st.sheets.needs_review || []).length === badN, (st.sheets.needs_review || []).length);
  check(S, 'extracted totals match PDFs for every good row', (st.sheets.invoices || []).every((r) => { const m = man.find((x) => x.invoice_number === r.invoice_number); return m && Math.abs(Number(r.total) - m.total) < 0.005; }));
  check(S, `Slack review pings == ${badN}`, st.slack.length === badN, st.slack.length);

  const dup = await timed(S, 're-send invoice-01', () => postPdf('invoice-01.pdf'));
  const st2 = await state();
  check(S, 'idempotency: same PDF re-sent -> duplicate, no new row', dup.body.status === 'duplicate' && (st2.sheets.invoices || []).length === okN, dup.body);

  const fut = await timed(S, 'extra future date', () => postPdf('extra-future-date.pdf'));
  check(S, 'extra: future-dated invoice -> needs_review/date_in_future', fut.body.status === 'needs_review' && (fut.body.reasons || []).includes('date_in_future'), fut.body);
  const bad = await timed(S, 'extra corrupt', () => postPdf('extra-corrupt.pdf'));
  check(S, 'extra: corrupt file -> needs_review (no_text_extracted)', bad.body.status === 'needs_review' && (bad.body.reasons || []).includes('no_text_extracted'), bad.body);
}

// ------------------------------------------------------------------------------------------ digest
async function digest() {
  const S = 'digest';
  await mock('POST', '/admin/reset');
  const r1 = await timed(S, 'run 1', () => postJson('digest-run', {}));
  check(S, 'run 1: 7 unique new items (8 in feeds, 1 shared story deduped), digest sent', r1.http === 200 && r1.body.status === 'sent' && r1.body.new_items === 7 && r1.body.llm_status === 'llm_ok', r1.body);
  const st = await state();
  check(S, 'one Slack post + one email', st.slack.length === 1 && st.drafts.length === 1, { slack: st.slack.length, mail: st.drafts.length });
  check(S, 'digest capped at 6 bullets, all 7 marked seen', r1.body.items_in_digest === 6 && (st.sheets.seen_articles || []).length === 7, { bullets: r1.body.items_in_digest, seen: (st.sheets.seen_articles || []).length });
  const r2 = await timed(S, 'run 2 (same feeds)', () => postJson('digest-run', {}));
  const st2 = await state();
  check(S, 'run 2: nothing new, nothing sent (dedupe vs previous run)', r2.body.status === 'no_new_items' && st2.slack.length === 1 && st2.drafts.length === 1, r2.body);
  await mock('POST', '/admin/reset');
  await mock('POST', '/admin/fault', { target: 'llm', count: 3 });
  const r3 = await timed(S, 'run 3 (LLM down)', () => postJson('digest-run', {}));
  check(S, 'LLM down -> plain-list fallback digest still sent', r3.body.status === 'sent' && r3.body.llm_status === 'fallback_plain_list', r3.body);
  await mock('POST', '/admin/fault', { target: 'llm', count: 0 });
  // delivery failure must not mark items as seen (idempotency)
  await mock('POST', '/admin/reset');
  await mock('POST', '/admin/fault', { target: 'slack', count: 3 });
  const r4 = await timed(S, 'run 4 (Slack down)', () => postJson('digest-run', {}));
  const st4 = await state();
  check(S, 'Slack down 3x -> run fails (500) and NO article is marked seen', r4.http === 500 && (st4.sheets.seen_articles || []).length === 0, { http: r4.http, seen: (st4.sheets.seen_articles || []).length });
  await mock('POST', '/admin/fault', { target: 'slack', count: 0 });
  const r5 = await timed(S, 'run 5 (recovered)', () => postJson('digest-run', {}));
  check(S, 'next run after recovery re-delivers all 7 items', r5.body.status === 'sent' && r5.body.new_items === 7, r5.body);
}

(async () => {
  try { const h = await fetch(MOCK + '/health'); if (!h.ok) throw 0; } catch { console.error('mock server not reachable at ' + MOCK); process.exit(2); }
  const only = process.argv[2];
  for (const [name, fn] of Object.entries({ leads, invoices, digest })) {
    if (only && only !== name) continue;
    console.log(`\n=== ${name} ===`);
    await fn();
  }
  if (!only) { // not counted: leaves one clean, typical execution per workflow as the newest one (used for screenshots)
    await mock('POST', '/admin/reset');
    await postJson('lead-intake', { name: 'Showcase Lead', email: 'showcase@brightpath-logistics.com', company: 'Brightpath Logistics', message: 'We urgently need to automate invoice processing. Budget is $12,000 and we want a quote and a demo this week.' });
    await postPdf('invoice-03.pdf', { sender: 'billing@pixelpine.example', subject: 'Invoice PP-0093' });
    await postJson('digest-run', {});
  }
  // summarise
  for (const s of new Set(results.checks.map((c) => c.suite))) {
    const cs = results.checks.filter((c) => c.suite === s);
    // per-run latency: only the happy-path fixture sends (exclude fault-injection runs that wait on retries)
    const lat = results.runs.filter((r) => r.suite === s && !/llm down|retry crm|hard failure|run 4|run 3/.test(r.label)).map((r) => r.ms);
    const fault = results.runs.filter((r) => r.suite === s && /llm down|retry crm|hard failure|run 4|run 3/.test(r.label)).map((r) => ({ label: r.label, ms: r.ms }));
    results.suites[s] = { checks: cs.length, passed: cs.filter((c) => c.ok).length, runs: lat.length, latency_ms: { min: Math.min(...lat), p50: pct(lat, 50), p95: pct(lat, 95), max: Math.max(...lat), mean: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) }, fault_injection_runs_ms: fault };
  }
  results.total = { checks: results.checks.length, passed: results.checks.filter((c) => c.ok).length };
  fs.mkdirSync(path.join(ROOT, 'results'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'results', 'results.json'), JSON.stringify(results, null, 2));
  const md = ['| Suite | Checks passed | Runs timed | p50 ms | p95 ms | max ms |', '|---|---|---|---|---|---|']
    .concat(Object.entries(results.suites).map(([s, v]) => `| ${s} | ${v.passed}/${v.checks} | ${v.runs} | ${v.latency_ms.p50} | ${v.latency_ms.p95} | ${v.latency_ms.max} |`))
    .concat([`| **total** | **${results.total.passed}/${results.total.checks}** | | | | |`]).join('\n');
  fs.writeFileSync(path.join(ROOT, 'results', 'results.md'), md + '\n');
  console.log('\n' + md + `\n\nresults written to results/results.json`);
  process.exit(results.total.passed === results.total.checks ? 0 : 1);
})();
