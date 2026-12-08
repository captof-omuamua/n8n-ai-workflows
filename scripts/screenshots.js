#!/usr/bin/env node
/*
 * Takes canvas + successful-execution screenshots of the three workflows with headless Edge/Chromium (playwright-core).
 * Needs n8n running and at least one successful execution per workflow (run `npm test` first).
 * Browser: set BROWSER_PATH or let it look for Edge / Chrome / Chromium in the usual places.
 */
const fs = require('fs');
const path = require('path');
const { ROOT, ensureEnv } = require('./lib');
const { chromium } = require(path.join(ROOT, 'runtime', 'node_modules', 'playwright-core'));

const env = ensureEnv();
const base = `http://127.0.0.1:${env.N8N_PORT || 5678}`;
const candidates = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const exe = candidates.find((p) => fs.existsSync(p));
if (!exe) { console.error('no Edge/Chrome/Chromium found; set BROWSER_PATH'); process.exit(1); }

const WFS = [
  { id: 'WfLeadIntake0001', slug: 'lead-intake' },
  { id: 'WfInvoiceInbox01', slug: 'invoice-inbox' },
  { id: 'WfDailyDigest001', slug: 'daily-digest' },
  { id: 'WfErrHandler0001', slug: 'error-handler' },
];
const only = process.argv[2];

(async () => {
  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 2000, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light' });
  const login = await ctx.request.post(base + '/rest/login', { data: { emailOrLdapLoginId: env.N8N_OWNER_EMAIL, password: env.N8N_OWNER_PASSWORD } });
  if (!login.ok()) { console.error('login failed', login.status(), await login.text()); process.exit(1); }
  const page = await ctx.newPage();
  // force n8n light theme regardless of OS setting
  await page.addInitScript(() => { try { localStorage.setItem('N8N_THEME', 'light'); } catch (e) {} });
  const settle = async () => {
    await page.waitForTimeout(1500);
    for (const sel of ['button:has-text("Got it")', 'button:has-text("Skip")', '[data-test-id="close-button"]']) {
      const el = page.locator(sel).first(); if (await el.count()) { try { await el.click({ timeout: 1000 }); } catch (e) {} }
    }
  };
  for (const w of WFS) {
    if (only && only !== w.slug) continue;
    await page.goto(`${base}/workflow/${w.id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.vue-flow__node', { timeout: 30000 });
    await settle();
    await page.mouse.click(850, 700); // focus canvas
    await page.keyboard.press('1');   // zoom to fit
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(ROOT, 'docs', `${w.slug}-canvas.png`) });
    console.log('saved', `docs/${w.slug}-canvas.png`);
    if (w.slug === 'error-handler') continue;
    // latest successful execution
    const r = await ctx.request.get(`${base}/rest/executions?filter=${encodeURIComponent(JSON.stringify({ workflowId: w.id }))}&limit=100`);
    const j = await r.json();
    const list = ((j.data && j.data.results) || []).filter((x) => x.status === 'success');
    if (!list.length) { console.warn('no successful execution for', w.slug); continue; }
    // pick the first (newest) execution of the 'interesting' kind: prefer the longest run
    const ex = list[0];
    await page.goto(`${base}/workflow/${w.id}/executions/${ex.id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.vue-flow__node', { timeout: 30000 });
    await settle();
    await page.mouse.click(900, 700);
    await page.keyboard.press('1');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(ROOT, 'docs', `${w.slug}-execution.png`) });
    console.log('saved', `docs/${w.slug}-execution.png (execution ${ex.id})`);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
