const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DEFAULT_SETTINGS = {
  business_name: 'Safe View Glass Solutions',
  tagline: 'Clear Vision. Stronger Spaces.',
  address: '',
  gstin: '',
  phone: '',
  whatsapp: '',
  email: '',
  opening_hours: '',
  bank_name: '',
  bank_account: '',
  bank_ifsc: '',
  bank_branch: '',
  jurisdiction: '',
  default_allowance_mm: '50',
  default_gst_percent: '18',
  next_bill_number: '1',
  terms: [
    'Validity of PI: 10 Days',
    'Unloading by: Buyer',
    'Packing Type: Will Be Extra If Applicable',
    'Delivery Period: 4-5 Days for single glass, 6-7 days for DGU & Security Glass',
    'Freight: Above Price is Ex-Factory & Freight will be Extra',
    'Please check PI & Annexure I and provide your approval. After approval, order will be processed & then no dispute will be entertained.',
    'Payment 100% Advance',
  ].join('\n'),
};

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function checkPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.pass_hash, 'hex'));
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'partner')),
      pass_hash TEXT NOT NULL,
      salt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS glass_types (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      hsn TEXT NOT NULL DEFAULT '',
      thickness_mm REAL NOT NULL,
      rate REAL NOT NULL,
      gst_percent REAL NOT NULL DEFAULT 18,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS bills (
      id INTEGER PRIMARY KEY,
      number TEXT UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('draft', 'pending', 'approved')),
      customer_name TEXT NOT NULL,
      customer_address TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      customer_gstin TEXT NOT NULL DEFAULT '',
      customer_state_code TEXT NOT NULL DEFAULT '',
      project_remark TEXT NOT NULL DEFAULT '',
      allowance_mm REAL NOT NULL,
      gst_percent REAL NOT NULL,
      lines_json TEXT NOT NULL,
      extras_json TEXT NOT NULL DEFAULT '[]',
      totals_json TEXT NOT NULL,
      business_json TEXT,
      return_note TEXT NOT NULL DEFAULT '',
      prepared_by INTEGER NOT NULL REFERENCES users(id),
      checked_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      approved_at TEXT
    );
    CREATE TABLE IF NOT EXISTS enquiries (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      service TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'closed')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY,
      bill_id INTEGER NOT NULL REFERENCES bills(id),
      date TEXT NOT NULL,
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      method TEXT NOT NULL CHECK (method IN ('cash', 'online')),
      reference TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vendor_payments (
      id INTEGER PRIMARY KEY,
      bill_id INTEGER NOT NULL REFERENCES bills(id),
      date TEXT NOT NULL,
      vendor TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      method TEXT NOT NULL CHECK (method IN ('cash', 'online')),
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vendor_bills (
      id INTEGER PRIMARY KEY,
      bill_id INTEGER NOT NULL REFERENCES bills(id),
      date TEXT NOT NULL,
      vendor TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      method TEXT NOT NULL CHECK (method IN ('cash', 'online')),
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS investments (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      person TEXT NOT NULL,
      paid_for TEXT NOT NULL,
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      method TEXT NOT NULL CHECK (method IN ('cash', 'online')),
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    -- Bills that come every month, such as rent. Each month's bill is added to shop_dues when its month starts.
    CREATE TABLE IF NOT EXISTS shop_due_repeats (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      day INTEGER NOT NULL,
      next_month TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    -- Shop bills not paid yet, such as rent. Paying one turns it into a shop expense.
    CREATE TABLE IF NOT EXISTS shop_dues (
      id INTEGER PRIMARY KEY,
      due_on TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL,
      note TEXT NOT NULL DEFAULT '',
      expense_id INTEGER REFERENCES expenses(id),
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
    -- How the partners split the profit, as agreed between them. Each row is one person's percent.
    CREATE TABLE IF NOT EXISTS profit_shares (
      person TEXT PRIMARY KEY,
      percent REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY,
      who TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payments_bill ON payments(bill_id);
    CREATE INDEX IF NOT EXISTS vendor_payments_bill ON vendor_payments(bill_id);
  `);

  // Databases made before these columns existed get them here, keeping all their data.
  const hasColumn = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === name);
  if (!hasColumn('glass_types', 'gst_percent')) db.exec('ALTER TABLE glass_types ADD COLUMN gst_percent REAL NOT NULL DEFAULT 18');
  for (const [name, type] of [
    ['revises_id', 'INTEGER'], ['superseded_by', 'INTEGER'],
    ['invoice_number', 'TEXT'], ['invoice_date', 'TEXT'], ['invoice_state_code', 'TEXT'],
    ['invoice_fy', 'TEXT'], ['invoice_seq', 'INTEGER'], ['invoice_business_json', 'TEXT'],
  ]) {
    if (!hasColumn('bills', name)) db.exec(`ALTER TABLE bills ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS bills_invoice_number ON bills(invoice_number) WHERE invoice_number IS NOT NULL');
  if (!hasColumn('bills', 'project_status')) db.exec("ALTER TABLE bills ADD COLUMN project_status TEXT NOT NULL DEFAULT 'in_progress'");
  if (!hasColumn('bills', 'completed_on')) db.exec('ALTER TABLE bills ADD COLUMN completed_on TEXT');
  if (!hasColumn('vendor_bills', 'category')) db.exec("ALTER TABLE vendor_bills ADD COLUMN category TEXT NOT NULL DEFAULT 'Glass'");
  if (!hasColumn('vendor_payments', 'vendor_bill_id')) {
    db.exec('ALTER TABLE vendor_payments ADD COLUMN vendor_bill_id INTEGER REFERENCES vendor_bills(id)');
    linkVendorPayments(db);
  }
  if (!hasColumn('shop_dues', 'repeat_id')) db.exec('ALTER TABLE shop_dues ADD COLUMN repeat_id INTEGER REFERENCES shop_due_repeats(id)');
  if (!hasColumn('users', 'active')) db.exec('ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
  if (!hasColumn('bills', 'order_accepted_on')) db.exec('ALTER TABLE bills ADD COLUMN order_accepted_on TEXT');
  if (!hasColumn('bills', 'lost_reason')) db.exec("ALTER TABLE bills ADD COLUMN lost_reason TEXT NOT NULL DEFAULT ''");
  if (!hasColumn('bills', 'lost_note')) db.exec("ALTER TABLE bills ADD COLUMN lost_note TEXT NOT NULL DEFAULT ''");
  if (!hasColumn('bills', 'follow_up_on')) db.exec('ALTER TABLE bills ADD COLUMN follow_up_on TEXT');
  if (!hasColumn('bills', 'quote_status')) {
    db.exec(`ALTER TABLE bills ADD COLUMN quote_status TEXT NOT NULL DEFAULT 'waiting'`);
    // Bills made before quotation tracking: any sign of a real order counts as won.
    db.exec(`UPDATE bills SET quote_status = 'won' WHERE status = 'approved' AND (
      order_accepted_on IS NOT NULL
      OR id IN (SELECT bill_id FROM payments)
      OR id IN (SELECT bill_id FROM vendor_payments))`);
  }
  if (!hasColumn('bills', 'extras_json')) db.exec("ALTER TABLE bills ADD COLUMN extras_json TEXT NOT NULL DEFAULT '[]'");
  moneyToPaise(db);
}

// Money used to be stored as decimal rupees (10.1), which a computer cannot hold exactly. It is now
// stored as whole paise (1010). Reading \`amount\` still gives rupees, worked out from the paise, so
// every report and total reads the same as before. Older databases are converted here, once.
const MONEY_TABLES = ['payments', 'vendor_payments', 'vendor_bills', 'expenses', 'investments', 'shop_due_repeats', 'shop_dues'];
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

function moneyToPaise(db) {
  const old = MONEY_TABLES.filter((table) => {
    const columns = columnsOf(db, table);
    return columns.includes('amount') && !columns.includes('amount_paise');
  });
  if (!old.length) return;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const table of old) {
        const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        const created = sql
          .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?["`]?\w+["`]?/i, `CREATE TABLE ${table}_paise`)
          .replace(/\bamount\s+REAL\s+NOT\s+NULL/i, 'amount_paise INTEGER NOT NULL, amount REAL GENERATED ALWAYS AS (amount_paise / 100.0) VIRTUAL');
        db.exec(created);
        const columns = columnsOf(db, table);
        const into = columns.map((name) => (name === 'amount' ? 'amount_paise' : name)).join(', ');
        const from = columns.map((name) => (name === 'amount' ? 'CAST(ROUND(amount * 100) AS INTEGER)' : name)).join(', ');
        db.exec(`INSERT INTO ${table}_paise (${into}) SELECT ${from} FROM ${table}`);
        db.exec(`DROP TABLE ${table}`);
        db.exec(`ALTER TABLE ${table}_paise RENAME TO ${table}`);
      }
      const broken = db.pragma('foreign_key_check');
      if (broken.length) throw new Error(`Money conversion left ${broken.length} broken links, so nothing was changed`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS payments_bill ON payments(bill_id);
    CREATE INDEX IF NOT EXISTS vendor_payments_bill ON vendor_payments(bill_id);
  `);
}

// Every vendor payment now belongs to a project cost. Older payments join a cost from the same
// vendor when it has room; the rest become a cost of their own, so no money is lost or counted twice.
function linkVendorPayments(db) {
  const findCost = db.prepare(`
    SELECT c.id FROM vendor_bills c
    WHERE c.bill_id = @billId AND lower(trim(c.vendor)) = lower(trim(@vendor))
      AND c.amount - COALESCE((SELECT SUM(p.amount) FROM vendor_payments p WHERE p.vendor_bill_id = c.id), 0) >= @amount - 0.001
    ORDER BY c.date, c.id LIMIT 1`);
  const paise = columnsOf(db, 'vendor_bills').includes('amount_paise');
  const addCost = db.prepare(`
    INSERT INTO vendor_bills (bill_id, date, vendor, description, ${paise ? 'amount_paise' : 'amount'}, category, created_by, created_at)
    VALUES (@bill_id, @date, @vendor, @description, ${paise ? 'CAST(ROUND(@amount * 100) AS INTEGER)' : '@amount'}, 'Other', @created_by, @created_at)`);
  const link = db.prepare('UPDATE vendor_payments SET vendor_bill_id = ? WHERE id = ?');
  db.transaction(() => {
    for (const payment of db.prepare('SELECT * FROM vendor_payments WHERE vendor_bill_id IS NULL ORDER BY date, id').all()) {
      const cost = findCost.get({ billId: payment.bill_id, vendor: payment.vendor, amount: payment.amount });
      link.run(cost ? cost.id : addCost.run(payment).lastInsertRowid, payment.id);
    }
  })();
}

function seed(db, firstLoginFile) {
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(key, value);

  if (db.prepare('SELECT COUNT(*) AS n FROM glass_types').get().n === 0) {
    db.prepare('INSERT INTO glass_types (name, hsn, thickness_mm, rate) VALUES (?, ?, ?, ?)')
      .run('5MM CLEAR TOUGHENED GLASS', '70071100', 5, 684.15);
  }

  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return;
  const insertUser = db.prepare('INSERT INTO users (username, name, role, pass_hash, salt) VALUES (?, ?, ?, ?, ?)');
  const logins = [['admin', 'Admin', 'admin'], ['partner2', 'Partner 2', 'partner'], ['partner3', 'Partner 3', 'partner']]
    .map(([username, name, role]) => {
      const password = crypto.randomBytes(9).toString('base64url');
      const { hash, salt } = hashPassword(password);
      insertUser.run(username, name, role, hash, salt);
      return `${username}  ${password}`;
    });
  if (firstLoginFile) {
    fs.writeFileSync(firstLoginFile, `Safe View first logins. Change these after signing in, then delete this file.\n\n${logins.join('\n')}\n`, { mode: 0o600 });
  }
}

function openDatabase(file, firstLoginFile) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  createSchema(db);
  seed(db, firstLoginFile);
  return db;
}

module.exports = { openDatabase, hashPassword, checkPassword, linkVendorPayments };
