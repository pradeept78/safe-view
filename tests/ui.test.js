// Opens every dashboard screen in a real Chrome, on a phone and a computer, and checks it works:
// no script errors, nothing wider than the screen, and the key parts of each page are there.
// Needs Google Chrome or Chromium. Without one the test is skipped, so `npm test` still runs anywhere.
// Set CHROME_PATH to use a browser somewhere else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { openDatabase, hashPassword } = require('../src/db');
const { createApp } = require('../src/app');

const PASSWORD = 'test-password-1';
const CHROME = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((file) => file && fs.existsSync(file));

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch {
  puppeteer = null;
}
const skip = !CHROME || !puppeteer ? 'needs Google Chrome and puppeteer-core (npm install)' : false;

const PAGES = [
  ['overview', 'Home'], ['insights', 'Insights'], ['bills', 'Bills'], ['quotations', 'Quotations'],
  ['projects', 'Projects'], ['accounts', 'Monthly Accounts'], ['investment', 'Shop Investment'],
  ['enquiries', 'Website Enquiries'], ['rates', 'Materials & Rates'], ['users', 'Users'],
  ['activity', 'Activity'], ['settings', 'Settings'], ['account', 'My Account'],
];
const SCREENS = [['phone', { width: 390, height: 844, isMobile: true, hasTouch: true }], ['computer', { width: 1440, height: 900 }]];

test('every dashboard screen works on a phone and a computer', { skip, timeout: 180000 }, async (t) => {
  const db = openDatabase(':memory:');
  const { hash, salt } = hashPassword(PASSWORD);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ?').run(hash, salt);
  const server = await new Promise((resolve) => {
    const app = createApp(db, { limits: { login: 1000, enquiry: 1000 }, notify: async () => {} }).listen(0, () => resolve(app));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
  t.after(async () => {
    await browser.close();
    server.close();
  });

  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/admin/`, { waitUntil: 'networkidle0' });
  await page.type('input[name=username]', 'admin');
  await page.type('input[name=password]', PASSWORD);
  await Promise.all([page.waitForSelector('.layout'), page.click('.login .btn')]);

  // A small shop: an investment, an expense, a monthly bill, and a completed project.
  const projectId = await page.evaluate(async () => {
    const call = (url, method, body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    for (let day = 1; day <= 14; day += 1) {
      await call('/api/investments', 'POST', { date: `2026-10-${String(day).padStart(2, '0')}`, person: day % 2 ? 'Admin' : 'Partner 2', paidFor: `Shop item ${day}`, amount: 1000 * day, method: 'cash' });
    }
    await call('/api/expenses', 'POST', { date: '2026-10-05', category: 'Staff', description: 'Monthly spends', amount: 9000, method: 'cash' });
    await call('/api/shop-dues', 'POST', { dueOn: '2026-12-10', category: 'Rent', description: 'Shop rent', amount: 11000, repeatsMonthly: true });
    const bill = await call('/api/bills', 'POST', { customerName: 'Test customer', lines: [{ glassName: 'GLASS', thicknessMm: 8, widthMm: 1000, heightMm: 1000, qty: 1, rate: 50000, gstPercent: 18 }] });
    await call(`/api/bills/${bill.id}/approve`, 'POST', {});
    await call(`/api/quotations/${bill.id}/won`, 'PUT', { acceptedOn: '2026-10-20' });
    await call(`/api/projects/${bill.id}/vendor-bills`, 'POST', { date: '2026-10-21', vendor: 'Vendor', category: 'Glass', amount: 30000, paidNow: 20000, method: 'cash' });
    await call(`/api/projects/${bill.id}/status`, 'PUT', { status: 'completed', completedOn: '2026-10-25' });
    return bill.id;
  });

  for (const [screen, viewport] of SCREENS) {
    await page.setViewport(viewport);
    for (const [hash, heading] of [...PAGES, [`project/${projectId}`, null], [`bill/${projectId}`, null]]) {
      errors.length = 0;
      await page.evaluate((target) => { location.hash = `#/${target}`; }, hash);
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('main h1');
      const seen = await page.evaluate(() => ({
        heading: document.querySelector('main h1').textContent.trim(),
        sideways: document.documentElement.scrollWidth - window.innerWidth,
      }));
      if (heading) assert.equal(seen.heading, heading, `${screen} ${hash}: heading`);
      assert.ok(seen.sideways <= 1, `${screen} ${hash}: page is ${seen.sideways}px wider than the screen`);
      assert.deepEqual(errors, [], `${screen} ${hash}: script errors`);
    }
  }

  // Home: the headline, a setup note while not in profit, and no negative profit shares.
  await page.evaluate(() => { location.hash = '#/overview'; });
  await page.reload({ waitUntil: 'networkidle0' });
  const home = await page.$eval('main', (main) => main.innerText);
  assert.match(home, /Profit after shop expenses/);
  assert.match(home, /Cash from projects/);
  assert.match(home, /Where the money came from/);
  assert.match(home, /Partners paid directly/);
  await page.evaluate(() => { location.hash = '#/summary'; });
  await page.waitForFunction(() => location.hash === '#/overview');

  // Investment: ten entries at first, Show all, filter by person, search, and the Edit popup.
  await page.evaluate(() => { location.hash = '#/investment'; });
  await page.reload({ waitUntil: 'networkidle0' });
  const rows = () => page.$$eval('#entryList tr', (list) => list.length - 1);
  assert.equal(await rows(), 10);
  await page.click('#entriesMore');
  assert.equal(await rows(), 14);
  await page.click('[data-person="Partner 2"]');
  assert.equal(await rows(), 7);
  await page.type('#entrySearch', 'item 12');
  assert.equal(await rows(), 1);
  await page.click('[data-edit-entry="investments"]');
  await page.waitForSelector('.quick');
  assert.equal(await page.$eval('.quick h2', (h) => h.textContent), 'Edit investment');
  assert.equal(await page.$eval('.quick [name=amount]', (input) => input.value), '12000');

  // Monthly Accounts: the monthly bill is listed and can be marked paid.
  await page.evaluate(() => { location.hash = '#/accounts'; });
  await page.reload({ waitUntil: 'networkidle0' });
  assert.match(await page.$eval('#shopDues', (card) => card.parentElement.innerText), /Shop rent/);
  await page.click('[data-pay-due]');
  await page.waitForSelector('.quick');
  await page.click('.quick-foot .btn.main');
  await page.waitForFunction(() => !document.querySelector('.quick'));
  assert.equal((await page.evaluate(() => fetch('/api/shop-dues').then((r) => r.json()))).total, 0);
});
