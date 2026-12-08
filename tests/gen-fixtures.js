#!/usr/bin/env node
/* Generates test fixtures: 20 fake leads (JSON) and invoice PDFs (hand-written minimal PDF writer, no deps). */
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, 'fixtures');
fs.mkdirSync(path.join(DIR, 'invoices'), { recursive: true });

// ------------------------------------------------------------------ leads
const hotMsg = (what, usd) => `We urgently need to automate ${what}. Budget is $${usd} and we want a quote and a demo this week to integrate with our CRM workflow.`;
const warmMsg = 'Looking for someone who could help us with a workflow for our weekly reporting, no fixed timeline yet.';
const coldMsg = 'Hi, I was wondering what kind of services you offer in general. Thanks a lot!';
const leads = [
  // --- valid, expected hot
  { id: 1, name: 'Dana Whitfield', email: 'dana@brightpath-logistics.com', company: 'Brightpath Logistics', message: hotMsg('invoice processing', '12,000'), expect: { status: 'processed', tier: 'hot' } },
  { id: 2, name: 'Marcus Lee', email: 'marcus@northgrid.io', company: 'Northgrid', message: hotMsg('lead follow-up', '8,000'), expect: { status: 'processed', tier: 'hot' } },
  { id: 3, name: 'Priya Raman', email: 'priya@cedarhealth.org', company: 'Cedar Health', message: hotMsg('patient intake emails', '25,000'), expect: { status: 'processed', tier: 'hot' } },
  { id: 4, name: 'Tom Becker', email: 'tom@becker-builds.com', company: 'Becker Builds', message: hotMsg('quote requests', '6,500'), expect: { status: 'processed', tier: 'hot' } },
  // --- valid, expected warm
  { id: 5, name: 'Alicia Gomez', email: 'alicia@lumenlabs.co', company: 'Lumen Labs', message: warmMsg, expect: { status: 'processed', tier: 'warm' } },
  { id: 6, name: 'Henrik Olsen', email: 'henrik@olsenandsons.no', company: 'Olsen & Sons', message: warmMsg, expect: { status: 'processed', tier: 'warm' } },
  // --- valid, expected cold
  { id: 7, name: 'Sam Carter', email: 'sam.carter88@gmail.com', company: '', message: coldMsg, expect: { status: 'processed', tier: 'cold' } },
  { id: 8, name: 'Jo Nguyen', email: 'jo.nguyen@yahoo.com', company: '', message: coldMsg, expect: { status: 'processed', tier: 'cold' } },
  // --- valid, LLM misbehaves (markers are understood only by the mock LLM)
  { id: 9, name: 'Bad Json Case', email: 'badjson@acme-parts.com', company: 'Acme Parts', message: 'We need to automate order intake, budget $4,000, please send a proposal. [[bad-json]]', expect: { status: 'processed', llm_status: 'fallback_bad_json' } },
  { id: 10, name: 'Bad Schema Case', email: 'badschema@zenith-print.com', company: 'Zenith Print', message: 'Interested in a workflow integration for our print shop CRM, budget $2,000. [[bad-schema]]', expect: { status: 'processed', llm_status: 'fallback_bad_schema' } },
  { id: 11, name: 'Flaky Api Case', email: 'flaky@orchardfoods.com', company: 'Orchard Foods', message: 'Please quote us on automating supplier emails, budget $9,000, urgent. [[flaky]]', expect: { status: 'processed', llm_status: 'llm_ok' } },
  { id: 12, name: 'Fenced Json Case', email: 'fence@kitebay.com', company: 'Kite Bay', message: 'We want a demo of CRM automation for our agency, budget $3,000. [[fence]]', expect: { status: 'processed', llm_status: 'llm_ok' } },
  // --- junk, expected rejected
  { id: 13, name: 'No Email', email: 'not-an-email', company: '', message: 'Please contact me about your automation services thanks.', expect: { status: 'rejected', reason: 'invalid_email' } },
  { id: 14, name: 'Temp Mail', email: 'x1y2@mailinator.com', company: '', message: 'Please contact me about your automation services thanks.', expect: { status: 'rejected', reason: 'disposable_email' } },
  { id: 15, name: 'Seo Guy', email: 'seo@rankfast.biz', company: '', message: 'We offer SEO services and cheap backlinks for your site, click here now.', expect: { status: 'rejected', reason: 'spam_content' } },
  { id: 16, name: 'Short', email: 'short@example.com', company: '', message: 'hi', expect: { status: 'rejected', reason: 'message_too_short' } },
  { id: 17, name: 'Botty', email: 'bot@example.org', company: '', website: 'http://spam.example', message: 'Hello I would like to hear about your services for sure.', expect: { status: 'rejected', reason: 'honeypot_filled' } },
  // --- duplicates of earlier leads (case / whitespace variants)
  { id: 18, name: 'Dana Whitfield', email: 'dana@brightpath-logistics.com', company: 'Brightpath Logistics', message: hotMsg('invoice processing', '12,000'), expect: { status: 'duplicate' } },
  { id: 19, name: 'Marcus Lee', email: '  Marcus@Northgrid.IO ', company: 'Northgrid', message: hotMsg('lead follow-up', '8,000'), expect: { status: 'duplicate' } },
  { id: 20, name: 'Sam Carter', email: 'SAM.CARTER88@gmail.com', company: '', message: coldMsg, expect: { status: 'duplicate' } },
];
fs.writeFileSync(path.join(DIR, 'leads.json'), JSON.stringify(leads, null, 2));

// ------------------------------------------------------------------ minimal PDF writer
function pdf(lines) {
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  let stream = 'BT\n/F1 12 Tf\n50 780 Td\n18 TL\n' + lines.map((l) => `(${esc(l)}) Tj T*`).join('\n') + '\nET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const money = (n) => n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// shift date back by n days from a fixed "today" so fixtures stay in range whenever the test is run
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const invs = [
  ['Northwind Supplies Ltd', 'NW-2026-0412', 12, [['Widgets x 10', 400], ['Gaskets x 40', 800]], 0.08, 0],
  ['Blue Harbor Consulting', 'BHC-1187', 25, [['Consulting - 10 hours', 1500]], 0.0, 0],
  ['Pixel & Pine Design', 'PP-0093', 40, [['Logo package', 950], ['Brand guide', 600]], 0.10, 0],
  ['Greenleaf Office Co', 'GL-77310', 8, [['Paper A4 x 20', 140], ['Toner x 2', 210], ['Pens x 100', 35]], 0.07, 0],
  ['Atlas Freight Services', 'AFS-20261104', 5, [['Pallet shipping', 2250]], 0.05, 0],
  ['Sunrise Catering', 'SC-5521', 60, [['Team lunch x 25', 625]], 0.12, 0],
  ['Orbit Cloud Hosting', 'OCH-88231', 3, [['Hosting - Nov', 320], ['Backups', 40]], 0.20, 0],
  // wrong totals: total != subtotal + tax
  ['Redwood Legal LLP', 'RW-3340', 15, [['Contract review', 1800]], 0.08, 75.5],
  ['Kestrel Electronics', 'KE-90021', 30, [['Sensors x 50', 1250], ['Cables x 50', 150]], 0.09, -120],
  ['Maple Print House', 'MPH-4410', 20, [['Flyers x 1000', 380]], 0.06, 500],
];
const manifest = [];
invs.forEach(([vendor, no, age, items, rate, skew], i) => {
  const sub = items.reduce((a, b) => a + b[1], 0);
  const tax = Math.round(sub * rate * 100) / 100;
  const total = Math.round((sub + tax + skew) * 100) / 100;
  const lines = ['INVOICE', `Vendor: ${vendor}`, `Invoice #: ${no}`, `Date: ${daysAgo(age)}`, 'Currency: USD', '', ...items.map(([d, a]) => `${d}   ${money(a)}`), '',
    `Subtotal: ${money(sub)}`, `Tax (${Math.round(rate * 100)}%): ${money(tax)}`, `Total: ${money(total)}`, '', 'Payment terms: net 30'];
  const file = `invoice-${String(i + 1).padStart(2, '0')}.pdf`;
  fs.writeFileSync(path.join(DIR, 'invoices', file), pdf(lines));
  manifest.push({ file, vendor, invoice_number: no, total, expect: skew === 0 ? 'ok' : 'needs_review', reason: skew === 0 ? '' : 'totals_mismatch' });
});
// extras (not part of the 10): future-dated invoice, and a corrupt "pdf"
{
  const lines = ['INVOICE', 'Vendor: Time Travel Ltd', 'Invoice #: TT-0001', `Date: ${new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10)}`, 'Currency: USD', 'Subtotal: 100.00', 'Tax (10%): 10.00', 'Total: 110.00'];
  fs.writeFileSync(path.join(DIR, 'invoices', 'extra-future-date.pdf'), pdf(lines));
  fs.writeFileSync(path.join(DIR, 'invoices', 'extra-corrupt.pdf'), Buffer.from('this is not really a pdf file'));
}
fs.writeFileSync(path.join(DIR, 'invoices', 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('fixtures written:', leads.length, 'leads,', invs.length, 'invoices (+2 extras) in', DIR);
