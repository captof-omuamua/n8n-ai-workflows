// shared helpers for the launcher scripts (cross-platform, no dependencies)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');

function loadEnv() {
  const file = path.join(ROOT, '.env');
  const env = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !line.trim().startsWith('#')) env[m[1]] = m[2];
    }
  }
  return { ...env, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k in env)) };
}

function ensureEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) {
    const pw = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, 'x') + 'Aa1';
    const tpl = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').replace('change-me-Aa1', pw);
    fs.writeFileSync(file, tpl);
    console.log('created .env with a generated owner password');
  }
  return loadEnv();
}

// environment for the n8n process: localhost only, no telemetry / external calls, state inside the project
function n8nEnv(env) {
  return {
    ...process.env,
    N8N_USER_FOLDER: env.N8N_USER_FOLDER || ROOT,   // n8n creates <folder>/.n8n
    N8N_PORT: env.N8N_PORT || '5678',
    N8N_LISTEN_ADDRESS: '127.0.0.1',
    N8N_HOST: '127.0.0.1',
    N8N_PROTOCOL: 'http',
    WEBHOOK_URL: `http://127.0.0.1:${env.N8N_PORT || 5678}/`,
    N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_PERSONALIZATION_ENABLED: 'false',
    N8N_TEMPLATES_ENABLED: 'false',
    N8N_HIRING_BANNER_ENABLED: 'false',
    N8N_RUNNERS_ENABLED: 'true',
    N8N_SECURE_COOKIE: 'false',
    N8N_RESTRICT_FILE_ACCESS_TO: ROOT,
    EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all',
    EXECUTIONS_DATA_SAVE_ON_ERROR: 'all',
    GENERIC_TIMEZONE: 'UTC',
    TZ: 'UTC',
  };
}

const n8nBin = path.join(ROOT, 'runtime', 'node_modules', 'n8n', 'bin', 'n8n');

module.exports = { ROOT, loadEnv, ensureEnv, n8nEnv, n8nBin };
