const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openDatabase } = require('../src/db');

test('older money in decimal rupees becomes exact whole paise, once, keeping every link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-view-paise-'));
  const file = path.join(dir, 'old.db');
  openDatabase(file).close();

  // Put two tables back the way they were before paise: amount stored as decimal rupees.
  const old = new Database(file);
  old.exec(`
    DROP TABLE shop_dues;
    DROP TABLE expenses;
    CREATE TABLE expenses (
      id INTEGER PRIMARY KEY, date TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL, method TEXT NOT NULL CHECK (method IN ('cash', 'online')), note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
    );
    CREATE TABLE shop_dues (
      id INTEGER PRIMARY KEY, due_on TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL, note TEXT NOT NULL DEFAULT '', expense_id INTEGER REFERENCES expenses(id),
      created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, repeat_id INTEGER REFERENCES shop_due_repeats(id)
    );
  `);
  // 0.29 × 100 is 28.999999999999996 in a computer, so it must be rounded, not cut, to 29 paise.
  const add = old.prepare("INSERT INTO expenses (date, category, description, amount, method, created_by, created_at) VALUES ('2026-10-01', 'Rent', ?, ?, 'cash', 1, 'now')");
  const tiny = add.run('Tiny', 0.29).lastInsertRowid;
  add.run('Rent', 11000.1);
  old.prepare("INSERT INTO shop_dues (due_on, category, description, amount, expense_id, created_by, created_at) VALUES ('2026-10-01', 'Rent', 'Paid', 0.29, ?, 1, 'now')").run(tiny);
  old.close();

  const db = openDatabase(file);
  const rows = db.prepare('SELECT description, amount_paise, amount FROM expenses ORDER BY id').all();
  assert.deepEqual(rows, [{ description: 'Tiny', amount_paise: 29, amount: 0.29 }, { description: 'Rent', amount_paise: 1100010, amount: 11000.1 }]);
  assert.equal(db.prepare("SELECT typeof(amount_paise) AS kind FROM expenses LIMIT 1").get().kind, 'integer');
  const due = db.prepare('SELECT amount_paise, expense_id FROM shop_dues').get();
  assert.deepEqual(due, { amount_paise: 29, expense_id: tiny });
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  db.close();

  // Opening it again changes nothing.
  const again = openDatabase(file);
  assert.equal(again.prepare('SELECT SUM(amount_paise) AS total FROM expenses').get().total, 1100039);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sums of paise are exact, where sums of decimal rupees are not', () => {
  const db = openDatabase(':memory:');
  const add = db.prepare("INSERT INTO expenses (date, category, amount_paise, method, created_by, created_at) VALUES ('2026-10-01', 'Tea', CAST(ROUND(? * 100) AS INTEGER), 'cash', 1, 'now')");
  for (let i = 0; i < 10; i += 1) add.run(0.1);
  assert.equal(0.1 * 10 === 1 && [...Array(10)].reduce((sum) => sum + 0.1, 0) === 1, false, 'decimal rupees drift');
  assert.equal(db.prepare('SELECT SUM(amount_paise) AS total FROM expenses').get().total, 100);
  db.close();
});
