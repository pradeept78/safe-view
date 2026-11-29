// Clears the shop's records so it can start fresh. Users and their passwords are kept.
// Removes: bills, quotations, projects, payments, project costs, shop expenses, shop bills to pay, investment,
// website enquiries and materials. Settings go back to their starting values.
// The activity log is kept, so there is a record of who cleared the data and when.
//
// A full copy of the database is saved first, in the backups folder, and kept until you delete it.
// On the server:
//   sudo docker compose exec -T app node scripts/clear-data.js --erase
// Without --erase it only shows what would be removed.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openDatabase } = require('../src/db');

// Children first, so no record is left pointing at a removed one.
const TABLES = ['vendor_payments', 'vendor_bills', 'payments', 'bills', 'shop_dues', 'shop_due_repeats', 'expenses', 'investments', 'enquiries', 'glass_types', 'settings'];

async function clearData({ dbFile, backupDir, erase, now = new Date() }) {
  if (!fs.existsSync(dbFile)) throw new Error(`No database at ${dbFile}`);
  const before = new Database(dbFile, { readonly: true, fileMustExist: true });
  const counts = Object.fromEntries(TABLES.map((table) => [table, before.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const users = before.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  before.close();
  if (!erase) return { counts, users, erased: false };

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backup = path.join(backupDir, `safe-view-before-clear-${stamp}.db`);
  const source = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    await source.backup(backup);
  } finally {
    source.close();
  }

  const db = new Database(dbFile, { fileMustExist: true });
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    for (const table of TABLES) db.prepare(`DELETE FROM ${table}`).run();
    // Record numbers start again from 1 on their own once a table is empty, so the first new draft is Draft 1.
    db.prepare('INSERT INTO activity_log (who, action, detail, created_at) VALUES (?, ?, ?, ?)')
      .run('Server', 'Cleared all shop data', `Users kept. Backup: ${path.basename(backup)}`, now.toISOString());
  })();
  db.close();

  // Opening it the normal way puts back the starting settings and the first material.
  openDatabase(dbFile).close();
  return { counts, users, erased: true, backup };
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const erase = process.argv.includes('--erase');
  clearData({
    dbFile: process.env.DB_FILE || path.join(root, 'data', 'safe-view.db'),
    backupDir: process.env.BACKUP_DIR || path.join(root, 'backups'),
    erase,
  }).then(({ counts, users, erased, backup }) => {
    const lines = Object.entries(counts).map(([table, n]) => `  ${table.padEnd(16)} ${n}`).join('\n');
    if (!erased) {
      console.log(`These records would be removed:\n${lines}\nUsers kept: ${users}\n\nNothing was changed. Add --erase to clear them.`);
      return;
    }
    console.log(`Cleared:\n${lines}\nUsers kept: ${users}\nBackup saved: ${backup}`);
  }).catch((error) => {
    console.error(`Clear failed, nothing was changed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { clearData };
