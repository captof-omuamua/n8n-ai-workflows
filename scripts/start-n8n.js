#!/usr/bin/env node
// Starts n8n bound to 127.0.0.1 with state in ./.n8n  (run `npm run setup` once first)
const { spawn } = require('child_process');
const { ensureEnv, n8nEnv, n8nBin } = require('./lib');
const env = ensureEnv();
const child = spawn(process.execPath, [n8nBin, 'start'], { env: n8nEnv(env), stdio: 'inherit' });
child.on('exit', (c) => process.exit(c ?? 0));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
