const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase, hashPassword } = require('../src/db');
const { createApp } = require('../src/app');

const PASSWORD = 'test-password-1';
let server;
let base;

test.before(async () => {
  const db = openDatabase(':memory:');
  const { hash, salt } = hashPassword(PASSWORD);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ?').run(hash, salt);
  await new Promise((resolve) => { server = createApp(db, { limits: { login: 1000, enquiry: 1000 } }).listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

async function call(cookie, method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function login(username) {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}

// Charged as exactly 1 sq m at ₹10,000, so ₹10,000 + 18% GST = ₹11,800.
const line = { glassName: 'GLASS', hsn: '7007', thicknessMm: 5, widthMm: 950, heightMm: 950, qty: 1, rate: 10000, gstPercent: 18 };

async function approvedBill(admin, customerName = 'Project Customer') {
  const { body } = await call(admin, 'POST', '/api/bills', { customerName, lines: [line] });
  await call(admin, 'POST', `/api/bills/${body.id}/approve`);
  await call(admin, 'PUT', `/api/quotations/${body.id}/won`, { acceptedOn: '2026-10-01' });
  return body.id;
}

test('part payments build up the received total and the balance', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-01', amount: 5000, method: 'cash' });
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-15', amount: 2000.5, method: 'online', reference: 'UPI123' });
  const { body } = await call(admin, 'GET', `/api/projects/${id}`);
  assert.equal(body.grandTotal, 11800);
  assert.equal(body.received, 7000.5);
  assert.equal(body.cash, 5000);
  assert.equal(body.online, 2000.5);
  assert.equal(body.balance, 4799.5);
  assert.equal(body.payments[1].reference, 'UPI123');
});

test('a payment cannot be more than the balance', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-01', amount: 11000, method: 'cash' });
  const res = await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-02', amount: 801, method: 'cash' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /balance/i);
  assert.equal((await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-02', amount: 800, method: 'cash' })).status, 201);
});

test('profit leaves out GST and takes off vendor payments', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  await call(admin, 'POST', `/api/projects/${id}/vendor-bills`, { date: '2026-10-03', category: 'Glass', vendor: 'Glass Supplier', description: 'Toughened glass', amount: 6000, paidNow: 6000, method: 'online' });
  await call(admin, 'POST', `/api/projects/${id}/vendor-bills`, { date: '2026-10-04', category: 'Glass', vendor: 'Fitter', amount: 1000, paidNow: 1000, method: 'cash' });
  const { body } = await call(admin, 'GET', `/api/projects/${id}`);
  assert.equal(body.orderValue, 10000);
  assert.equal(body.gst, 1800);
  assert.equal(body.vendorPaid, 7000);
  assert.equal(body.profit, 3000);
  assert.equal(body.vendorPayments.length, 2);
});

test('an order accepted date can be changed, and only won quotations are projects', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  assert.equal((await call(admin, 'PUT', `/api/projects/${id}/order`, { acceptedOn: '2026-10-05' })).status, 200);
  const list = await call(admin, 'GET', '/api/projects');
  assert.equal(list.body.find((p) => p.id === id).acceptedOn, '2026-10-05');

  const { body: draft } = await call(admin, 'POST', '/api/bills', { customerName: 'Draft', lines: [line] });
  assert.equal(list.body.some((p) => p.id === draft.id), false);
  assert.equal((await call(admin, 'POST', `/api/projects/${draft.id}/payments`, { date: '2026-10-01', amount: 10, method: 'cash' })).status, 404);
});

test('bad money entries are refused', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  const url = `/api/projects/${id}/payments`;
  assert.equal((await call(admin, 'POST', url, { date: '2026-10-01', amount: 0, method: 'cash' })).status, 400);
  assert.equal((await call(admin, 'POST', url, { date: '2026-10-01', amount: 10, method: 'cheque' })).status, 400);
  assert.equal((await call(admin, 'POST', url, { date: '01/10/2026', amount: 10, method: 'cash' })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/expenses', { date: '2026-10-01', amount: 10, method: 'cash' })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/investments', { date: '2026-10-01', amount: 10, method: 'cash', person: 'Admin' })).status, 400);
});

test('the month shows money in, money out and expenses by category', async () => {
  const admin = await login('admin');
  const id = await approvedBill(admin);
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-08-10', amount: 3000, method: 'cash' });
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-08-11', amount: 2000, method: 'online' });
  await call(admin, 'POST', `/api/projects/${id}/payments`, { date: '2026-09-01', amount: 999, method: 'cash' });
  await call(admin, 'POST', `/api/projects/${id}/vendor-bills`, { date: '2026-08-12', category: 'Glass', vendor: 'V', amount: 1500, paidNow: 1500, method: 'online' });
  await call(admin, 'POST', '/api/expenses', { date: '2026-08-01', category: 'Rent', description: 'Shop rent', amount: 800, method: 'online' });
  await call(admin, 'POST', '/api/expenses', { date: '2026-08-20', category: 'Rent', description: 'Godown', amount: 200, method: 'cash' });
  await call(admin, 'POST', '/api/expenses', { date: '2026-08-21', category: 'Transport', description: 'Van', amount: 100, method: 'cash' });

  const { body } = await call(admin, 'GET', '/api/accounts?month=2026-08');
  assert.equal(body.cashIn, 3000);
  assert.equal(body.onlineIn, 2000);
  assert.equal(body.moneyIn, 5000);
  assert.equal(body.vendorPaid, 1500);
  assert.equal(body.expensesTotal, 1100);
  assert.equal(body.leftOver, 2400);
  assert.deepEqual(body.byCategory, [{ category: 'Rent', amount: 1000 }, { category: 'Transport', amount: 100 }]);
  assert.equal(body.expenses.length, 3);
  assert.equal((await call(admin, 'GET', '/api/accounts?month=August')).status, 400);
});

test('investment shows the total, who paid and what it paid for', async () => {
  const admin = await login('admin');
  await call(admin, 'POST', '/api/investments', { date: '2026-06-01', person: 'Admin', paidFor: 'Cutting machine', amount: 50000, method: 'online' });
  await call(admin, 'POST', '/api/investments', { date: '2026-06-02', person: 'Partner 2', paidFor: 'Shop deposit', amount: 30000, method: 'cash' });
  await call(admin, 'POST', '/api/investments', { date: '2026-06-03', person: 'Admin', paidFor: 'Shop deposit', amount: 5000, method: 'cash' });
  const { body } = await call(admin, 'GET', '/api/investments');
  assert.equal(body.total, 85000);
  assert.deepEqual(body.byPerson, [{ person: 'Admin', amount: 55000 }, { person: 'Partner 2', amount: 30000 }]);
  assert.deepEqual(body.byPurpose, [{ paidFor: 'Cutting machine', amount: 50000 }, { paidFor: 'Shop deposit', amount: 35000 }]);
  assert.ok(body.people.includes('Partner 3'));
  assert.equal(body.spentOnShop, body.total + body.shopExpenses);
  await call(admin, 'POST', '/api/expenses', { date: '2026-06-04', category: 'Materials', description: 'Welding rod', amount: 5000, method: 'cash' });
  const after = (await call(admin, 'GET', '/api/investments')).body;
  assert.equal(after.total, 85000);
  assert.equal(after.shopExpenses, body.shopExpenses + 5000);
  assert.equal(after.spentOnShop, 85000 + after.shopExpenses);
});

test('partners add entries, only the admin deletes, and everything needs a login', async () => {
  const admin = await login('admin');
  const partner = await login('partner2');
  const id = await approvedBill(admin);
  const payment = await call(partner, 'POST', `/api/projects/${id}/payments`, { date: '2026-10-01', amount: 100, method: 'cash' });
  assert.equal(payment.status, 201);
  assert.equal(payment.body.createdBy, 'Partner 2');
  assert.equal((await call(partner, 'DELETE', `/api/payments/${payment.body.id}`)).status, 403);
  assert.equal((await call(admin, 'DELETE', `/api/payments/${payment.body.id}`)).status, 200);
  assert.equal((await call(admin, 'GET', `/api/projects/${id}`)).body.received, 0);

  for (const url of ['/api/projects', `/api/projects/${id}`, '/api/accounts?month=2026-08', '/api/investments']) {
    assert.equal((await call(null, 'GET', url)).status, 401);
  }
  assert.equal((await call(null, 'POST', '/api/expenses', { date: '2026-10-01', category: 'Rent', amount: 1, method: 'cash' })).status, 401);
});

test('many investment entries save together, or not at all', async () => {
  const admin = await login('admin');
  const before = (await call(admin, 'GET', '/api/investments')).body.total;
  const good = [
    { date: '2026-10-30', person: 'Admin', paidFor: 'Lighting board', amount: 12000, method: 'cash' },
    { date: '2026-10-31', person: 'Admin', paidFor: 'Machine', amount: 16500, method: 'online' },
  ];
  const bad = await call(admin, 'POST', '/api/investments/bulk', { entries: [...good, { date: '2026-10-31', person: 'Admin', paidFor: '', amount: 5, method: 'cash' }] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /^Line 3:/);
  assert.equal((await call(admin, 'GET', '/api/investments')).body.total, before);
  const saved = await call(admin, 'POST', '/api/investments/bulk', { entries: good });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.added, 2);
  assert.equal((await call(admin, 'GET', '/api/investments')).body.total, before + 28500);
  assert.equal((await call(admin, 'POST', '/api/investments/bulk', { entries: [] })).status, 400);
  assert.equal((await call(null, 'POST', '/api/investments/bulk', { entries: good })).status, 401);
});

test('a shop bill to pay becomes a shop expense once paid, and comes back if that expense is deleted', async () => {
  const admin = await login('admin');
  const partner = await login('partner2');
  const before = (await call(admin, 'GET', '/api/accounts?month=2026-12')).body.expensesTotal;
  assert.equal((await call(admin, 'POST', '/api/shop-dues', { dueOn: '2026-10-05', category: '', amount: 11000 })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/shop-dues', { dueOn: 'soon', category: 'Rent', amount: 11000 })).status, 400);
  const oct = await call(partner, 'POST', '/api/shop-dues', { dueOn: '2026-10-05', category: 'Rent', description: 'October rent', amount: 11000 });
  assert.equal(oct.status, 201);
  await call(admin, 'POST', '/api/shop-dues', { dueOn: '2026-11-05', category: 'Rent', description: 'November rent', amount: 11000 });
  let dues = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.equal(dues.total, 22000);
  assert.deepEqual(dues.open.map((due) => due.description), ['October rent', 'November rent']);

  assert.equal((await call(partner, 'POST', `/api/shop-dues/${oct.body.id}/pay`, { date: '2026-12-02', method: 'cheque' })).status, 400);
  const paid = await call(partner, 'POST', `/api/shop-dues/${oct.body.id}/pay`, { date: '2026-12-02', method: 'cash' });
  assert.equal(paid.status, 201);
  assert.equal((await call(partner, 'POST', `/api/shop-dues/${oct.body.id}/pay`, { date: '2026-12-02', method: 'cash' })).status, 409);
  dues = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.equal(dues.total, 11000);
  const month = (await call(admin, 'GET', '/api/accounts?month=2026-12')).body;
  assert.equal(month.expensesTotal, before + 11000);
  assert.ok(month.expenses.some((expense) => expense.description === 'October rent' && expense.category === 'Rent'));

  assert.equal((await call(admin, 'DELETE', `/api/shop-dues/${oct.body.id}`)).status, 409);
  assert.equal((await call(admin, 'DELETE', `/api/expenses/${paid.body.expenseId}`)).status, 200);
  assert.equal((await call(admin, 'GET', '/api/shop-dues')).body.total, 22000);

  assert.equal((await call(partner, 'DELETE', `/api/shop-dues/${oct.body.id}`)).status, 403);
  assert.equal((await call(admin, 'DELETE', `/api/shop-dues/${oct.body.id}`)).status, 200);
  assert.equal((await call(admin, 'GET', '/api/shop-dues')).body.total, 11000);
  assert.equal((await call(null, 'GET', '/api/shop-dues')).status, 401);
});

test('profit shares must add up to 100%, and only the admin changes them', async () => {
  const admin = await login('admin');
  const partner = await login('partner2');
  assert.deepEqual((await call(partner, 'GET', '/api/profit-shares')).body.shares, []);
  const good = [{ person: 'pradeep', percent: 18 }, { person: 'venky', percent: 18 }, { person: 'Kiran', percent: 64 }];
  assert.equal((await call(partner, 'PUT', '/api/profit-shares', { shares: good })).status, 403);
  const short = await call(admin, 'PUT', '/api/profit-shares', { shares: good.slice(0, 2) });
  assert.equal(short.status, 400);
  assert.match(short.body.error, /36%/);
  assert.equal((await call(admin, 'PUT', '/api/profit-shares', { shares: [...good, { person: 'Venky', percent: 0.5 }] })).status, 400);
  assert.equal((await call(admin, 'PUT', '/api/profit-shares', { shares: [{ person: '', percent: 100 }] })).status, 400);
  const saved = await call(admin, 'PUT', '/api/profit-shares', { shares: good });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.shares, [{ person: 'Kiran', percent: 64 }, { person: 'pradeep', percent: 18 }, { person: 'venky', percent: 18 }]);
  assert.deepEqual((await call(partner, 'GET', '/api/profit-shares')).body.shares, saved.body.shares);
  assert.equal((await call(null, 'GET', '/api/profit-shares')).status, 401);
});

test('a monthly bill adds one bill each month, catching up missed months, until it is stopped', async () => {
  const admin = await login('admin');
  const partner = await login('partner2');
  const shift = (months) => {
    const date = new Date(Date.now() + 5.5 * 3600000);
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + months);
    return date.toISOString().slice(0, 7);
  };
  const made = await call(partner, 'POST', '/api/shop-dues', { dueOn: `${shift(-2)}-05`, category: 'Rent', description: 'Shop rent', amount: 11000, repeatsMonthly: true });
  assert.equal(made.status, 201);
  const rent = (body) => body.open.filter((due) => due.description === 'Shop rent');
  let body = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.deepEqual(rent(body).map((due) => due.due_on), [`${shift(-2)}-05`, `${shift(-1)}-05`, `${shift(0)}-05`]);
  assert.ok(rent(body).every((due) => due.repeat_id));
  const repeat = body.repeats.find((item) => item.description === 'Shop rent');
  assert.equal(repeat.nextMonth, shift(1));
  assert.equal(repeat.day, 5);

  // Asking again adds nothing more, and a bill deleted by hand does not come back.
  const current = rent(body).at(-1);
  assert.equal((await call(admin, 'DELETE', `/api/shop-dues/${current.id}`)).status, 200);
  body = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.equal(rent(body).length, 2);

  assert.equal((await call(partner, 'DELETE', `/api/shop-repeats/${repeat.id}`)).status, 403);
  assert.equal((await call(admin, 'DELETE', `/api/shop-repeats/${repeat.id}`)).status, 200);
  body = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.ok(!body.repeats.some((item) => item.id === repeat.id));
  assert.equal(rent(body).length, 2);

  // Days after the 28th do not come every month, so the bill moves to the 28th.
  await call(admin, 'POST', '/api/shop-dues', { dueOn: '2099-01-31', category: 'Rent', description: 'Far rent', amount: 1, repeatsMonthly: true });
  const far = (await call(admin, 'GET', '/api/shop-dues')).body.repeats.find((item) => item.description === 'Far rent');
  assert.deepEqual([far.day, far.nextMonth], [28, '2099-02']);

  const once = await call(admin, 'POST', '/api/shop-dues', { dueOn: `${shift(-3)}-05`, category: 'Repairs', description: 'One-off', amount: 500 });
  body = (await call(admin, 'GET', '/api/shop-dues')).body;
  assert.equal(body.open.filter((due) => due.description === 'One-off').length, 1);
  assert.equal(body.open.find((due) => due.id === once.body.id).repeat_id, null);
});

test('shop expenses by month list every month since the first, by category, with totals', async () => {
  const admin = await login('admin');
  await call(admin, 'POST', '/api/expenses', { date: '2024-01-01', category: 'Staff', description: 'Kiran', amount: 9000, method: 'cash' });
  await call(admin, 'POST', '/api/expenses', { date: '2024-01-15', category: 'Staff', description: 'Kiran extra', amount: 500, method: 'cash' });
  await call(admin, 'POST', '/api/expenses', { date: '2024-03-10', category: 'Rent', amount: 11000, method: 'online' });
  const { body } = await call(admin, 'GET', '/api/expense-months');
  const month = (name) => body.months.find((row) => row.month === name);
  assert.equal(month('2024-01').byCategory.Staff, 9500);
  assert.equal(month('2024-02').total, 0);
  assert.equal(month('2024-03').byCategory.Rent, 11000);
  assert.ok(body.months[0].month > body.months.at(-1).month);
  assert.equal(body.months.at(-1).month, '2024-01');
  assert.equal(body.total, body.months.reduce((all, row) => all + row.total, 0));
  assert.equal(body.totals.Staff, body.months.reduce((all, row) => all + row.byCategory.Staff, 0));
  assert.equal((await call(null, 'GET', '/api/expense-months')).status, 401);
});

test('expenses can be listed for chosen categories, newest first', async () => {
  const admin = await login('admin');
  await call(admin, 'POST', '/api/expenses', { date: '2023-05-01', category: 'Rent', description: 'May rent', amount: 11000, method: 'cash' });
  await call(admin, 'POST', '/api/expenses', { date: '2023-06-01', category: 'Rent', description: 'June rent', amount: 11000, method: 'cash' });
  await call(admin, 'POST', '/api/expenses', { date: '2023-06-02', category: 'Tools', description: 'Drill', amount: 900, method: 'cash' });
  const { body } = await call(admin, 'GET', '/api/expenses?categories=rent,Staff');
  const rents = body.expenses.filter((e) => e.date.startsWith('2023'));
  assert.deepEqual(rents.map((e) => e.description), ['June rent', 'May rent']);
  assert.ok(body.expenses.every((e) => ['Rent', 'Staff'].includes(e.category)));
  assert.equal((await call(admin, 'GET', '/api/expenses')).status, 400);
  assert.equal((await call(null, 'GET', '/api/expenses?categories=Rent')).status, 401);
});

test('the admin can edit investments, expenses and unpaid shop bills, and the change is logged', async () => {
  const admin = await login('admin');
  const partner = await login('partner2');
  const inv = await call(admin, 'POST', '/api/investments', { date: '2026-10-31', person: 'Admin', paidFor: 'Labour', amount: 10000, method: 'cash' });
  assert.equal((await call(partner, 'PUT', `/api/investments/${inv.body.id}`, { date: '2026-10-31', person: 'Admin', paidFor: 'Labour', amount: 9000, method: 'cash' })).status, 403);
  assert.equal((await call(admin, 'PUT', `/api/investments/${inv.body.id}`, { date: '2026-10-31', person: 'Admin', paidFor: '', amount: 9000, method: 'cash' })).status, 400);
  assert.equal((await call(admin, 'PUT', '/api/investments/999999', { date: '2026-10-31', person: 'Admin', paidFor: 'X', amount: 1, method: 'cash' })).status, 404);
  assert.equal((await call(admin, 'PUT', `/api/investments/${inv.body.id}`, { date: '2026-10-30', person: 'Partner 2', paidFor: 'Labour', amount: 9000, method: 'online', note: 'Split bill' })).status, 200);
  const saved = (await call(admin, 'GET', '/api/investments')).body.entries.find((e) => e.id === inv.body.id);
  assert.deepEqual([saved.date, saved.person, saved.amount, saved.method, saved.note], ['2026-10-30', 'Partner 2', 9000, 'online', 'Split bill']);

  const exp = await call(admin, 'POST', '/api/expenses', { date: '2026-12-02', category: 'Rent', description: 'Rent', amount: 11000, method: 'cash' });
  assert.equal((await call(admin, 'PUT', `/api/expenses/${exp.body.id}`, { date: '2026-12-03', category: 'Rent', description: 'December rent', amount: 11500, method: 'online' })).status, 200);
  const month = (await call(admin, 'GET', '/api/accounts?month=2026-12')).body;
  const edited = month.expenses.find((e) => e.id === exp.body.id);
  assert.deepEqual([edited.date, edited.description, edited.amount], ['2026-12-03', 'December rent', 11500]);

  const due = await call(admin, 'POST', '/api/shop-dues', { dueOn: '2026-12-10', category: 'Rent', description: 'Dec rent', amount: 11000 });
  assert.equal((await call(admin, 'PUT', `/api/shop-dues/${due.body.id}`, { dueOn: '2027-01-10', category: 'Rent', description: 'December rent', amount: 11000 })).status, 200);
  assert.equal((await call(admin, 'GET', '/api/shop-dues')).body.open.find((d) => d.id === due.body.id).due_on, '2027-01-10');
  await call(admin, 'POST', `/api/shop-dues/${due.body.id}/pay`, { date: '2027-01-05', method: 'cash' });
  assert.equal((await call(admin, 'PUT', `/api/shop-dues/${due.body.id}`, { dueOn: '2027-01-10', category: 'Rent', amount: 1 })).status, 409);

  const log = (await call(admin, 'GET', '/api/activity')).body;
  const rows = Array.isArray(log) ? log : log.entries || log.rows || [];
  const edit = rows.find((row) => row.action === 'Edited an investment');
  assert.ok(edit, 'edit was logged');
  assert.match(edit.detail, /₹ 10000 → 9000/);
});
