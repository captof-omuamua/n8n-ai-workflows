#!/usr/bin/env node
/*
 * One-time setup (idempotent):
 *   1. creates .env (generated owner password)
 *   2. installs n8n into ./runtime (gitignored)            -> skip with SKIP_INSTALL=1
 *   3. generates + imports the workflows and marks them active (published)
 * Run it while n8n is NOT running (the CLI writes to the same SQLite file).
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ROOT, ensureEnv, n8nEnv, n8nBin } = require('./lib');

const env = ensureEnv();
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: n8nEnv(env), shell: false, ...opts });
  if (r.status !== 0) { console.error(`failed: ${cmd} ${args.join(' ')}`); process.exit(r.status || 1); }
};

if (!fs.existsSync(n8nBin) && !process.env.SKIP_INSTALL) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // --ignore-scripts: optional native add-ons (kafka etc.) fail to compile on very new Node versions and are not needed here;
  // sqlite3 and isolated-vm are rebuilt explicitly below.
  run(npm, ['install', 'n8n', 'playwright-core', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: path.join(ROOT, 'runtime'), shell: process.platform === 'win32' });
  run(npm, ['rebuild', 'sqlite3', 'isolated-vm'], { cwd: path.join(ROOT, 'runtime'), shell: process.platform === 'win32' });
}
run(process.execPath, [path.join(ROOT, 'build', 'gen-workflows.js')]);
const files = fs.readdirSync(path.join(ROOT, 'workflows')).filter((f) => f.endsWith('.json'));
for (const f of files) run(process.execPath, [n8nBin, 'import:workflow', `--input=${path.join(ROOT, 'workflows', f)}`]);
for (const id of ['WfErrHandler0001', 'WfLeadIntake0001', 'WfInvoiceInbox01', 'WfDailyDigest001']) {
  run(process.execPath, [n8nBin, 'publish:workflow', `--id=${id}`]);
}
console.log('\nsetup complete. Next: npm run mock  |  npm run n8n  |  npm run bootstrap  |  npm test');
