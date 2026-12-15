// Shared by the Worker (server-side truth) and the staff app (offline fallback).
// Pure functions only: no DOM, no network, no storage.

export const LOCATIONS = ['Terrace Dining', 'Lambuth Dining', 'York Dining'];
export const MEALS = ['Breakfast', 'Lunch', 'Dinner', 'Reception'];
export const MEAL_ORDER = { Breakfast: 1, Lunch: 2, Dinner: 3, Reception: 4 };
export const TZ = 'America/New_York';

// Meal windows, minutes after midnight (local time). Edit here to change them.
// Reception is never chosen automatically; staff pick it on the station.
export const MEAL_WINDOWS = [
  { meal: 'Breakfast', from: 5 * 60, to: 10 * 60 + 30 },
  { meal: 'Lunch', from: 10 * 60 + 30, to: 15 * 60 + 30 },
  { meal: 'Dinner', from: 15 * 60 + 30, to: 22 * 60 },
];

export function mealPeriodAt(minutes) {
  for (const w of MEAL_WINDOWS) if (minutes >= w.from && minutes < w.to) return w.meal;
  return null;
}

// Today's date and meal period in the conference center's time zone.
export function nowNY(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const p = {};
  for (const x of parts) p[x.type] = x.value;
  const minutes = parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10);
  return { date: `${p.year}-${p.month}-${p.day}`, minutes, meal: mealPeriodAt(minutes) };
}

export function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function prettyDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// Pull a ticket ID out of whatever a scanner delivers: a full URL, "LJ-XXXXXXXX", or the bare ID.
export function parseTicketId(text) {
  if (!text) return null;
  const s = String(text).trim();
  let m = s.match(/\/t\/([A-Za-z0-9]{8})(?:[/?#]|$)/);
  if (m) return m[1].toUpperCase();
  m = s.match(/^LJ-?([A-Za-z0-9]{8})$/i);
  if (m) return m[1].toUpperCase();
  m = s.match(/^([A-Za-z0-9]{8})$/);
  if (m) return m[1].toUpperCase();
  return null;
}

/*
  decide(): what should happen when this ticket is scanned at this station right now?
    ents:     [{id, meal, location, date, qty, used}]  (everything on the ticket)
    location: the dining room the station is set to
    meal:     meal the station forces, or null for "auto" (use the clock)
    today:    'YYYY-MM-DD'    period: meal period from the clock, or null
  Statuses:
    valid       -> redeem one
    needs_count -> several left; staff choose how many
    wrong_room  -> right meal, other dining room; options[] let staff override
    choose      -> not this meal period / no period; options[] let staff pick
    already_used, no_match
*/
export function decide({ ents, location, meal, today, period }) {
  const view = ents.filter(e => e.date === today).map(e => ({ ...e, remaining: e.qty - e.used }));
  if (!view.length) {
    const next = ents.filter(e => e.date > today).sort((a, b) => a.date.localeCompare(b.date))[0];
    return {
      status: 'no_match', today: view,
      message: next ? `No meals today. Next meal: ${prettyDate(next.date)}` : 'No meals on this ticket for today.',
    };
  }
  const avail = view.filter(e => e.remaining > 0);
  const want = meal || period;
  if (!want) {
    if (!avail.length) return { status: 'already_used', today: view, message: "All of today's meals are used." };
    return { status: 'choose', today: view, options: avail, message: 'Pick the meal to redeem' };
  }
  const cand = view.filter(e => e.meal === want);
  if (!cand.length) {
    if (!avail.length) return { status: 'already_used', today: view, message: "All of today's meals are used." };
    return { status: 'choose', today: view, options: avail, message: `No ${want} on this ticket today` };
  }
  const here = cand.find(e => (e.location === location || e.location === 'Any') && e.remaining > 0);
  if (here) {
    return { status: here.remaining > 1 ? 'needs_count' : 'valid', today: view, ent: here, max: here.remaining };
  }
  const elsewhere = cand.filter(e => e.remaining > 0);
  if (elsewhere.length) {
    return {
      status: 'wrong_room', today: view, options: elsewhere,
      message: `${want} is for ${elsewhere[0].location}, not ${location}`,
    };
  }
  return { status: 'already_used', today: view, ent: cand[0], message: `${want} already used` };
}

// Does redeeming this ent at this station count as an override?
export function isOverride(ent, location, meal, period) {
  const want = meal || period;
  const roomOk = ent.location === 'Any' || ent.location === location;
  const mealOk = !want || ent.meal === want;
  return !(roomOk && mealOk);
}
