#!/usr/bin/env node
// Fills the <PLACEHOLDER> values in workflows/*.json from .env and writes
// import-ready copies to .n8n-import/ (git-ignored). Used by `bin/ez import`.
//
//   node scripts/render-workflows.js
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, readEnvFile } = require('./env.js');

const OUT = path.join(ROOT, '.n8n-import');
const ID_KEYS = [
  'GOOGLE_SHEETS_SPREADSHEET_ID',
  'GOOGLE_DRIVE_RECEIPT_FOLDER_ID',
  'EXPENSES_SHEET_GID',
  'GOOGLE_DRIVE_CREDENTIAL_ID',
  'GOOGLE_SHEETS_CREDENTIAL_ID',
  'CODEX_BRIDGE_CREDENTIAL_ID',
];
const OPTIONAL = ['GOOGLE_DRIVE_TEST_FILE_ID'];

function main() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) throw new Error('.env not found. Copy .env.example to .env and fill it in.');
  const env = readEnvFile(envFile);
  env.CODEX_BRIDGE_CREDENTIAL_ID = env.CODEX_BRIDGE_CREDENTIAL_ID || 'codexBridgeToken';
  env.CODEX_BRIDGE_URL = (env.CODEX_BRIDGE_URL || `http://host.docker.internal:${env.CODEX_BRIDGE_PORT || 48760}`).replace(/\/+$/, '');

  const missing = ID_KEYS.filter((k) => !env[k]);
  if (missing.length) throw new Error(`.env is missing: ${missing.join(', ')}`);
  for (const k of ID_KEYS.concat(OPTIONAL)) {
    if (env[k] && !/^[A-Za-z0-9_-]+$/.test(env[k])) throw new Error(`${k} has unexpected characters`);
  }
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(env.CODEX_BRIDGE_URL)) throw new Error('CODEX_BRIDGE_URL must look like http://host:port');

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'workflows'), { recursive: true, mode: 0o700 });

  const keys = ID_KEYS.concat(OPTIONAL, ['CODEX_BRIDGE_URL']);
  const dir = path.join(ROOT, 'workflows');
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    let text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const key of keys) {
      if (env[key]) text = text.split(`<${key}>`).join(env[key]);
    }
    const left = [...new Set(text.match(/<(GOOGLE|EXPENSES|CODEX)_[A-Z_]+>/g) || [])];
    const blocking = left.filter((p) => !OPTIONAL.includes(p.slice(1, -1)));
    if (blocking.length) throw new Error(`${name}: unfilled placeholders ${blocking.join(', ')}`);
    JSON.parse(text);
    fs.writeFileSync(path.join(OUT, 'workflows', name), text, { mode: 0o600 });
    console.log(`rendered workflows/${name}`);
  }

  // The bridge token credential: n8n sends it to the bridge as the x-bridge-token header.
  if (env.CODEX_BRIDGE_TOKEN) {
    fs.mkdirSync(path.join(OUT, 'credentials'), { mode: 0o700 });
    const cred = [
      {
        id: env.CODEX_BRIDGE_CREDENTIAL_ID,
        name: 'Codex bridge token',
        type: 'httpHeaderAuth',
        data: { name: 'x-bridge-token', value: env.CODEX_BRIDGE_TOKEN },
      },
    ];
    fs.writeFileSync(path.join(OUT, 'credentials', 'codex-bridge.json'), JSON.stringify(cred), { mode: 0o600 });
    console.log('rendered the Codex bridge token credential');
  } else {
    console.log('note: CODEX_BRIDGE_TOKEN is not set; run `bin/ez bridge start` once to create it, then import again.');
  }
}

try {
  main();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
