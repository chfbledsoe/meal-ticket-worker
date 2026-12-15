import assert from 'node:assert/strict';
import { decide, mealPeriodAt, parseTicketId, nowNY, isOverride } from '../public/decide.js';
const T = '2026-12-15';
const e = (o) => ({ id: 1, meal: 'Lunch', location: 'Terrace Dining', date: T, qty: 1, used: 0, ...o });
const run = (ents, o = {}) => decide({ ents, location: 'Terrace Dining', meal: null, today: T, period: 'Lunch', ...o });

assert.equal(mealPeriodAt(5*60), 'Breakfast');
assert.equal(mealPeriodAt(10*60+29), 'Breakfast');
assert.equal(mealPeriodAt(10*60+30), 'Lunch');
assert.equal(mealPeriodAt(15*60+30), 'Dinner');
assert.equal(mealPeriodAt(22*60), null);
assert.equal(mealPeriodAt(3*60), null);

assert.equal(run([e()]).status, 'valid');
assert.equal(run([e({ used: 1 })]).status, 'already_used');
assert.equal(run([e({ qty: 4, used: 1 })]).status, 'needs_count');
assert.equal(run([e({ qty: 4, used: 1 })]).max, 3);
assert.equal(run([e({ location: 'York Dining' })]).status, 'wrong_room');
assert.equal(run([e({ location: 'Any' })]).status, 'valid');
assert.equal(run([e({ date: '2026-12-16' })]).status, 'no_match');
assert.match(run([e({ date: '2026-12-16' })]).message, /Next meal/);
assert.equal(run([e({ meal: 'Dinner' })]).status, 'choose');
assert.equal(run([e({ meal: 'Dinner', used: 1 })]).status, 'already_used');
assert.equal(run([e()], { period: null }).status, 'choose');
assert.equal(run([e({ meal: 'Dinner' })], { meal: 'Dinner' }).status, 'valid');
// two rooms same meal: used in one, other open -> wrong_room option
const two = [e({ id: 1, used: 1 }), e({ id: 2, location: 'York Dining' })];
assert.equal(run(two).status, 'wrong_room');
// yesterday-only ticket
assert.equal(run([e({ date: '2026-12-14' })]).status, 'no_match');
assert.equal(isOverride(e(), 'Terrace Dining', null, 'Lunch'), false);
assert.equal(isOverride(e(), 'York Dining', null, 'Lunch'), true);
assert.equal(isOverride(e({ meal: 'Dinner' }), 'Terrace Dining', null, 'Lunch'), true);

assert.equal(parseTicketId('https://x.workers.dev/t/ab3de5gh'), 'AB3DE5GH');
assert.equal(parseTicketId('LJ-AB3DE5GH'), 'AB3DE5GH');
assert.equal(parseTicketId('ab3de5gh'), 'AB3DE5GH');
assert.equal(parseTicketId('hello world'), null);
assert.equal(parseTicketId('https://evil.com/?x=/t/abcdefgh12'), null);
assert.match(nowNY().date, /^\d{4}-\d\d-\d\d$/);
console.log('decide tests passed');
