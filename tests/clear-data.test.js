const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { buildDemo } = require('../scripts/seed-demo');
const { clearData } = require('../scripts/clear-data');

test('clearing keeps users, saves a backup first, and resets settings and numbering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-view-clear-'));
  const file = path.join(dir, 'demo.db');
  await buildDemo(file);
  const usersBefore = new Database(file, { readonly: true }).prepare('SELECT username, pass_hash FROM users ORDER BY id').all();

  const preview = await clearData({ dbFile: file, backupDir: path.join(dir, 'backups'), erase: false });
  assert.equal(preview.erased, false);
  assert.ok(preview.counts.bills > 20);
  assert.ok(!fs.existsSync(path.join(dir, 'backups')));

  const result = await clearData({ dbFile: file, backupDir: path.join(dir, 'backups'), erase: true });
  assert.equal(result.erased, true);
  const backup = new Database(result.backup, { readonly: true });
  assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM bills').get().n, preview.counts.bills);
  backup.close();

  const db = new Database(file, { readonly: true });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  for (const table of ['bills', 'payments', 'vendor_bills', 'vendor_payments', 'expenses', 'investments', 'enquiries']) assert.equal(count(table), 0, table);
  assert.deepEqual(db.prepare('SELECT username, pass_hash FROM users ORDER BY id').all(), usersBefore);
  assert.equal(count('glass_types'), 1);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'next_bill_number'").get().value, '1');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'gstin'").get().value, '');
  assert.ok(db.prepare("SELECT * FROM activity_log WHERE action = 'Cleared all shop data'").get());
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
