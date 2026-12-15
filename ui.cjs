const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const B = 'http://localhost:8787';
const SH = '/tmp/claude-0/s/561064084241/scratchpad/shots/';
(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, permissions: [] });
  const p = await ctx.newPage();
  p.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  p.on('pageerror', e => errors.push('pageerror: ' + e.message));
  await p.goto(B + '/');
  await p.waitForSelector('#loginView:not(.hidden)');
  await p.fill('#pinInput', 'wrong'); await p.click('#loginForm button');
  await p.waitForFunction(() => document.querySelector('#loginMsg').textContent.includes('Wrong PIN'));
  await p.fill('#pinInput', '9999'); await p.click('#loginForm button');
  await p.waitForSelector('#appView:not(.hidden)');
  await p.screenshot({ path: SH + '01-scan.png' });

  // create group
  await p.click('[data-tab=groups]'); await p.click('#newGroup');
  await p.fill('#gfName', 'Smith Reunion'); await p.fill('#gfCount', '4');
  await p.click('#gfPlanner .p-gen');
  await p.fill('#gfRoster', 'Ann Lee, ann@x.com\nBob <img src=x onerror=alert(1)>');
  await p.screenshot({ path: SH + '02-newgroup.png', fullPage: true });
  await p.click('#gfSave');
  await p.waitForSelector('#gdLink');
  const link = await p.inputValue('#gdLink');
  assert.match(link, /\/g\/[A-Z0-9]{8}$/);
  await p.screenshot({ path: SH + '03-groupdetail.png', fullPage: true });
  const xss = await p.evaluate(() => !!document.querySelector('#groupDetail img'));
  assert.equal(xss, false, 'names must be escaped');

  // guest claims
  const g = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  const gp = await g.newPage();
  gp.on('pageerror', e => errors.push('guest pageerror: ' + e.message));
  await gp.goto(link);
  await gp.waitForSelector('#go');
  await gp.screenshot({ path: SH + '04-claim.png' });
  await gp.fill('#nm', 'Carol Guest'); await gp.click('#go');
  await gp.waitForSelector('.qr svg');
  const turl = gp.url(); assert.match(turl, /\/t\/[A-Z0-9]{8}$/);
  const tid = turl.split('/t/')[1];
  await gp.screenshot({ path: SH + '05-ticket.png', fullPage: true });
  await gp.goto(link); await gp.waitForSelector('.qr svg'); // returns to same ticket, no second claim
  assert.equal(gp.url().includes('/g/'), true);
  const text = await gp.textContent('body'); assert.ok(text.includes('Carol Guest'));

  // staff scan via typed code (meal forced to today's meal: choose Lunch/Terrace)
  await p.click('[data-tab=scan]');
  await p.selectOption('#stRoom', 'Terrace Dining'); await p.selectOption('#stMeal', 'Lunch');
  await p.fill('#hwInput', turl); await p.press('#hwInput', 'Enter');
  await p.waitForSelector('#result.ok');
  assert.ok((await p.textContent('#result')).includes('Carol Guest'));
  await p.screenshot({ path: SH + '06-ok.png' });
  await p.fill('#hwInput', 'LJ-' + tid); await p.press('#hwInput', 'Enter');
  await p.waitForSelector('#result.bad');
  assert.ok((await p.textContent('#result')).includes('ALREADY USED'));
  await p.screenshot({ path: SH + '07-used.png' });
  // wrong room
  await p.selectOption('#stRoom', 'York Dining'); await p.selectOption('#stMeal', 'Dinner');
  await p.fill('#hwInput', tid); await p.press('#hwInput', 'Enter');
  await p.waitForSelector('#result.warn');
  await p.screenshot({ path: SH + '07b-wrongroom.png' });
  await p.click('#result [data-i="0"]');
  await p.waitForSelector('#result.ok');
  await p.fill('#hwInput', 'garbage'); await p.press('#hwInput', 'Enter');
  await p.waitForSelector('#result.bad');

  // name search -> serve breakfast
  await p.selectOption('#stRoom', 'Terrace Dining'); await p.selectOption('#stMeal', '');
  await p.fill('#searchInput', 'ann');
  await p.waitForSelector('#searchResults [data-r]');
  await p.screenshot({ path: SH + '08-search.png' });

  // offline: scan Ann's ticket by id while offline
  await p.waitForFunction(() => (JSON.parse(localStorage.getItem('lj_roster')||'{}').tickets||[]).some(t => t.n === 'Ann Lee'), null, { timeout: 10000 });
  const roster = await p.evaluate(() => JSON.parse(localStorage.getItem('lj_roster')));
  const ann = roster.tickets.find(t => t.n === 'Ann Lee');
  assert.ok(ann, 'roster cached for offline');
  await p.selectOption('#stMeal', 'Lunch');
  await ctx.setOffline(true);
  await p.fill('#hwInput', ann.id); await p.press('#hwInput', 'Enter');
  await p.waitForSelector('#result.ok');
  assert.ok((await p.textContent('#result')).includes('offline'));
  await p.screenshot({ path: SH + '09-offline.png' });
  assert.equal((await p.evaluate(() => JSON.parse(localStorage.getItem('lj_outbox')).length)), 1);
  await p.fill('#hwInput', ann.id); await p.press('#hwInput', 'Enter'); // same ticket again offline
  await p.waitForSelector('#result.bad');
  await ctx.setOffline(false);
  await p.evaluate(() => window.dispatchEvent(new Event('online')));
  await p.waitForFunction(() => JSON.parse(localStorage.getItem('lj_outbox')).length === 0, null, { timeout: 15000 });

  // dashboard
  await p.click('[data-tab=dash]');
  await p.waitForSelector('#dashTable tr:nth-child(2)');
  await p.screenshot({ path: SH + '10-dash.png', fullPage: true });
  const tiles = await p.textContent('#tiles');
  console.log('tiles:', tiles.replace(/\s+/g, ' '));
  // print packet renders
  await p.click('[data-tab=groups]'); await p.click('[data-g]');
  await p.waitForSelector('#gdPrint');
  await p.evaluate(() => { window.print = () => {}; });
  await p.click('#gdPrint');
  await p.waitForSelector('#printArea .pcard', { state: 'attached' });
  assert.equal(await p.locator('#printArea .pcard').count(), 4);

  // station role cannot see manager tabs
  const sctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const sp = await sctx.newPage();
  await sp.goto(B + '/'); await sp.fill('#pinInput', '1111'); await sp.click('#loginForm button');
  await sp.waitForSelector('#appView:not(.hidden)');
  assert.equal(await sp.locator('[data-tab=groups]').isVisible(), false);
  await sp.screenshot({ path: SH + '11-station.png' });

  console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no console errors');
  await browser.close();
  console.log('UI tests passed');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
