'use strict';
// Offline tests for workflows/invoice-to-spreadsheet.json: runs its Code nodes
// against fake Drive and Sheets data. No network, no credentials.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const wf = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', 'invoice-to-spreadsheet.json'), 'utf8'));
const scanner = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', 'ai-invoice-scanner.json'), 'utf8'));
const node = (name) => {
  const n = wf.nodes.find((x) => x.name === name);
  assert.ok(n, `node ${name} exists`);
  return n;
};

// Runs a Code node with $items()/$input mocked; returns plain JSON like n8n does.
async function runCode(name, data, input) {
  const $items = (n) => {
    assert.ok(n in data, `test data for ${n}`);
    return data[n].map((json) => ({ json }));
  };
  const sandbox = { $items, $input: { all: () => (input || []).map((json) => ({ json })) } };
  const fn = vm.runInNewContext(`(async function () {\n${node(name).parameters.jsCode}\n})`, sandbox);
  return JSON.parse(JSON.stringify(await fn())).map((i) => i.json);
}

const EXPENSE = (tin, inv, row) => ({ row_number: row, Date: '2026-08-09', 'Tax Identifier Number': tin, 'Invoice Number': inv, Amount: '₱100.00' });
const FILES = [
  { id: 'f-conv', name: 'Example Supplier|12345678900000|080926|000123|177822.pdf', mimeType: 'application/pdf' },
  { id: 'f-scan', name: 'IMG_2041.jpg', mimeType: 'image/jpeg' },
  { id: 'f-heic', name: 'IMG_2042.heic', mimeType: 'image/heic' },
  { id: 'f-svg', name: 'logo.svg', mimeType: 'image/svg+xml' },
  { id: 'f-done', name: 'receipt-old.pdf', mimeType: 'application/pdf' },
  { id: 'f-review', name: 'blurry.pdf', mimeType: 'application/pdf' },
];
const BASE = {
  'List Invoice PDFs': FILES,
  'Read Business Registry': [{ 'Tax Identifier Number': '99988877700000', 'Registered Business Name': 'Fuel Co', Category: 'Fuel' }],
  'Read Existing Expenses': [EXPENSE('11122233300000', '0045', 4), EXPENSE('55566677700000', '7', 5)],
  'Read Automation Audit Log': [
    { 'Source File ID': 'f-done', TIN: '11122233300000', 'Invoice Number': '0045', Status: 'Inserted (AI scan) — readback verified' },
  ],
  'Read Exception Queue': [{ 'Source File ID': 'f-review', Status: 'AI Scan — Needs Review' }],
};

test('workflow structure: connections and node references resolve', () => {
  const names = new Set(wf.nodes.map((n) => n.name));
  for (const [from, conn] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `connection from unknown node ${from}`);
    conn.main.flat().forEach((c) => assert.ok(names.has(c.node), `connection to unknown node ${c.node}`));
  }
  const refs = JSON.stringify(wf.nodes).match(/\$(?:items|\()\(?\\?['"]([^'"\\]+)\\?['"]/g) || [];
  for (const r of refs) {
    const name = /['"]([^'"\\]+)\\?['"]$/.exec(r)[1];
    assert.ok(names.has(name), `reference to unknown node ${name}`);
  }
  assert.equal(node('Scan Invoice with AI').parameters.workflowId.value, scanner.id);
  assert.equal(wf.active, false);
});

test('template holds placeholders, not real IDs', () => {
  const text = JSON.stringify(wf);
  assert.match(text, /<GOOGLE_SHEETS_SPREADSHEET_ID>/);
  assert.match(text, /<GOOGLE_DRIVE_RECEIPT_FOLDER_ID>/);
  for (const n of wf.nodes) {
    for (const cred of Object.values(n.credentials || {})) assert.match(cred.id, /^<[A-Z_]+>$/, `${n.name} credential`);
  }
});

test('parser sends non-convention files to the scanner, and remembers earlier scans', async () => {
  const out = await runCode('Parse Validate Match and Deduplicate', BASE);
  const by = Object.fromEntries(out.map((o) => [o.sourceFileId, o]));
  assert.equal(by['f-conv'].route, 'insert');
  assert.equal(by['f-conv'].description, '');
  assert.equal(by['f-scan'].route, 'scan');
  assert.match(by['f-scan'].filenameReason, /five non-empty fields/);
  assert.equal(by['f-heic'].route, 'scan', 'iPhone HEIC photos are scanned');
  assert.equal(by['f-svg'].route, 'exception');
  assert.match(by['f-svg'].reason, /cannot read this file type/);
  assert.equal(by['f-done'].route, 'duplicate');
  assert.match(by['f-done'].reason, /earlier AI scan/);
  assert.equal(by['f-review'].route, 'exception');
  assert.equal(by['f-review'].status, 'AI Scan — Needs Review');
});

test('scan results become inserts, duplicates or exceptions', async () => {
  const parsed = [
    { sourceFileId: 'f-conv', route: 'insert', tin: '12345678900000', invoiceNumber: '000123' },
    ...['ok', 'dupe', 'inrun', 'review', 'missing'].map((k) => ({
      sourceFileId: `s-${k}`,
      originalFilename: `${k}.pdf`,
      route: 'scan',
      filenameReason: 'Filename must contain exactly five non-empty fields',
    })),
  ];
  const fields = (tin, inv) => ({
    sellerName: 'Fuel Co Inc.', tin, invoiceNumber: inv, invoiceDate: '2026-11-02', amount: 1500.5, amountCents: 150050,
    description: 'Diesel fuel', confidence: 'high',
  });
  const scans = [
    { fileId: 's-ok', status: 'ok', fields: fields('99988877700000', '0101'), suggestedFilename: 'Fuel Co Inc.|99988877700000|110226|0101|150050.pdf' },
    { fileId: 's-dupe', status: 'ok', fields: fields('55566677700000', '7') },
    { fileId: 's-inrun', status: 'ok', fields: fields('12345678900000', '000123') },
    { fileId: 's-review', status: 'needs_review', reason: 'Could not read: TIN.', fields: fields(null, '9'), issues: ['TIN smudged.'] },
  ];
  const out = await runCode('Apply AI Scan Results', { ...BASE, 'Parse Validate Match and Deduplicate': parsed }, scans);
  const by = Object.fromEntries(out.map((o) => [o.sourceFileId, o]));
  assert.equal(out.length, 5);

  assert.equal(by['s-ok'].route, 'insert');
  assert.equal(by['s-ok'].tin, '99988877700000');
  assert.equal(by['s-ok'].amount, 1500.5);
  assert.equal(by['s-ok'].description, 'Diesel fuel');
  assert.equal(by['s-ok'].registeredBusinessName, 'Fuel Co');
  assert.equal(by['s-ok'].aiScanned, true);
  assert.match(by['s-ok'].clientFormula, /VLOOKUP/);

  assert.equal(by['s-dupe'].route, 'duplicate');
  assert.equal(by['s-inrun'].route, 'duplicate');
  assert.match(by['s-inrun'].reason, /Another file in this run/);
  assert.equal(by['s-review'].route, 'exception');
  assert.equal(by['s-review'].status, 'AI Scan — Needs Review');
  assert.match(by['s-review'].reason, /TIN smudged/);
  assert.equal(by['s-missing'].status, 'AI Scan — Failed');
});

test('insert verification covers scanned rows and their description', async () => {
  const items = [
    { route: 'insert', aiScanned: true, tin: '999', invoiceNumber: '0101', invoiceDate: '2026-11-02', amount: 1500.5, description: 'Diesel fuel', registeredBusinessName: 'Fuel Co', category: 'Fuel', reason: 'Suggested filename: x' },
    { route: 'insert', tin: '123', invoiceNumber: '1', invoiceDate: '2026-08-09', amount: 10, description: '', registeredBusinessName: '', category: '' },
    { route: 'duplicate', tin: '555', invoiceNumber: '7' },
  ];
  const rows = [
    { row_number: 9, Date: '2026-11-02', 'Tax Identifier Number': '999', 'Invoice Number': '0101', Client: 'Fuel Co', Description: 'Diesel fuel', Category: 'Fuel', Amount: '₱1,500.50' },
    { row_number: 10, Date: '2026-08-09', 'Tax Identifier Number': '123', 'Invoice Number': '1', Client: '', Description: '', Category: '', Amount: '₱10.00' },
  ];
  const out = await runCode('Verify Insertions', { 'Combine Parsed and Scanned': items }, rows);
  assert.equal(out.length, 2);
  assert.equal(out[0].writeVerified, true);
  assert.equal(out[0].status, 'Inserted (AI scan) — readback verified');
  assert.equal(out[0].expensesRow, 9);
  assert.equal(out[1].writeVerified, true);
  assert.equal(out[1].status, 'Inserted — readback verified');
});

test('removal keeps rows from AI-scanned files that are still in Drive', async () => {
  const data = {
    ...BASE,
    'Read Existing Expenses': [
      EXPENSE('12345678900000', '000123', 4), // conventional file still in Drive
      EXPENSE('11122233300000', '0045', 5), // AI-scanned file f-done, still in Drive
      EXPENSE('44455566600000', '88', 6), // AI-scanned file that was deleted from Drive
      EXPENSE('77788899900000', '3', 7), // conventional file that was deleted
    ],
    'Read Automation Audit Log': [
      { 'Source File ID': 'f-done', TIN: "'11122233300000", 'Invoice Number': '0045', Status: 'Inserted (AI scan) — readback verified' },
      { 'Source File ID': 'f-gone', TIN: '44455566600000', 'Invoice Number': '88', Status: 'Inserted (AI scan) — readback verified' },
    ],
  };
  const out = await runCode('Identify Removed Drive Expenses', data);
  assert.deepEqual(out.map((o) => o.expensesRow), [7, 6]);
});

const lib = require('../scanner/lib');
const VERIFIED = (over) => {
  const fields = {
    sellerName: 'Fuel Co Inc.', tin: '99988877700000', invoiceNumber: '0101', invoiceDate: '2026-11-02', amountCents: 150050,
    ...(over.fields || {}),
  };
  return {
    route: 'insert', aiScanned: true, writeVerified: true, expensesRow: 9,
    sourceFileId: over.sourceFileId, originalFilename: over.originalFilename || 'IMG_2041.jpg',
    tin: fields.tin, invoiceNumber: fields.invoiceNumber, invoiceDate: fields.invoiceDate, amount: fields.amountCents / 100,
    aiSuggestedFilename: lib.buildConventionFilename(fields, '.jpg'),
    ...(over.item || {}),
  };
};

test('verified AI-scanned files are renamed only when the new name reads back the same', async () => {
  const verified = [
    VERIFIED({ sourceFileId: 'r-ok' }),
    VERIFIED({ sourceFileId: 'r-slash', fields: { invoiceNumber: 'INV/2026/7' } }),
    VERIFIED({ sourceFileId: 'r-ext', originalFilename: 'scan.pdf' }),
    VERIFIED({ sourceFileId: 'r-nosugg', item: { aiSuggestedFilename: '' } }),
    VERIFIED({ sourceFileId: 'r-unverified', item: { writeVerified: false } }),
    VERIFIED({ sourceFileId: 'r-filename', item: { aiScanned: undefined } }),
  ];
  const out = await runCode('Plan File Renames', { 'Verify Insertions': verified });
  const by = Object.fromEntries(out.map((o) => [o.sourceFileId, o]));
  assert.deepEqual(Object.keys(by).sort(), ['r-ext', 'r-nosugg', 'r-ok', 'r-slash']);

  assert.equal(by['r-ok'].renameAction, 'rename');
  assert.equal(by['r-ok'].newFilename, 'Fuel Co Inc.|99988877700000|110226|0101|150050.jpg');
  assert.equal(by['r-slash'].renameAction, 'skip');
  assert.match(by['r-slash'].renameReason, /invoice number contains characters/);
  assert.equal(by['r-ext'].renameAction, 'skip');
  assert.match(by['r-ext'].renameReason, /extension/);
  assert.equal(by['r-nosugg'].renameAction, 'skip');
  for (const o of out) if (o.renameAction === 'skip') assert.equal(o.newFilename, '');
});

test('a renamed file is recognised next run: no second insert, no removal', async () => {
  const [planned] = await runCode('Plan File Renames', { 'Verify Insertions': [VERIFIED({ sourceFileId: 'r-ok' })] });
  const expense = { row_number: 9, Date: '2026-11-02', 'Tax Identifier Number': '99988877700000', 'Invoice Number': '0101', Amount: '₱1,500.50' };
  const data = {
    ...BASE,
    'List Invoice PDFs': [...FILES, { id: 'r-ok', name: planned.newFilename, mimeType: 'image/jpeg' }],
    'Read Existing Expenses': [...BASE['Read Existing Expenses'], expense],
  };
  const parsed = (await runCode('Parse Validate Match and Deduplicate', data)).find((o) => o.sourceFileId === 'r-ok');
  assert.equal(parsed.route, 'duplicate');
  assert.equal(parsed.tin, planned.tin);
  assert.equal(parsed.invoiceNumber, planned.invoiceNumber);
  assert.equal(parsed.invoiceDate, planned.invoiceDate);
  assert.equal(parsed.amount, planned.amount);

  // The audit log still links the file, but the filename alone now protects its row.
  const removals = await runCode('Identify Removed Drive Expenses', { ...data, 'Read Automation Audit Log': [] });
  assert.ok(!removals.some((r) => r.expensesRow === 9));
});

test('rename runs after the insert audit, and failures go to the exception queue', () => {
  const next = (from, output = 0) => wf.connections[from].main[output].map((c) => c.node);
  assert.deepEqual(next('Append Processing Audit'), ['Plan File Renames']);
  assert.deepEqual(next('Plan File Renames'), ['Rename Needed?']);
  assert.deepEqual(next('Rename Needed?', 0), ['Rename Drive File']);
  assert.deepEqual(next('Rename Needed?', 1), ['Append Rename Audit']);
  assert.deepEqual(next('Rename Drive File', 0), ['Append Rename Audit']);
  assert.deepEqual(next('Rename Drive File', 1), ['Append Rename Exception']);

  const rename = node('Rename Drive File');
  assert.equal(rename.parameters.operation, 'update');
  assert.equal(rename.parameters.newUpdatedFileName, '={{ $json.newFilename }}');
  assert.equal(rename.parameters.fileId.value, '={{ $json.sourceFileId }}');
  assert.equal(rename.onError, 'continueErrorOutput');
  assert.deepEqual(rename.credentials, node('List Invoice PDFs').credentials);

  // Rename audit rows must never look like inserts: the parser and removal check use "Inserted…".
  const status = node('Append Rename Audit').parameters.columns.value.Status;
  assert.match(status, /'Renamed in Drive'/);
  assert.doesNotMatch(status, /Inserted/);
  assert.equal(node('Append Rename Exception').parameters.columns.value.Status, 'Rename Failed');
});
