'use strict';
// Minimal .env reader shared by the bridge, bin/scan and the workflow renderer.
// Values in the real environment win over .env, so one-off overrides work.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function readEnvFile(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

function loadEnv(file) {
  const fromFile = readEnvFile(file || path.join(ROOT, '.env'));
  const env = Object.assign({}, fromFile);
  for (const key of Object.keys(process.env)) {
    if (/^(CODEX_|GOOGLE_|EXPENSES_)/.test(key) && process.env[key] !== '') env[key] = process.env[key];
  }
  return env;
}

module.exports = { ROOT, readEnvFile, loadEnv };
