// Money after a bill is approved: customer payments, vendor payments, shop expenses and investment.
// Approved bills stay locked; everything here sits beside them in separate tables.

const METHODS = ['cash', 'online'];
const COST_TYPES = ['Glass', 'Installation', 'Transport', 'Hardware', 'Other'];
const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

function isValidDate(value) {
  const date = String(value ?? '');
  const parsed = new Date(`${date}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function registerAccountRoutes(app, { db, requireLogin, requireAdmin, Problem, text, now }) {
  const sum = (rows, key = 'amount') => round2(rows.reduce((total, row) => total + row[key], 0));

  function readDate(value) {
    if (!isValidDate(value)) throw new Problem(400, 'Enter a valid date');
    return value;
  }

  function readMoney(body) {
    const amount = round2(Number(body.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new Problem(400, 'Enter an amount more than zero');
    if (!METHODS.includes(body.method)) throw new Problem(400, 'Choose cash or online');
    return { date: readDate(body.date), amount, method: body.method, note: text(body.note, 300) };
  }

  function findProject(id) {
    const bill = db.prepare("SELECT * FROM bills WHERE id = ? AND status = 'approved' AND quote_status = 'won' AND superseded_by IS NULL").get(Number(id));
    if (!bill) throw new Problem(404, 'Project not found. A quotation becomes a project once it is won.');
    return bill;
  }

  const paymentsOf = (id) => db.prepare(`
    SELECT p.*, u.name AS created_by_name FROM payments p JOIN users u ON u.id = p.created_by
    WHERE p.bill_id = ? ORDER BY p.date, p.id`).all(id);
  const vendorPaymentsOf = (id) => db.prepare(`
    SELECT v.*, u.name AS created_by_name FROM vendor_payments v JOIN users u ON u.id = v.created_by
    WHERE v.bill_id = ? ORDER BY v.date, v.id`).all(id);

  const vendorBillsOf = (id) => db.prepare(`
    SELECT v.*, u.name AS created_by_name FROM vendor_bills v JOIN users u ON u.id = v.created_by
    WHERE v.bill_id = ? ORDER BY v.date, v.id`).all(id);

  const addVendorPayment = (entry) => db.prepare(`
    INSERT INTO vendor_payments (bill_id, vendor_bill_id, date, vendor, description, amount_paise, method, note, created_by, created_at)
    VALUES (@billId, @vendorBillId, @date, @vendor, @description, CAST(ROUND(@amount * 100) AS INTEGER), @method, @note, @createdBy, @time)
  `).run(entry).lastInsertRowid;

  function summarise(bill) {
    const totals = JSON.parse(bill.totals_json);
    const payments = paymentsOf(bill.id);
    const vendorPayments = vendorPaymentsOf(bill.id);
    const vendorBills = vendorBillsOf(bill.id).map((cost) => {
      const paid = sum(vendorPayments.filter((payment) => payment.vendor_bill_id === cost.id));
      return { ...cost, paid, due: round2(cost.amount - paid) };
    });
    const received = sum(payments);
    const vendorPaid = sum(vendorPayments);
    const vendorBilled = sum(vendorBills);
    return {
      id: bill.id,
      number: bill.number,
      customerName: bill.customer_name,
      customerPhone: bill.customer_phone,
      approvedAt: bill.approved_at,
      acceptedOn: bill.order_accepted_on,
      status: bill.project_status,
      completedOn: bill.completed_on,
      orderValue: totals.basic,
      gst: round2(totals.cgst + totals.sgst),
      grandTotal: totals.grandTotal,
      received,
      cash: sum(payments.filter((p) => p.method === 'cash')),
      online: sum(payments.filter((p) => p.method === 'online')),
      balance: round2(totals.grandTotal - received),
      vendorPaid,
      vendorBilled,
      vendorCost: vendorBilled,
      vendorDue: round2(vendorBilled - vendorPaid),
      costTypes: COST_TYPES,
      costsByType: COST_TYPES
        .map((type) => ({ type, amount: sum(vendorBills.filter((cost) => cost.category === type)) }))
        .filter((entry) => entry.amount > 0),
      // GST belongs to the government, so profit is worked out on the amount before tax.
      profit: round2(totals.basic - vendorBilled),
      payments,
      vendorPayments,
      vendorBills,
    };
  }

  app.get('/api/projects', requireLogin, (req, res) => {
    const bills = db.prepare("SELECT * FROM bills WHERE status = 'approved' AND quote_status = 'won' AND superseded_by IS NULL ORDER BY id DESC").all();
    res.json(bills.map((bill) => {
      const { payments, vendorPayments, vendorBills, ...summary } = summarise(bill);
      return summary;
    }));
  });

  app.get('/api/projects/:id', requireLogin, (req, res) => res.json(summarise(findProject(req.params.id))));

  app.put('/api/projects/:id/order', requireLogin, (req, res) => {
    const bill = findProject(req.params.id);
    const acceptedOn = req.body.acceptedOn ? readDate(req.body.acceptedOn) : null;
    db.prepare('UPDATE bills SET order_accepted_on = ? WHERE id = ?').run(acceptedOn, bill.id);
    res.json({ ok: true });
  });

  app.put('/api/projects/:id/status', requireLogin, (req, res) => {
    const bill = findProject(req.params.id);
    if (req.body.status === 'completed') {
      if (!isValidDate(req.body.completedOn)) throw new Problem(400, 'Enter the date the project finished');
      db.prepare("UPDATE bills SET project_status = 'completed', completed_on = ? WHERE id = ?").run(req.body.completedOn, bill.id);
    } else if (req.body.status === 'in_progress') {
      db.prepare("UPDATE bills SET project_status = 'in_progress', completed_on = NULL WHERE id = ?").run(bill.id);
    } else {
      throw new Problem(400, 'Unknown project status');
    }
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/vendor-bills', requireLogin, (req, res) => {
    const bill = findProject(req.params.id);
    if (bill.project_status === 'completed') throw new Problem(409, 'Reopen this project to add a late cost');
    if (!COST_TYPES.includes(req.body.category)) throw new Problem(400, 'Choose the cost type');
    const vendor = text(req.body.vendor, 120);
    if (!vendor) throw new Problem(400, 'Enter who this is paid to');
    const amount = round2(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new Problem(400, 'Enter an amount more than zero');
    const paidNow = round2(Number(req.body.paidNow || 0));
    if (!Number.isFinite(paidNow) || paidNow < 0) throw new Problem(400, 'Enter a valid amount paid');
    if (paidNow > amount) throw new Problem(400, 'Paid now cannot be more than the total');
    const cost = { billId: bill.id, date: readDate(req.body.date), vendor, description: text(req.body.description, 200), createdBy: req.user.id, time: now() };
    const payment = paidNow > 0 ? readMoney({ ...req.body, amount: paidNow }) : null;
    const id = db.transaction(() => {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO vendor_bills (bill_id, date, vendor, description, amount_paise, category, created_by, created_at)
        VALUES (@billId, @date, @vendor, @description, CAST(ROUND(@amount * 100) AS INTEGER), @category, @createdBy, @time)
      `).run({ ...cost, amount, category: req.body.category });
      if (payment) addVendorPayment({ ...cost, ...payment, vendorBillId: lastInsertRowid });
      return lastInsertRowid;
    })();
    res.status(201).json({ id });
  });

  app.post('/api/projects/:id/payments', requireLogin, (req, res) => {
    const bill = findProject(req.params.id);
    const entry = readMoney(req.body);
    const { balance } = summarise(bill);
    if (entry.amount > balance) throw new Problem(400, `That is more than the balance of ₹${balance}`);
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO payments (bill_id, date, amount_paise, method, reference, note, created_by, created_at)
      VALUES (@billId, @date, CAST(ROUND(@amount * 100) AS INTEGER), @method, @reference, @note, @createdBy, @time)
    `).run({ ...entry, billId: bill.id, reference: text(req.body.reference, 80), createdBy: req.user.id, time: now() });
    res.status(201).json({ id: lastInsertRowid, createdBy: req.user.name });
  });

  app.post('/api/projects/:id/vendor-payments', requireLogin, (req, res) => {
    const bill = findProject(req.params.id);
    const cost = db.prepare('SELECT * FROM vendor_bills WHERE id = ? AND bill_id = ?').get(Number(req.body.vendorBillId), bill.id);
    if (!cost) throw new Problem(400, 'Choose the cost you are paying');
    const entry = readMoney(req.body);
    const paid = db.prepare('SELECT SUM(amount) AS amount FROM vendor_payments WHERE vendor_bill_id = ?').get(cost.id).amount || 0;
    const due = round2(cost.amount - paid);
    if (entry.amount > due) throw new Problem(400, `That is more than the ₹${due} still to pay`);
    const id = addVendorPayment({
      ...entry, billId: bill.id, vendorBillId: cost.id, vendor: cost.vendor, description: cost.description, createdBy: req.user.id, time: now(),
    });
    res.status(201).json({ id, createdBy: req.user.name });
  });

  app.get('/api/accounts', requireLogin, (req, res) => {
    const month = String(req.query.month ?? '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Problem(400, 'Choose a month');
    const inMonth = `${month}-%`;
    const payments = db.prepare('SELECT * FROM payments WHERE date LIKE ?').all(inMonth);
    const vendorPayments = db.prepare('SELECT * FROM vendor_payments WHERE date LIKE ?').all(inMonth);
    const expenses = db.prepare(`
      SELECT e.*, u.name AS created_by_name FROM expenses e JOIN users u ON u.id = e.created_by
      WHERE e.date LIKE ? ORDER BY e.date DESC, e.id DESC`).all(inMonth);
    const byCategory = db.prepare(`
      SELECT category, ROUND(SUM(amount), 2) AS amount FROM expenses
      WHERE date LIKE ? GROUP BY category ORDER BY SUM(amount) DESC`).all(inMonth);
    const moneyIn = sum(payments);
    const vendorPaid = sum(vendorPayments);
    const expensesTotal = sum(expenses);
    res.json({
      month,
      cashIn: sum(payments.filter((p) => p.method === 'cash')),
      onlineIn: sum(payments.filter((p) => p.method === 'online')),
      moneyIn,
      vendorPaid,
      expensesTotal,
      leftOver: round2(moneyIn - vendorPaid - expensesTotal),
      byCategory,
      expenses,
    });
  });

  app.post('/api/expenses', requireLogin, (req, res) => {
    const category = text(req.body.category, 60);
    if (!category) throw new Problem(400, 'Choose or type a category');
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO expenses (date, category, description, amount_paise, method, note, created_by, created_at)
      VALUES (@date, @category, @description, CAST(ROUND(@amount * 100) AS INTEGER), @method, @note, @createdBy, @time)
    `).run({ ...readMoney(req.body), category, description: text(req.body.description, 200), createdBy: req.user.id, time: now() });
    res.status(201).json({ id: lastInsertRowid });
  });

  app.get('/api/investments', requireLogin, (req, res) => {
    const entries = db.prepare(`
      SELECT i.*, u.name AS created_by_name FROM investments i JOIN users u ON u.id = i.created_by
      ORDER BY i.date DESC, i.id DESC`).all();
    const total = sum(entries);
    // Shop expenses are paid from the shop's own money, such as project profit, so together with
    // the partners' investment they make up everything spent on the shop.
    const shopExpenses = round2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS amount FROM expenses').get().amount);
    res.json({
      total,
      shopExpenses,
      spentOnShop: round2(total + shopExpenses),
      byPerson: db.prepare('SELECT person, ROUND(SUM(amount), 2) AS amount FROM investments GROUP BY person ORDER BY SUM(amount) DESC').all(),
      byPurpose: db.prepare('SELECT paid_for AS paidFor, ROUND(SUM(amount), 2) AS amount FROM investments GROUP BY paid_for ORDER BY SUM(amount) DESC').all(),
      people: db.prepare('SELECT name FROM users WHERE active = 1 ORDER BY id').all().map((user) => user.name),
      entries,
    });
  });

  app.post('/api/investments', requireLogin, (req, res) => {
    const person = text(req.body.person, 80);
    const paidFor = text(req.body.paidFor, 200);
    if (!person) throw new Problem(400, 'Choose who paid');
    if (!paidFor) throw new Problem(400, 'Enter what this paid for');
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO investments (date, person, paid_for, amount_paise, method, note, created_by, created_at)
      VALUES (@date, @person, @paidFor, CAST(ROUND(@amount * 100) AS INTEGER), @method, @note, @createdBy, @time)
    `).run({ ...readMoney(req.body), person, paidFor, createdBy: req.user.id, time: now() });
    res.status(201).json({ id: lastInsertRowid });
  });

  // Many entries at once, such as a page of a diary. If any line is wrong, nothing is saved.
  app.post('/api/investments/bulk', requireLogin, (req, res) => {
    const list = Array.isArray(req.body.entries) ? req.body.entries : [];
    if (!list.length) throw new Problem(400, 'Add at least one line');
    if (list.length > 300) throw new Problem(400, 'Add up to 300 lines at a time');
    const rows = list.map((entry, index) => {
      try {
        const person = text(entry.person, 80);
        const paidFor = text(entry.paidFor, 200);
        if (!person) throw new Problem(400, 'Choose who paid');
        if (!paidFor) throw new Problem(400, 'Enter what this paid for');
        return { ...readMoney(entry), person, paidFor };
      } catch (error) {
        throw new Problem(400, `Line ${index + 1}: ${error.message}`);
      }
    });
    const insert = db.prepare(`
      INSERT INTO investments (date, person, paid_for, amount_paise, method, note, created_by, created_at)
      VALUES (@date, @person, @paidFor, CAST(ROUND(@amount * 100) AS INTEGER), @method, @note, @createdBy, @time)
    `);
    const time = now();
    db.transaction(() => rows.forEach((row) => insert.run({ ...row, createdBy: req.user.id, time })))();
    const total = round2(rows.reduce((sum, row) => sum + row.amount, 0));
    res.locals.activityDetail = `${rows.length} entries, ₹${total}`;
    res.status(201).json({ added: rows.length, total });
  });

  // The profit split agreed between the partners. Only the admin changes it, and it must add up to 100%.
  const readShares = () => db.prepare('SELECT person, percent FROM profit_shares ORDER BY percent DESC, person').all();
  app.get('/api/profit-shares', requireLogin, (req, res) => res.json({ shares: readShares() }));

  app.put('/api/profit-shares', requireLogin, requireAdmin, (req, res) => {
    const list = Array.isArray(req.body.shares) ? req.body.shares : [];
    if (list.length > 20) throw new Problem(400, 'Add up to 20 people');
    const seen = new Set();
    const shares = list.map((share) => ({ person: text(share.person, 80), percent: round2(Number(share.percent)) }))
      .filter((share) => share.person || share.percent)
      .map((share) => {
        if (!share.person) throw new Problem(400, 'Enter a name for every share');
        if (!Number.isFinite(share.percent) || share.percent <= 0 || share.percent > 100) throw new Problem(400, `Enter a percent between 0 and 100 for ${share.person}`);
        const key = share.person.toLowerCase();
        if (seen.has(key)) throw new Problem(400, `${share.person} is listed twice`);
        seen.add(key);
        return share;
      });
    const total = round2(shares.reduce((amount, share) => amount + share.percent, 0));
    if (shares.length && Math.abs(total - 100) > 0.01) throw new Problem(400, `The shares add up to ${total}%. They must add up to 100%.`);
    db.transaction(() => {
      db.prepare('DELETE FROM profit_shares').run();
      const insert = db.prepare('INSERT INTO profit_shares (person, percent) VALUES (?, ?)');
      shares.forEach((share) => insert.run(share.person, share.percent));
    })();
    res.locals.activityDetail = shares.map((share) => `${share.person} ${share.percent}%`).join(', ');
    res.json({ shares: readShares() });
  });

  // Monthly bills: each month's bill is added once its month has started, catching up any missed months.
  // A bill deleted by hand is not added again, because each repeat remembers the next month it owes.
  const nextMonth = (month) => {
    const [year, number] = month.split('-').map(Number);
    return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`;
  };
  const indiaMonth = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 7);
  const addRepeatDue = db.prepare(`
    INSERT INTO shop_dues (due_on, category, description, amount_paise, note, repeat_id, created_by, created_at)
    VALUES (@dueOn, @category, @description, CAST(ROUND(@amount * 100) AS INTEGER), '', @repeatId, @createdBy, @time)`);
  const catchUpRepeats = db.transaction(() => {
    const thisMonth = indiaMonth();
    for (const repeat of db.prepare('SELECT * FROM shop_due_repeats WHERE active = 1 AND next_month <= ?').all(thisMonth)) {
      let month = repeat.next_month;
      for (let guard = 0; month <= thisMonth && guard < 120; guard += 1, month = nextMonth(month)) {
        addRepeatDue.run({
          dueOn: `${month}-${String(repeat.day).padStart(2, '0')}`, category: repeat.category, description: repeat.description,
          amount: repeat.amount, repeatId: repeat.id, createdBy: repeat.created_by, time: now(),
        });
      }
      db.prepare('UPDATE shop_due_repeats SET next_month = ? WHERE id = ?').run(month, repeat.id);
    }
  });

  // Every shop expense in the chosen categories, such as Rent and Staff, newest first.
  app.get('/api/expenses', requireLogin, (req, res) => {
    const categories = String(req.query.categories ?? '').split(',').map((name) => name.trim()).filter(Boolean).slice(0, 20);
    if (!categories.length) throw new Problem(400, 'Choose at least one category');
    const expenses = db.prepare(`
      SELECT e.id, e.date, e.category, e.description, e.amount, e.method, e.note FROM expenses e
      WHERE lower(e.category) IN (${categories.map(() => '?').join(', ')}) ORDER BY e.date DESC, e.id DESC`).all(...categories.map((name) => name.toLowerCase()));
    res.json({ expenses });
  });

  // Shop expenses for every month since the first one, by category, so a month with nothing paid still shows.
  app.get('/api/expense-months', requireLogin, (req, res) => {
    const rows = db.prepare(`
      SELECT substr(date, 1, 7) AS month, category, ROUND(SUM(amount), 2) AS amount FROM expenses
      GROUP BY substr(date, 1, 7), category`).all();
    const categories = [...rows.reduce((all, row) => all.set(row.category, (all.get(row.category) || 0) + row.amount), new Map())]
      .sort((a, b) => b[1] - a[1]).map(([category]) => category);
    const months = [];
    if (rows.length) {
      const last = [indiaMonth(), ...rows.map((row) => row.month)].sort().at(-1);
      for (let month = rows.map((row) => row.month).sort()[0]; month <= last && months.length < 240; month = nextMonth(month)) months.push(month);
    }
    const table = months.reverse().map((month) => {
      const byCategory = Object.fromEntries(categories.map((category) => [category, rows.find((row) => row.month === month && row.category === category)?.amount || 0]));
      return { month, byCategory, total: round2(Object.values(byCategory).reduce((all, amount) => all + amount, 0)) };
    });
    const totals = Object.fromEntries(categories.map((category) => [category, round2(table.reduce((all, row) => all + row.byCategory[category], 0))]));
    res.json({ categories, months: table, totals, total: round2(Object.values(totals).reduce((all, amount) => all + amount, 0)) });
  });

  // Monthly bills are added by a clock, not by someone opening a page: once when the server starts,
  // then every hour, so a new month's bills appear within the hour of it starting.
  catchUpRepeats();
  setInterval(() => {
    try {
      catchUpRepeats();
    } catch (error) {
      console.error(`Could not add this month's bills: ${error.message}`);
    }
  }, 60 * 60 * 1000).unref();

  // Shop bills still to pay, such as rent. They are not counted as spent until paid.
  app.get('/api/shop-dues', requireLogin, (req, res) => {
    const open = db.prepare(`
      SELECT d.*, u.name AS created_by_name FROM shop_dues d JOIN users u ON u.id = d.created_by
      WHERE d.expense_id IS NULL ORDER BY d.due_on, d.id`).all();
    const repeats = db.prepare('SELECT id, category, description, amount, day, next_month AS nextMonth FROM shop_due_repeats WHERE active = 1 ORDER BY day, id').all();
    res.json({ open, total: sum(open), repeats });
  });

  app.delete('/api/shop-repeats/:id', requireLogin, requireAdmin, (req, res) => {
    const repeat = db.prepare('SELECT * FROM shop_due_repeats WHERE id = ? AND active = 1').get(Number(req.params.id));
    if (!repeat) throw new Problem(404, 'Repeating bill not found');
    db.prepare('UPDATE shop_due_repeats SET active = 0 WHERE id = ?').run(repeat.id);
    res.locals.activityDetail = `${repeat.description || repeat.category} ₹${repeat.amount}`;
    res.json({ ok: true });
  });

  app.post('/api/shop-dues', requireLogin, (req, res) => {
    const category = text(req.body.category, 60);
    if (!category) throw new Problem(400, 'Choose or type a category');
    const amount = round2(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new Problem(400, 'Enter an amount more than zero');
    const dueOn = readDate(req.body.dueOn);
    const description = text(req.body.description, 200);
    const repeats = req.body.repeatsMonthly === true || req.body.repeatsMonthly === 'on';
    const lastInsertRowid = db.transaction(() => {
      // Days after the 28th do not exist in every month, so a repeating bill falls on the 28th at the latest.
      const repeatId = repeats ? db.prepare(`
        INSERT INTO shop_due_repeats (category, description, amount_paise, day, next_month, created_by, created_at) VALUES (?, ?, CAST(ROUND(? * 100) AS INTEGER), ?, ?, ?, ?)
      `).run(category, description, amount, Math.min(Number(dueOn.slice(8, 10)), 28), nextMonth(dueOn.slice(0, 7)), req.user.id, now()).lastInsertRowid : null;
      return db.prepare(`
        INSERT INTO shop_dues (due_on, category, description, amount_paise, note, repeat_id, created_by, created_at)
        VALUES (?, ?, ?, CAST(ROUND(? * 100) AS INTEGER), ?, ?, ?, ?)
      `).run(dueOn, category, description, amount, text(req.body.note, 300), repeatId, req.user.id, now()).lastInsertRowid;
    })();
    // A monthly bill that starts in an earlier month gets the months since then straight away.
    if (repeats) catchUpRepeats();
    res.locals.activityDetail = `${category} ₹${amount} due ${dueOn}${repeats ? ', every month' : ''}`;
    res.status(201).json({ id: lastInsertRowid });
  });

  // Paying a bill records it as a shop expense on the day it was paid, in one step.
  app.post('/api/shop-dues/:id/pay', requireLogin, (req, res) => {
    const due = db.prepare('SELECT * FROM shop_dues WHERE id = ?').get(Number(req.params.id));
    if (!due) throw new Problem(404, 'Bill not found');
    if (due.expense_id) throw new Problem(409, 'This bill is already paid');
    const payment = readMoney({ ...req.body, amount: due.amount });
    const expenseId = db.transaction(() => {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO expenses (date, category, description, amount_paise, method, note, created_by, created_at)
        VALUES (@date, @category, @description, CAST(ROUND(@amount * 100) AS INTEGER), @method, @note, @createdBy, @time)
      `).run({ ...payment, category: due.category, description: due.description, note: due.note, createdBy: req.user.id, time: now() });
      db.prepare('UPDATE shop_dues SET expense_id = ? WHERE id = ?').run(lastInsertRowid, due.id);
      return lastInsertRowid;
    })();
    res.locals.activityDetail = `${due.category} ₹${due.amount} on ${payment.date}`;
    res.status(201).json({ expenseId });
  });

  app.delete('/api/shop-dues/:id', requireLogin, requireAdmin, (req, res) => {
    const due = db.prepare('SELECT * FROM shop_dues WHERE id = ?').get(Number(req.params.id));
    if (!due) throw new Problem(404, 'Bill not found');
    if (due.expense_id) throw new Problem(409, 'This bill is paid. Delete its shop expense instead.');
    db.prepare('DELETE FROM shop_dues WHERE id = ?').run(due.id);
    res.locals.activityDetail = `${due.category} ₹${due.amount} due ${due.due_on}`;
    res.json({ ok: true });
  });

  // The admin can correct an entry in place. The activity log keeps what each field was before.
  const changes = (before, after, labels) => Object.entries(labels)
    .filter(([key]) => String(before[key] ?? '') !== String(after[key] ?? ''))
    .map(([key, label]) => `${label} ${before[key] || '–'} → ${after[key] || '–'}`).join('; ') || 'No change';
  const findEntry = (table, id, missing) => {
    const entry = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number(id));
    if (!entry) throw new Problem(404, missing);
    return entry;
  };

  app.put('/api/investments/:id', requireLogin, requireAdmin, (req, res) => {
    const entry = findEntry('investments', req.params.id, 'Entry not found');
    const person = text(req.body.person, 80);
    const paidFor = text(req.body.paidFor, 200);
    if (!person) throw new Problem(400, 'Choose who paid');
    if (!paidFor) throw new Problem(400, 'Enter what this paid for');
    const next = { ...readMoney(req.body), person, paid_for: paidFor };
    db.prepare('UPDATE investments SET date = @date, person = @person, paid_for = @paid_for, amount_paise = CAST(ROUND(@amount * 100) AS INTEGER), method = @method, note = @note WHERE id = @id').run({ ...next, id: entry.id });
    res.locals.activityDetail = `${entry.paid_for}: ${changes(entry, next, { date: 'date', person: 'who paid', paid_for: 'paid for', amount: '₹', method: 'paid by', note: 'note' })}`;
    res.json({ ok: true });
  });

  app.put('/api/expenses/:id', requireLogin, requireAdmin, (req, res) => {
    const entry = findEntry('expenses', req.params.id, 'Entry not found');
    const category = text(req.body.category, 60);
    if (!category) throw new Problem(400, 'Choose or type a category');
    const next = { ...readMoney(req.body), category, description: text(req.body.description, 200) };
    db.prepare('UPDATE expenses SET date = @date, category = @category, description = @description, amount_paise = CAST(ROUND(@amount * 100) AS INTEGER), method = @method, note = @note WHERE id = @id').run({ ...next, id: entry.id });
    res.locals.activityDetail = `${entry.description || entry.category}: ${changes(entry, next, { date: 'date', category: 'category', description: 'details', amount: '₹', method: 'paid by', note: 'note' })}`;
    res.json({ ok: true });
  });

  app.put('/api/shop-dues/:id', requireLogin, requireAdmin, (req, res) => {
    const due = findEntry('shop_dues', req.params.id, 'Bill not found');
    if (due.expense_id) throw new Problem(409, 'This bill is paid. Edit its shop expense instead.');
    const category = text(req.body.category, 60);
    if (!category) throw new Problem(400, 'Choose or type a category');
    const amount = round2(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new Problem(400, 'Enter an amount more than zero');
    const next = { due_on: readDate(req.body.dueOn), category, description: text(req.body.description, 200), amount, note: text(req.body.note, 300) };
    db.prepare('UPDATE shop_dues SET due_on = @due_on, category = @category, description = @description, amount_paise = CAST(ROUND(@amount * 100) AS INTEGER), note = @note WHERE id = @id').run({ ...next, id: due.id });
    res.locals.activityDetail = `${due.description || due.category}: ${changes(due, next, { due_on: 'due', category: 'category', description: 'details', amount: '₹', note: 'note' })}`;
    res.json({ ok: true });
  });

  // Mistakes are removed by the admin only, so a partner cannot quietly change the books.
  for (const [path, table] of [['payments', 'payments'], ['vendor-payments', 'vendor_payments'], ['vendor-bills', 'vendor_bills'], ['expenses', 'expenses'], ['investments', 'investments']]) {
    app.delete(`/api/${path}/:id`, requireLogin, requireAdmin, (req, res) => {
      const entry = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number(req.params.id));
      if (!entry) throw new Problem(404, 'Entry not found');
      if (table === 'vendor_bills' && db.prepare('SELECT 1 FROM vendor_payments WHERE vendor_bill_id = ?').get(entry.id)) {
        throw new Problem(409, 'Delete the payments for this cost first');
      }
      db.transaction(() => {
        // A paid shop bill goes back to the list of bills to pay when its expense is deleted.
        if (table === 'expenses') db.prepare('UPDATE shop_dues SET expense_id = NULL WHERE expense_id = ?').run(entry.id);
        db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(entry.id);
      })();
      res.locals.activityDetail = `₹${entry.amount} on ${entry.date}`;
      res.json({ ok: true });
    });
  }
}

module.exports = { registerAccountRoutes, isValidDate };
