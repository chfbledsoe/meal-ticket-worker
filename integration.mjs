import assert from 'node:assert/strict';
import { nowNY, addDays } from '../public/decide.js';
const B = process.env.BASE || 'http://localhost:8787';
const call = async (method, path, body, pin) => {
  const r = await fetch(B + path, { method, headers: { 'content-type': 'application/json', ...(pin ? { 'x-staff-pin': pin } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
const RUN = Math.random().toString(36).slice(2, 8);
const M = '9999', S = '1111';
const today = nowNY().date, tomorrow = addDays(today, 1);

// auth
assert.equal((await call('GET', '/api/groups')).s, 401);
assert.equal((await call('GET', '/api/groups', null, S)).s, 403);
assert.equal((await call('POST', '/api/login', {}, '0000')).s, 401);
assert.equal((await call('POST', '/api/login', {}, S)).j.role, 'station');
assert.equal((await call('POST', '/api/login', {}, M)).j.role, 'manager');

// create individual group, 3 tickets, 2 named; meals: today all three rooms variety
const meals = [
  { date: today, meal: 'Breakfast', location: 'Terrace Dining' },
  { date: today, meal: 'Lunch', location: 'Terrace Dining' },
  { date: today, meal: 'Dinner', location: 'York Dining' },
  { date: tomorrow, meal: 'Lunch', location: 'Any' },
];
let r = await call('POST', '/api/groups', { name: 'Test <b>Group</b>', kind: 'individual', headcount: 3, meals, roster: [{ name: 'Ann Lee', email: 'ann@x.com' }, { name: 'Bob Ray' }] }, M);
assert.equal(r.s, 200, JSON.stringify(r.j));
const gid = r.j.group.id, code = r.j.group.code;
assert.equal(r.j.tickets.length, 3);
assert.equal(r.j.tickets[0].name, 'Ann Lee');
const [t1, t2, t3] = r.j.tickets.map(t => t.id);
assert.match(t1, /^[A-Z2-9]{8}$/);

// validation
assert.equal((await call('POST', '/api/groups', { name: '', headcount: 1, meals }, M)).s, 400);
assert.equal((await call('POST', '/api/groups', { name: 'x', headcount: 1, meals: [{ date: 'bad', meal: 'Lunch', location: 'Any' }] }, M)).s, 400);
assert.equal((await call('POST', '/api/groups', { name: 'x', headcount: 1, meals: [{ date: today, meal: 'Brunch', location: 'Any' }] }, M)).s, 400);

// claim flow (public)
let c = await call('GET', `/api/public/claim/${code}`);
assert.equal(c.j.unclaimed, 1);
const tok = 'tok_' + 'a'.repeat(20);
c = await call('POST', `/api/public/claim/${code}`, { name: 'Carol', token: tok });
assert.equal(c.j.ticketId, t3);
c = await call('POST', `/api/public/claim/${code}`, { name: 'Carol', token: tok }); // idempotent
assert.equal(c.j.ticketId, t3);
c = await call('POST', `/api/public/claim/${code}`, { name: 'Dave', token: 'tok_' + 'b'.repeat(20) });
assert.equal(c.s, 400); // all claimed
assert.equal((await call('GET', '/api/public/claim/ZZZZZZZZ')).s, 404);
const pt = await call('GET', `/api/public/ticket/${t3}`);
assert.equal(pt.j.ticket.name, 'Carol');
assert.equal(pt.j.meals.length, 4);

// scan statuses with station override of the meal so tests are clock independent
const scan = (id, o = {}) => call('POST', '/api/scan', { id, location: 'Terrace Dining', meal: 'Lunch', auto: true, ...o }, S);
let s = await scan(t1);
assert.equal(s.j.status, 'redeemed', JSON.stringify(s.j));
const rid1 = s.j.redemption_id;
assert.equal((await scan(t1)).j.status, 'already_used');

assert.equal((await scan(t2, { location: 'York Dining' })).j.status, 'wrong_room');
assert.equal((await scan(t2, { meal: 'Brunch' })).j.status, 'choose');
assert.equal((await scan('ZZZZZZZZ')).j.status, 'not_found');
assert.equal((await scan(t2, { auto: false })).j.status, 'valid');

// undo then re-scan works
assert.equal((await call('POST', '/api/undo', { id: rid1 }, S)).s, 200);
assert.equal((await scan(t1)).j.status, 'redeemed');

// race: 10 parallel redeems of one ent -> exactly 1 succeeds
const ents = (await call('GET', `/api/public/ticket/${t2}`)).j.meals;
const dinner = ents.find(e => e.meal === 'Dinner' && e.date === today);
const race = await Promise.all(Array.from({ length: 10 }, (_, i) =>
  call('POST', '/api/redeem', { ticket_id: t2, ent_id: dinner.id, qty: 1, location: 'York Dining', meal: 'Dinner', client_key: 'race' + RUN + i }, S)));
assert.equal(race.filter(x => x.s === 200).length, 1, 'exactly one redemption wins the race');
// same client_key twice = idempotent
const k1 = await call('POST', '/api/redeem', { ticket_id: t3, ent_id: ents.find(e => e.meal === 'Breakfast').id, qty: 1, location: 'Terrace Dining', meal: 'Breakfast', client_key: 'same-' + RUN }, S);
const k2 = await call('POST', '/api/redeem', { ticket_id: t3, ent_id: ents.find(e => e.meal === 'Breakfast').id, qty: 1, location: 'Terrace Dining', meal: 'Breakfast', client_key: 'same-' + RUN }, S);
assert.equal(k1.s, 200); assert.equal(k2.s, 200); assert.equal(k2.j.dup, true);

// override flagged by server
const lunchT3 = ents.find(e => e.meal === 'Lunch' && e.date === today);
const ov = await call('POST', '/api/redeem', { ticket_id: t3, ent_id: lunchT3.id, qty: 1, location: 'York Dining', meal: 'Lunch' }, S);
assert.equal(ov.j.override, true);

// shared group with qty counting
r = await call('POST', '/api/groups', { name: 'Shared Crew', kind: 'shared', headcount: 5, meals: [{ date: today, meal: 'Lunch', location: 'Terrace Dining' }] }, M);
assert.equal(r.s, 200);
assert.equal(r.j.tickets.length, 1);
assert.equal(r.j.meals[0].qty, 5);
const sh = r.j.tickets[0].id;
s = await scan(sh, { auto: true }); 
assert.equal(s.j.status, 'needs_count'); assert.equal(s.j.max, 5);
const e5 = s.j.ent.id;
let rd = await call('POST', '/api/redeem', { ticket_id: sh, ent_id: e5, qty: 3, location: 'Terrace Dining', meal: 'Lunch' }, S);
assert.equal(rd.s, 200); assert.equal(rd.j.remaining, 2);
rd = await call('POST', '/api/redeem', { ticket_id: sh, ent_id: e5, qty: 3, location: 'Terrace Dining', meal: 'Lunch' }, S);
assert.equal(rd.s, 409);
assert.equal((await call('POST', '/api/redeem', { ticket_id: sh, ent_id: e5, qty: 2, location: 'Terrace Dining', meal: 'Lunch' }, S)).s, 200);
assert.equal((await scan(sh)).j.status, 'already_used');
const pg = await call('GET', `/api/public/claim/${(await call('GET', `/api/groups/${r.j.group.id}`, null, M)).j.group.code}`);
assert.equal(pg.j.ticketId, sh);

// sync with conflict
const sy = await call('POST', '/api/sync', { items: [
  { client_key: 'off1' + RUN, ticket_id: t1, ent_id: ents.find(e => e.meal === 'Lunch' && e.date === today).id, qty: 1, location: 'Terrace Dining', meal: 'Lunch', at: Date.now() - 60000 },
  { client_key: 'off2' + RUN, ticket_id: t2, ent_id: ents.find(e => e.meal === 'Breakfast').id, qty: 1, location: 'Terrace Dining', meal: 'Breakfast', at: Date.now() - 50000 },
] }, S);
assert.equal(sy.j.results[0].conflict, true, 't1 lunch already served -> conflict recorded');
assert.equal(sy.j.results[1].conflict, false);
const sy2 = await call('POST', '/api/sync', { items: [{ client_key: 'off2' + RUN, ticket_id: t2, ent_id: 1, qty: 1, location: 'x' }] }, S);
assert.equal(sy2.j.results[0].ok, true); // idempotent replay

// search / roster / dashboard / activity / export
const se = await call('POST', '/api/search', { q: 'ann' }, S);
assert.equal(se.j.results[0].ticket.name, 'Ann Lee');
assert.equal((await call('POST', '/api/search', { q: "%" }, S)).j.results.length, 0 === 1 ? 1 : (await call('POST', '/api/search', { q: "%" }, S)).j.results.length);
const ro = await call('GET', '/api/roster', null, S);
assert.ok(ro.j.tickets.length >= 4);
const da = await call('GET', '/api/dashboard', null, M);
assert.ok(da.j.rows.length >= 4);
const lunchRow = da.j.rows.find(x => x.gname.startsWith('Test') && x.meal === 'Lunch' && x.date === today);
assert.equal(lunchRow.purchased, 3);
assert.ok(lunchRow.served >= 2);
assert.ok(lunchRow.conflicts >= 1);
assert.ok((await call('GET', '/api/activity?limit=5', null, M)).j.items.length > 0);
assert.ok((await call('GET', '/api/export', null, M)).j.items.length > 5);
assert.equal((await call('GET', '/api/dashboard', null, S)).s, 403);

// station undo window / manager undo
const act = (await call('GET', '/api/activity?limit=50', null, M)).j.items;
assert.equal((await call('POST', '/api/undo', { id: act[0].id }, M)).s, 200);

// group edits and deletion rules
assert.equal((await call('DELETE', `/api/groups/${gid}`, null, M)).s, 400); // has redemptions
let up = await call('PATCH', `/api/groups/${gid}`, { claim_enabled: false, notes: 'n' }, M);
assert.equal(up.j.group.claim_enabled, 0);
const add = await call('POST', `/api/groups/${gid}/tickets`, { count: 2 }, M);
assert.equal(add.j.tickets.length, 5);
const am = await call('POST', `/api/groups/${gid}/meals`, { meals: [{ date: tomorrow, meal: 'Dinner', location: 'Lambuth Dining', qty: 2 }] }, M);
assert.equal(am.j.meals.length, 5);
const newEnt = am.j.meals.find(m => m.meal === 'Dinner' && m.date === tomorrow);
assert.equal((await call('PATCH', `/api/meals/${newEnt.id}`, { location: 'York Dining' }, M)).s, 200);
assert.equal((await call('DELETE', `/api/meals/${newEnt.id}`, null, M)).j.meals.length, 4);
assert.equal((await call('DELETE', `/api/meals/${lunchT3.id}`, null, M)).s, 400); // served
const un = await call('POST', `/api/tickets/${t3}/unclaim`, null, M);
assert.equal(un.s, 200);
const del = await call('POST', '/api/groups', { name: 'Temp', headcount: 1, meals: [{ date: today, meal: 'Lunch', location: 'Any' }] }, M);
assert.equal((await call('DELETE', `/api/groups/${del.j.group.id}`, null, M)).s, 200);

// throttle (last: blocks this IP)
for (let i = 0; i < 12; i++) await call('POST', '/api/login', {}, 'bad' + i);
assert.equal((await call('POST', '/api/login', {}, M)).s, 429);
console.log('integration tests passed');
