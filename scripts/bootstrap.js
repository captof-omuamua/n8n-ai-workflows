#!/usr/bin/env node
// Creates the local n8n owner account (idempotent) once n8n is running on localhost.
const { ensureEnv } = require('./lib');
const env = ensureEnv();
const base = `http://127.0.0.1:${env.N8N_PORT || 5678}`;
(async () => {
  for (let i = 0; i < 60; i++) { try { const r = await fetch(base + '/healthz'); if (r.ok) break; } catch {} await new Promise((r) => setTimeout(r, 1000)); }
  const r = await fetch(base + '/rest/owner/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: env.N8N_OWNER_EMAIL, firstName: 'Local', lastName: 'Owner', password: env.N8N_OWNER_PASSWORD }),
  });
  const t = await r.text();
  if (r.ok) console.log('owner account created:', env.N8N_OWNER_EMAIL);
  else console.log('owner setup skipped (probably already done):', r.status, t.slice(0, 160));
  console.log('Open ' + base + ' and sign in with the credentials from .env');
})();
