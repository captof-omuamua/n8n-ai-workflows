#!/usr/bin/env node
/*
 * Local mock of every external service the workflows talk to.
 *   POST /v1/messages            Anthropic Messages API shaped LLM stub (deterministic, rule based)
 *   GET|POST /sheets/:name/rows  Google-Sheets-like table store (also mirrored to out/<name>.csv)
 *   POST /slack/webhook          Slack incoming-webhook stub
 *   POST /email/drafts           Gmail draft stub
 *   GET  /rss/:file              RSS fixtures from ./rss
 *   /admin/*                     state, reset, fault injection (test only)
 * No dependencies, Node >= 18.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.MOCK_PORT || 4010);
const HOST = process.env.MOCK_HOST || '127.0.0.1';
const LLM_DELAY_MS = Number(process.env.MOCK_LLM_DELAY_MS ?? 250);
const OUT_DIR = path.join(__dirname, 'out');
const RSS_DIR = path.join(__dirname, 'rss');
fs.mkdirSync(OUT_DIR, { recursive: true });

const state = { sheets: {}, slack: [], drafts: [], llmCalls: 0, flakySeen: {}, faults: {} };
const reset = () => {
  state.sheets = {}; state.slack = []; state.drafts = []; state.llmCalls = 0; state.flakySeen = {}; state.faults = {};
  for (const f of fs.readdirSync(OUT_DIR)) if (f.endsWith('.csv')) fs.unlinkSync(path.join(OUT_DIR, f));
};
reset();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({ __raw: d }); } });
});

// fault injection: {target:'crm'|'llm'|'slack'|'email', count:n} -> next n calls to that target return 500
const consumeFault = (target) => {
  if ((state.faults[target] || 0) > 0) { state.faults[target]--; return true; }
  return false;
};

const csvCell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const writeCsv = (name) => {
  const rows = state.sheets[name] || [];
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const lines = [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')));
  fs.writeFileSync(path.join(OUT_DIR, `${name}.csv`), lines.join('\n') + '\n');
};

// ---------------------------------------------------------------- LLM stub
const hotWords = ['urgent', 'asap', 'this week', 'budget', 'automate', 'automation', 'integrat', 'quote', 'proposal', 'demo', 'crm', 'workflow'];
const freeMail = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'proton.me', 'icloud.com'];

function leadAnswer(lead) {
  const text = `${lead.message || ''}`.toLowerCase();
  let score = 20;
  const signals = [];
  const hits = hotWords.filter((w) => text.includes(w));
  score += Math.min(hits.length, 4) * 10;
  if (hits.length) signals.push('keywords: ' + hits.slice(0, 4).join(', '));
  const money = text.match(/\$\s?([\d,]+)(k?)/);
  let budget = 'none stated';
  if (money) {
    let n = Number(money[1].replace(/,/g, '')); if (money[2]) n *= 1000;
    budget = '$' + n.toLocaleString('en-US');
    score += n >= 5000 ? 25 : n >= 1000 ? 15 : 5;
    signals.push('budget ' + budget);
  }
  const domain = String(lead.email || '').split('@')[1] || '';
  if (domain && !freeMail.includes(domain)) { score += 10; signals.push('company email'); }
  if (lead.company) score += 5;
  if (/(student|just curious|homework|free)/.test(text)) score -= 20;
  score = Math.max(0, Math.min(100, score));
  const tier = score >= 70 ? 'hot' : score >= 45 ? 'warm' : 'cold';
  const first = String(lead.name || 'there').split(' ')[0];
  const intent = hits.length ? 'automation / integration project' : 'general enquiry';
  return {
    score, tier,
    summary: `${lead.name || 'Unknown'}${lead.company ? ' (' + lead.company + ')' : ''} asks about ${intent}. Signals: ${signals.join('; ') || 'none'}.`,
    intent, budget_signal: budget,
    next_step: tier === 'hot' ? 'Call within 2 hours' : tier === 'warm' ? 'Send case studies, book discovery call' : 'Add to nurture list',
    reply_draft: `Hi ${first},\n\nThanks for reaching out. ${tier === 'hot' ? 'This looks like a great fit and I would like to jump on a short call this week.' : 'I have noted your request and will get back to you with next steps shortly.'}\n\nBest regards`,
  };
}

function invoiceAnswer(text) {
  const g = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  const num = (s) => (s === null ? null : Number(String(s).replace(/[^0-9.\-]/g, '')));
  return {
    vendor: g(/(?:Vendor|From)\s*:\s*(.+?)(?=\s+Invoice\s*#|\s{2,}|\n|$)/i) || g(/^\s*(.+?)\s*\n/),
    invoice_number: g(/Invoice\s*(?:#|No\.?|Number)\s*:?\s*([A-Z0-9\-\/]+)/i),
    invoice_date: g(/Date\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i),
    currency: g(/Currency\s*:\s*([A-Z]{3})/i) || 'USD',
    subtotal: num(g(/Subtotal\s*:\s*\$?\s*([\d,\.]+)/i)),
    tax: num(g(/Tax[^:\n]*:\s*\$?\s*([\d,\.]+)/i)),
    total: num(g(/(?<![A-Za-z])Total(?:\s+due)?\s*:\s*\$?\s*([\d,\.]+)/i)),
  };
}

function digestAnswer(items) {
  const top = items.slice(0, 6);
  return {
    headline: `${items.length} new item${items.length === 1 ? '' : 's'} across your feeds`,
    overview: top.length ? `Top stories: ${top.slice(0, 3).map((i) => i.title).join(' | ')}` : 'Nothing new.',
    bullets: top.map((i) => ({ title: i.title, summary: String(i.snippet || '').replace(/\s+/g, ' ').slice(0, 140), link: i.link, source: i.source })),
  };
}

async function handleLlm(req, res, body) {
  state.llmCalls++;
  if (consumeFault('llm')) return send(res, 500, { type: 'error', error: { type: 'api_error', message: 'injected fault' } });
  await sleep(LLM_DELAY_MS);
  const system = typeof body.system === 'string' ? body.system : JSON.stringify(body.system || '');
  const user = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  const wrap = (text) => send(res, 200, {
    id: 'msg_mock_' + state.llmCalls, type: 'message', role: 'assistant', model: body.model || 'mock-model',
    content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: user.length >> 2, output_tokens: 80 },
  });
  let payload;
  if (system.includes('TASK:lead_qualification')) {
    let lead; try { lead = JSON.parse(user); } catch { lead = { message: user }; }
    const m = String(lead.message || '');
    if (m.includes('[[flaky]]')) { // first call for this lead fails with 503, retry succeeds
      const k = lead.email || m;
      if (!state.flakySeen[k]) { state.flakySeen[k] = 1; return send(res, 503, { error: { message: 'overloaded (injected)' } }); }
    }
    if (m.includes('[[bad-json]]')) return wrap('Sure! This lead looks promising, I would rate it around 80 out of 100. Let me know if you need more.');
    if (m.includes('[[bad-schema]]')) return wrap(JSON.stringify({ score: 'very high', tier: 'amazing', summary: 42 }));
    payload = leadAnswer(lead);
    if (m.includes('[[fence]]')) return wrap('```json\n' + JSON.stringify(payload, null, 2) + '\n```');
    return wrap(JSON.stringify(payload));
  }
  if (system.includes('TASK:invoice_extraction')) {
    let doc; try { doc = JSON.parse(user); } catch { doc = { text: user }; }
    if (String(doc.text || '').includes('[[bad-json]]')) return wrap('I could not find structured data in this document.');
    return wrap(JSON.stringify(invoiceAnswer(String(doc.text || ''))));
  }
  if (system.includes('TASK:daily_digest')) {
    let d; try { d = JSON.parse(user); } catch { d = { items: [] }; }
    return wrap(JSON.stringify(digestAnswer(d.items || [])));
  }
  return wrap('{}');
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/health') return send(res, 200, { ok: true });

    if (req.method === 'POST' && p === '/v1/messages') return await handleLlm(req, res, await readBody(req));

    let m;
    if ((m = p.match(/^\/sheets\/([\w,\-]+)\/rows$/))) {
      const names = m[1].split(',');
      if (req.method === 'GET') {
        const filters = [...url.searchParams.entries()];
        let rows = names.flatMap((n) => state.sheets[n] || []);
        for (const [k, v] of filters) rows = rows.filter((r) => String(r[k] ?? '').toLowerCase() === v.toLowerCase());
        return send(res, 200, { count: rows.length, rows });
      }
      if (req.method === 'POST') {
        if (consumeFault('crm')) return send(res, 500, { error: 'injected fault' });
        const body = await readBody(req);
        const arr = Array.isArray(body) ? body : Array.isArray(body.rows) ? body.rows : [body];
        const name = names[0];
        state.sheets[name] = (state.sheets[name] || []).concat(arr.map((r) => ({ ...r, _row: undefined })).map((r) => { delete r._row; return r; }));
        writeCsv(name);
        return send(res, 200, { appended: arr.length, sheet: name, total: state.sheets[name].length });
      }
    }

    if (req.method === 'POST' && p === '/slack/webhook') {
      if (consumeFault('slack')) return send(res, 500, { error: 'injected fault' });
      const body = await readBody(req); state.slack.push({ at: new Date().toISOString(), ...body });
      return send(res, 200, 'ok', 'text/plain');
    }
    if (req.method === 'POST' && p === '/email/drafts') {
      if (consumeFault('email')) return send(res, 500, { error: 'injected fault' });
      const body = await readBody(req); const d = { id: 'draft_' + (state.drafts.length + 1), at: new Date().toISOString(), ...body };
      state.drafts.push(d); return send(res, 200, { id: d.id });
    }
    if ((m = p.match(/^\/rss\/([\w\-\.]+\.xml)$/)) && req.method === 'GET') {
      const f = path.join(RSS_DIR, m[1]);
      if (!fs.existsSync(f)) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, fs.readFileSync(f, 'utf8'), 'application/rss+xml');
    }

    if (p === '/admin/state' && req.method === 'GET') return send(res, 200, { sheets: state.sheets, slack: state.slack, drafts: state.drafts, llmCalls: state.llmCalls, faults: state.faults });
    if (p === '/admin/reset' && req.method === 'POST') { reset(); return send(res, 200, { ok: true }); }
    if (p === '/admin/fault' && req.method === 'POST') { const b = await readBody(req); state.faults[b.target] = Number(b.count || 1); return send(res, 200, { faults: state.faults }); }

    send(res, 404, { error: 'not found', path: p });
  } catch (e) {
    send(res, 500, { error: String(e && e.message || e) });
  }
});
server.listen(PORT, HOST, () => console.log(`mock services listening on http://${HOST}:${PORT} (LLM delay ${LLM_DELAY_MS} ms)`));
