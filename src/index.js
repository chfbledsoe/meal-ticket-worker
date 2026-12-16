import { DurableObject } from 'cloudflare:workers';
import { decide, nowNY, addDays, isOverride, MEALS, LOCATIONS, MEAL_ORDER } from '../public/decide.js';

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, no I, O, 0, 1
const rid = (n) => {
  const b = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const x of b) s += ALPHA[x % 32]; // 32 divides 256: no bias
  return s;
};
const fail = (error) => ({ error });
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T12:00:00Z'));
const MEAL_SQL = `CASE e.meal WHEN 'Breakfast' THEN 1 WHEN 'Lunch' THEN 2 WHEN 'Dinner' THEN 3 ELSE 4 END`;
const UNDO_WINDOW_MS = 5 * 60 * 1000;
const MAX_TICKETS_PER_GROUP = 2000;

/* ------------------------------------------------------------------ */
/* Durable Object: one SQLite database, single-threaded = no races.    */
/* ------------------------------------------------------------------ */
export class TicketStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS groups(
          id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'individual', headcount INTEGER NOT NULL DEFAULT 0,
          claim_enabled INTEGER NOT NULL DEFAULT 1, contact_name TEXT, contact_email TEXT,
          notes TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS entitlements(
          id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL,
          meal TEXT NOT NULL, location TEXT NOT NULL, date TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1);
        CREATE INDEX IF NOT EXISTS ent_group ON entitlements(group_id);
        CREATE TABLE IF NOT EXISTS tickets(
          id TEXT PRIMARY KEY, group_id TEXT NOT NULL, seq INTEGER NOT NULL,
          name TEXT, email TEXT, claimed_at INTEGER, claim_token TEXT);
        CREATE INDEX IF NOT EXISTS tk_group ON tickets(group_id, seq);
        CREATE TABLE IF NOT EXISTS redemptions(
          id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, ent_id INTEGER NOT NULL,
          qty INTEGER NOT NULL, station TEXT, override INTEGER NOT NULL DEFAULT 0,
          at INTEGER NOT NULL, role TEXT, client_key TEXT UNIQUE,
          undone_at INTEGER, conflict INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS rd_ticket ON redemptions(ticket_id, ent_id);
        CREATE INDEX IF NOT EXISTS rd_ent ON redemptions(ent_id);
        CREATE TABLE IF NOT EXISTS gate(kind TEXT NOT NULL, ip TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS gate_idx ON gate(kind, ip, at);
      `);
    });
  }

  all(q, ...a) { return [...this.sql.exec(q, ...a)]; }
  one(q, ...a) { return this.all(q, ...a)[0] || null; }
  run(q, ...a) { return this.sql.exec(q, ...a); }

  /* ---------- login throttle ---------- */
  gate(ip, ok) {
    const now = Date.now(), win = now - 10 * 60 * 1000;
    this.run('DELETE FROM gate WHERE at < ?', win);
    if (ok) { this.run("DELETE FROM gate WHERE kind='auth' AND ip=?", ip); return { blocked: false }; }
    const n = this.one("SELECT COUNT(*) c FROM gate WHERE kind='auth' AND ip=?", ip).c;
    if (n >= 10) return { blocked: true };
    this.run("INSERT INTO gate(kind,ip,at) VALUES('auth',?,?)", ip, now);
    return { blocked: false };
  }
  gateCheck(ip) {
    const win = Date.now() - 10 * 60 * 1000;
    return { blocked: this.one("SELECT COUNT(*) c FROM gate WHERE kind='auth' AND ip=? AND at>=?", ip, win).c >= 10 };
  }

  /* ---------- helpers ---------- */
  entsFor(ticket) {
    return this.all(
      `SELECT e.id, e.meal, e.location, e.date, e.qty,
         COALESCE((SELECT SUM(r.qty) FROM redemptions r WHERE r.ticket_id=? AND r.ent_id=e.id AND r.undone_at IS NULL),0) AS used
       FROM entitlements e WHERE e.group_id=? ORDER BY e.date, ${MEAL_SQL}, e.location`,
      ticket.id, ticket.group_id);
  }
  tview(t) {
    const g = this.one('SELECT id, name, kind FROM groups WHERE id=?', t.group_id);
    const total = this.one('SELECT COUNT(*) c FROM tickets WHERE group_id=?', t.group_id).c;
    return { id: t.id, name: t.name || '', email: t.email || '', seq: t.seq, total, claimed: !!t.claimed_at, group: g };
  }
  ticket(id) { return this.one('SELECT * FROM tickets WHERE id=?', id); }
  newTicketId() {
    for (let i = 0; i < 10; i++) { const id = rid(8); if (!this.ticket(id)) return id; }
    throw new Error('id generation failed');
  }
  validMeals(rows, perPersonMultiplier) {
    if (!Array.isArray(rows)) return fail('Meals must be a list');
    if (rows.length > 400) return fail('Too many meal rows (max 400)');
    const out = [], seen = new Set();
    for (const r of rows) {
      const date = str(r.date, 10), meal = str(r.meal, 20), location = str(r.location, 30);
      const per = Math.round(Number(r.qty ?? 1));
      if (!isDate(date)) return fail(`Bad date: ${date}`);
      if (!MEALS.includes(meal)) return fail(`Bad meal: ${meal}`);
      if (!LOCATIONS.includes(location) && location !== 'Any') return fail(`Bad dining room: ${location}`);
      if (!(per >= 1 && per <= 50)) return fail('Meals per person must be 1-50');
      const key = `${date}|${meal}|${location}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ date, meal, location, qty: per * perPersonMultiplier });
    }
    return { rows: out };
  }
  cleanRoster(roster) {
    if (!Array.isArray(roster)) return [];
    return roster.slice(0, MAX_TICKETS_PER_GROUP).map(r => ({ name: str(r?.name, 80), email: str(r?.email, 120).toLowerCase() }));
  }
  insertTickets(groupId, count, roster) {
    let seq = this.one('SELECT COALESCE(MAX(seq),0) m FROM tickets WHERE group_id=?', groupId).m;
    const made = [];
    for (let i = 0; i < count; i++) {
      const id = this.newTicketId();
      const r = roster[i] || {};
      seq += 1;
      this.run('INSERT INTO tickets(id,group_id,seq,name,email,claimed_at) VALUES(?,?,?,?,?,?)',
        id, groupId, seq, r.name || null, r.email || null, r.name ? Date.now() : null);
      made.push(id);
    }
    return made;
  }

  /* ---------- groups (manager) ---------- */
  createGroup(g) {
    const name = str(g?.name, 100);
    if (!name) return fail('Group name is required');
    const kind = g.kind === 'shared' ? 'shared' : 'individual';
    const roster = this.cleanRoster(g.roster);
    let headcount = Math.round(Number(g.headcount) || 0);
    if (kind === 'individual') headcount = Math.max(headcount, roster.length);
    if (!(headcount >= 1 && headcount <= 5000)) return fail('Enter how many guests (1-5000)');
    if (kind === 'individual' && headcount > MAX_TICKETS_PER_GROUP) return fail(`Individual tickets are limited to ${MAX_TICKETS_PER_GROUP} per group`);
    const m = this.validMeals(g.meals || [], kind === 'shared' ? headcount : 1);
    if (m.error) return m;
    if (!m.rows.length) return fail('Add at least one meal');
    return this.ctx.storage.transactionSync(() => {
      const id = rid(10);
      let code;
      do { code = rid(8); } while (this.one('SELECT 1 FROM groups WHERE code=?', code));
      this.run(`INSERT INTO groups(id,code,name,kind,headcount,claim_enabled,contact_name,contact_email,notes,created_at)
                VALUES(?,?,?,?,?,1,?,?,?,?)`, id, code, name, kind, headcount,
        str(g.contact_name, 80), str(g.contact_email, 120), str(g.notes, 500), Date.now());
      for (const r of m.rows) this.run('INSERT INTO entitlements(group_id,meal,location,date,qty) VALUES(?,?,?,?,?)', id, r.meal, r.location, r.date, r.qty);
      this.insertTickets(id, kind === 'shared' ? 1 : headcount, kind === 'shared' ? [] : roster);
      return this.groupDetail(id);
    });
  }

  listGroups() {
    const groups = this.all(`
      SELECT g.id, g.code, g.name, g.kind, g.headcount, g.claim_enabled, g.contact_name, g.created_at,
        (SELECT COUNT(*) FROM tickets t WHERE t.group_id=g.id) tickets,
        (SELECT COUNT(*) FROM tickets t WHERE t.group_id=g.id AND t.claimed_at IS NOT NULL) claimed,
        (SELECT MIN(date) FROM entitlements e WHERE e.group_id=g.id) first_date,
        (SELECT MAX(date) FROM entitlements e WHERE e.group_id=g.id) last_date,
        (SELECT COALESCE(SUM(e.qty),0) FROM entitlements e WHERE e.group_id=g.id) per_ticket_meals,
        (SELECT COALESCE(SUM(r.qty),0) FROM redemptions r JOIN tickets t ON t.id=r.ticket_id WHERE t.group_id=g.id AND r.undone_at IS NULL) served
      FROM groups g ORDER BY g.created_at DESC`);
    return { groups: groups.map(g => ({ ...g, purchased: g.per_ticket_meals * g.tickets })) };
  }

  groupDetail(id) {
    const g = this.one('SELECT * FROM groups WHERE id=?', id);
    if (!g) return fail('Group not found');
    const meals = this.all(
      `SELECT e.id, e.meal, e.location, e.date, e.qty,
         (SELECT COALESCE(SUM(r.qty),0) FROM redemptions r WHERE r.ent_id=e.id AND r.undone_at IS NULL) served
       FROM entitlements e WHERE e.group_id=? ORDER BY e.date, ${MEAL_SQL}, e.location`, id);
    const tickets = this.all(
      `SELECT t.id, t.seq, t.name, t.email, t.claimed_at,
         (SELECT COALESCE(SUM(r.qty),0) FROM redemptions r WHERE r.ticket_id=t.id AND r.undone_at IS NULL) used
       FROM tickets t WHERE t.group_id=? ORDER BY t.seq`, id);
    const hasRedemptions = this.one(
      'SELECT 1 x FROM redemptions r JOIN tickets t ON t.id=r.ticket_id WHERE t.group_id=? LIMIT 1', id) ? true : false;
    return { group: g, meals, tickets, hasRedemptions };
  }

  updateGroup(id, f) {
    const g = this.one('SELECT * FROM groups WHERE id=?', id);
    if (!g) return fail('Group not found');
    const name = f.name !== undefined ? str(f.name, 100) : g.name;
    if (!name) return fail('Group name is required');
    this.run(`UPDATE groups SET name=?, contact_name=?, contact_email=?, notes=?, claim_enabled=? WHERE id=?`,
      name,
      f.contact_name !== undefined ? str(f.contact_name, 80) : g.contact_name,
      f.contact_email !== undefined ? str(f.contact_email, 120) : g.contact_email,
      f.notes !== undefined ? str(f.notes, 500) : g.notes,
      f.claim_enabled !== undefined ? (f.claim_enabled ? 1 : 0) : g.claim_enabled, id);
    if (g.kind === 'shared' && f.headcount !== undefined) {
      const h = Math.round(Number(f.headcount));
      if (!(h >= 1 && h <= 5000)) return fail('Headcount must be 1-5000');
      this.run('UPDATE groups SET headcount=? WHERE id=?', h, id);
      this.run('UPDATE entitlements SET qty=? WHERE group_id=?', h, id);
    }
    return this.groupDetail(id);
  }

  deleteGroup(id) {
    const d = this.groupDetail(id);
    if (d.error) return d;
    if (d.hasRedemptions) return fail('This group has served meals, so it can\'t be deleted. Turn off claiming instead.');
    this.ctx.storage.transactionSync(() => {
      this.run('DELETE FROM tickets WHERE group_id=?', id);
      this.run('DELETE FROM entitlements WHERE group_id=?', id);
      this.run('DELETE FROM groups WHERE id=?', id);
    });
    return { ok: true };
  }

  addTickets(groupId, body) {
    const g = this.one('SELECT * FROM groups WHERE id=?', groupId);
    if (!g) return fail('Group not found');
    if (g.kind === 'shared') return fail('Shared-ticket groups use one ticket');
    const roster = this.cleanRoster(body.roster);
    const count = Math.max(Math.round(Number(body.count) || 0), roster.length);
    const have = this.one('SELECT COUNT(*) c FROM tickets WHERE group_id=?', groupId).c;
    if (count < 1) return fail('Enter how many tickets to add');
    if (have + count > MAX_TICKETS_PER_GROUP) return fail(`Limit is ${MAX_TICKETS_PER_GROUP} tickets per group`);
    this.ctx.storage.transactionSync(() => {
      this.insertTickets(groupId, count, roster);
      this.run('UPDATE groups SET headcount=? WHERE id=?', have + count, groupId);
    });
    return this.groupDetail(groupId);
  }

  addMeals(groupId, body) {
    const g = this.one('SELECT * FROM groups WHERE id=?', groupId);
    if (!g) return fail('Group not found');
    const m = this.validMeals(body.meals || [], g.kind === 'shared' ? g.headcount : 1);
    if (m.error) return m;
    this.ctx.storage.transactionSync(() => {
      for (const r of m.rows) {
        if (this.one('SELECT 1 FROM entitlements WHERE group_id=? AND date=? AND meal=? AND location=?', groupId, r.date, r.meal, r.location)) continue;
        this.run('INSERT INTO entitlements(group_id,meal,location,date,qty) VALUES(?,?,?,?,?)', groupId, r.meal, r.location, r.date, r.qty);
      }
    });
    return this.groupDetail(groupId);
  }

  updateMeal(entId, f) {
    const e = this.one('SELECT e.*, g.kind, g.headcount FROM entitlements e JOIN groups g ON g.id=e.group_id WHERE e.id=?', entId);
    if (!e) return fail('Meal not found');
    const location = f.location !== undefined ? str(f.location, 30) : e.location;
    if (!LOCATIONS.includes(location) && location !== 'Any') return fail('Bad dining room');
    let qty = e.qty;
    if (f.qty !== undefined) {
      const per = Math.round(Number(f.qty));
      if (!(per >= 1 && per <= 50)) return fail('Meals per person must be 1-50');
      qty = per * (e.kind === 'shared' ? e.headcount : 1);
    }
    this.run('UPDATE entitlements SET location=?, qty=? WHERE id=?', location, qty, entId);
    return this.groupDetail(e.group_id);
  }

  deleteMeal(entId) {
    const e = this.one('SELECT * FROM entitlements WHERE id=?', entId);
    if (!e) return fail('Meal not found');
    if (this.one('SELECT 1 x FROM redemptions WHERE ent_id=? AND undone_at IS NULL LIMIT 1', entId))
      return fail('That meal has already been served to someone, so it can\'t be removed.');
    this.run('DELETE FROM redemptions WHERE ent_id=?', entId);
    this.run('DELETE FROM entitlements WHERE id=?', entId);
    return this.groupDetail(e.group_id);
  }

  updateTicket(id, f) {
    const t = this.ticket(id);
    if (!t) return fail('Ticket not found');
    this.run('UPDATE tickets SET name=?, email=? WHERE id=?',
      f.name !== undefined ? str(f.name, 80) || null : t.name,
      f.email !== undefined ? str(f.email, 120).toLowerCase() || null : t.email, id);
    return this.groupDetail(t.group_id);
  }

  unclaim(id) {
    const t = this.ticket(id);
    if (!t) return fail('Ticket not found');
    this.run('UPDATE tickets SET claimed_at=NULL, claim_token=NULL, name=NULL WHERE id=?', id);
    return this.groupDetail(t.group_id);
  }

  /* ---------- guests (public) ---------- */
  publicGroup(code) {
    const g = this.one('SELECT * FROM groups WHERE code=?', code);
    if (!g) return fail('This link isn\'t valid. Please check with your group leader.');
    const unclaimed = this.one('SELECT COUNT(*) c FROM tickets WHERE group_id=? AND claimed_at IS NULL', g.id).c;
    let shared = null;
    if (g.kind === 'shared') shared = this.one('SELECT id FROM tickets WHERE group_id=? ORDER BY seq LIMIT 1', g.id)?.id;
    return { group: { name: g.name, kind: g.kind, claim_enabled: !!g.claim_enabled }, unclaimed, ticketId: shared };
  }

  claim(code, name, token) {
    const g = this.one('SELECT * FROM groups WHERE code=?', code);
    if (!g) return fail('This link isn\'t valid. Please check with your group leader.');
    if (g.kind === 'shared') return { ticketId: this.one('SELECT id FROM tickets WHERE group_id=? ORDER BY seq LIMIT 1', g.id).id };
    token = str(token, 64);
    if (token.length < 16) return fail('Please reload the page and try again.');
    const mine = this.one('SELECT id FROM tickets WHERE group_id=? AND claim_token=?', g.id, token);
    if (mine) {
      if (name) this.run('UPDATE tickets SET name=? WHERE id=?', str(name, 80), mine.id);
      return { ticketId: mine.id };
    }
    if (!g.claim_enabled) return fail('Ticket claiming is closed for this group. Please see your group leader or the front desk.');
    const row = this.one(
      `UPDATE tickets SET claimed_at=?, claim_token=?, name=COALESCE(NULLIF(?, ''), name)
       WHERE id=(SELECT id FROM tickets WHERE group_id=? AND claimed_at IS NULL ORDER BY seq LIMIT 1)
       RETURNING id`, Date.now(), token, str(name, 80), g.id);
    if (!row) return fail('All tickets for this group have been claimed. Please see your group leader or the front desk.');
    return { ticketId: row.id };
  }

  publicTicket(id) {
    const t = this.ticket(id);
    if (!t) return fail('Ticket not found');
    const g = this.one('SELECT name, kind FROM groups WHERE id=?', t.group_id);
    return {
      ticket: { id: t.id, name: t.name || '', seq: t.seq, group: g.name, kind: g.kind },
      meals: this.entsFor(t), today: nowNY().date,
    };
  }

  /* ---------- station ---------- */
  scan({ id, location, meal, auto, client_key, role }) {
    const t = this.ticket(id);
    if (!t) return { status: 'not_found', message: 'Ticket not recognised' };
    const n = nowNY();
    const ents = this.entsFor(t);
    const d = decide({ ents, location, meal: meal || null, today: n.date, period: n.meal });
    const out = { ...d, ticket: this.tview(t), period: n.meal };
    if (d.status === 'valid' && auto) {
      const r = this.redeemTx({ ticket_id: id, ent_id: d.ent.id, qty: 1, station: { location, meal }, role, client_key });
      if (r.ok) {
        out.status = 'redeemed';
        out.redemption_id = r.id;
        out.ent = { ...d.ent, used: d.ent.used + 1, remaining: d.ent.remaining - 1 };
        out.today = out.today.map(e => e.id === d.ent.id ? { ...e, used: e.used + 1, remaining: e.remaining - 1 } : e);
        return out;
      }
      out.status = 'already_used';
      out.message = `${d.ent.meal} already used`;
    }
    if (out.status === 'already_used') {
      const last = this.one(
        `SELECT r.at, r.station FROM redemptions r WHERE r.ticket_id=? AND r.undone_at IS NULL ORDER BY r.at DESC LIMIT 1`, id);
      if (last) out.lastUse = last;
    }
    return out;
  }

  redeemTx({ ticket_id, ent_id, qty, station, role, client_key, at, offline }) {
    return this.ctx.storage.transactionSync(() => {
      if (client_key) {
        const ex = this.one('SELECT id, conflict FROM redemptions WHERE client_key=?', client_key);
        if (ex) return { ok: true, id: ex.id, dup: true, conflict: !!ex.conflict };
      }
      const ent = this.one(
        'SELECT e.* FROM entitlements e JOIN tickets t ON t.group_id=e.group_id WHERE e.id=? AND t.id=?', ent_id, ticket_id);
      if (!ent) return { ok: false, error: 'That meal is not on this ticket' };
      qty = Math.round(Number(qty) || 1);
      if (qty < 1 || qty > 5000) return { ok: false, error: 'Bad quantity' };
      const used = this.one(
        'SELECT COALESCE(SUM(qty),0) u FROM redemptions WHERE ticket_id=? AND ent_id=? AND undone_at IS NULL', ticket_id, ent_id).u;
      const remaining = ent.qty - used;
      let conflict = 0;
      if (remaining < qty) {
        if (!offline) return { ok: false, status: 'already_used', remaining, error: remaining > 0 ? `Only ${remaining} left` : 'Already used' };
        conflict = 1; // the guest was already served while this station was offline; record it truthfully
      }
      const now = Date.now();
      const when = offline && at && at < now + 5 * 60000 && at > now - 72 * 3600000 ? Math.round(at) : now;
      const loc = station?.location || null;
      const n = nowNY(new Date(when));
      const override = isOverride(ent, loc, station?.meal || null, n.meal) ? 1 : 0;
      const row = this.one(
        `INSERT INTO redemptions(ticket_id,ent_id,qty,station,override,at,role,client_key,conflict)
         VALUES(?,?,?,?,?,?,?,?,?) RETURNING id`,
        ticket_id, ent_id, qty, loc, override, when, role || null, client_key || null, conflict);
      return { ok: true, id: row.id, remaining: remaining - qty, conflict: !!conflict, override: !!override };
    });
  }

  redeem(b) { return this.redeemTx({ ...b }); }

  undo(id, role) {
    const r = this.one('SELECT * FROM redemptions WHERE id=?', id);
    if (!r) return fail('Not found');
    if (r.undone_at) return { ok: true };
    if (role !== 'manager' && Date.now() - r.at > UNDO_WINDOW_MS) return fail('Too late to undo here. Ask a manager.');
    this.run('UPDATE redemptions SET undone_at=? WHERE id=?', Date.now(), id);
    return { ok: true };
  }

  search(q) {
    q = str(q, 60);
    if (q.length < 2) return { results: [] };
    const like = '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
    const rows = this.all(
      `SELECT t.* FROM tickets t JOIN groups g ON g.id=t.group_id
       WHERE t.name LIKE ? ESCAPE '\\' OR t.email LIKE ? ESCAPE '\\' OR t.id LIKE ? ESCAPE '\\' OR g.name LIKE ? ESCAPE '\\'
       ORDER BY (t.name IS NULL), t.name LIMIT 15`, like, like, like, like);
    const n = nowNY();
    return {
      results: rows.map(t => ({
        ticket: this.tview(t),
        today: this.entsFor(t).filter(e => e.date === n.date).map(e => ({ ...e, remaining: e.qty - e.used })),
      })), period: n.meal,
    };
  }

  roster() {
    const n = nowNY();
    const last = addDays(n.date, 2);
    const rows = this.all(
      `SELECT t.id, t.name, t.seq, g.name gname, g.kind gkind, e.id eid, e.meal, e.location, e.date, e.qty,
         COALESCE((SELECT SUM(r.qty) FROM redemptions r WHERE r.ticket_id=t.id AND r.ent_id=e.id AND r.undone_at IS NULL),0) used
       FROM tickets t JOIN groups g ON g.id=t.group_id JOIN entitlements e ON e.group_id=t.group_id
       WHERE e.date BETWEEN ? AND ? ORDER BY t.id`, n.date, last);
    const map = new Map();
    for (const r of rows) {
      let t = map.get(r.id);
      if (!t) { t = { id: r.id, n: r.name || '', s: r.seq, g: r.gname, k: r.gkind, e: [] }; map.set(r.id, t); }
      t.e.push([r.eid, r.meal, r.location, r.date, r.qty, r.used]);
    }
    return { asOf: Date.now(), today: n.date, tickets: [...map.values()] };
  }

  sync(items, role) {
    const results = [];
    for (const it of (Array.isArray(items) ? items : []).slice(0, 500)) {
      const r = this.redeemTx({
        ticket_id: str(it.ticket_id, 12), ent_id: Number(it.ent_id), qty: it.qty,
        station: { location: str(it.location, 30), meal: str(it.meal, 20) || null },
        role, client_key: str(it.client_key, 64), at: Number(it.at), offline: true,
      });
      results.push({ client_key: it.client_key, ok: !!r.ok, conflict: !!r.conflict, error: r.error });
    }
    return { results };
  }

  /* ---------- reporting (manager) ---------- */
  dashboard() {
    const rows = this.all(`
      SELECT e.id ent_id, e.date, e.meal, e.location, e.qty, g.id gid, g.name gname, g.kind,
        (SELECT COUNT(*) FROM tickets t WHERE t.group_id=g.id) tickets,
        (SELECT COALESCE(SUM(r.qty),0) FROM redemptions r WHERE r.ent_id=e.id AND r.undone_at IS NULL) served,
        (SELECT COUNT(*) FROM redemptions r WHERE r.ent_id=e.id AND r.undone_at IS NULL AND r.conflict=1) conflicts,
        (SELECT COUNT(*) FROM redemptions r WHERE r.ent_id=e.id AND r.undone_at IS NULL AND r.override=1) overrides
      FROM entitlements e JOIN groups g ON g.id=e.group_id ORDER BY e.date, ${MEAL_SQL}, e.location, g.name`);
    return { rows: rows.map(r => ({ ...r, purchased: r.qty * r.tickets })), today: nowNY().date };
  }

  activity(limit) {
    limit = Math.min(Math.max(Math.round(Number(limit) || 50), 1), 500);
    return {
      items: this.all(
        `SELECT r.id, r.at, r.qty, r.station, r.override, r.conflict, r.undone_at, r.role,
           t.id ticket_id, t.name, t.seq, g.name gname, e.meal, e.location ent_loc, e.date
         FROM redemptions r JOIN tickets t ON t.id=r.ticket_id JOIN groups g ON g.id=t.group_id
         JOIN entitlements e ON e.id=r.ent_id ORDER BY r.id DESC LIMIT ?`, limit),
    };
  }

  exportAll() {
    return {
      items: this.all(
        `SELECT r.id, r.at, r.qty, r.station, r.override, r.conflict, r.undone_at,
           t.id ticket_id, t.name, t.seq, g.name gname, e.meal, e.location ent_loc, e.date
         FROM redemptions r JOIN tickets t ON t.id=r.ticket_id JOIN groups g ON g.id=t.group_id
         JOIN entitlements e ON e.id=r.ent_id ORDER BY r.at`),
    };
  }
}

/* ------------------------------------------------------------------ */
/* Worker: routing, roles, JSON helpers                                */
/* ------------------------------------------------------------------ */
const J = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const errResp = (e) => J({ error: e.error || e.message || 'Error' }, 400);

async function digest(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
async function pinEquals(a, b) {
  if (!a || !b) return false;
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

async function roleFor(req, env, stub, ip) {
  if (!env.STATION_PIN || !env.MANAGER_PIN) return { configured: false };
  const pin = (req.headers.get('x-staff-pin') || '').trim();
  if (!pin) return { configured: true, role: null };
  if ((await stub.gateCheck(ip)).blocked) return { configured: true, role: null, blocked: true };
  let role = null;
  if (await pinEquals(pin, env.MANAGER_PIN)) role = 'manager';
  else if (await pinEquals(pin, env.STATION_PIN)) role = 'station';
  const g = await stub.gate(ip, !!role);
  if (!role && g.blocked) return { configured: true, role: null, blocked: true };
  return { configured: true, role };
}

async function body(req) {
  const len = Number(req.headers.get('content-length') || 0);
  if (len > 1_500_000) throw new Error('Request too large');
  try { return await req.json(); } catch { return {}; }
}

function withHeaders(resp) {
  const r = new Response(resp.body, resp);
  r.headers.set('Permissions-Policy', 'camera=(self)');
  r.headers.set('X-Content-Type-Options', 'nosniff');
  r.headers.set('Referrer-Policy', 'no-referrer');
  return r;
}

async function api(req, env, url) {
  const stub = env.STORE.get(env.STORE.idFromName('main'));
  const path = url.pathname;
  const method = req.method;
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  let m;

  // ---- public (guests) ----
  if ((m = path.match(/^\/api\/public\/claim\/([A-Za-z0-9]{6,12})$/))) {
    const code = m[1].toUpperCase();
    if (method === 'GET') { const r = await stub.publicGroup(code); return r.error ? J(r, 404) : J(r); }
    if (method === 'POST') {
      const b = await body(req);
      const r = await stub.claim(code, b.name, b.token);
      return r.error ? J(r, 400) : J(r);
    }
  }
  if ((m = path.match(/^\/api\/public\/ticket\/([A-Za-z0-9]{8})$/)) && method === 'GET') {
    const r = await stub.publicTicket(m[1].toUpperCase());
    return r.error ? J(r, 404) : J(r);
  }

  // ---- auth ----
  const auth = await roleFor(req, env, stub, ip);
  if (path === '/api/me') {
        if (!auth.configured) return J({ configured: false, role: null, station: !!env.STATION_PIN, manager: !!env.MANAGER_PIN });
    return J({ configured: true, role: auth.role, blocked: !!auth.blocked });
  }
  if (!auth.configured) return J({ error: 'Staff PINs have not been set up yet. See the setup instructions.' }, 503);
  if (auth.blocked) return J({ error: 'Too many wrong PINs. Wait 10 minutes and try again.' }, 429);
  if (path === '/api/login' && method === 'POST') {
    return auth.role ? J({ role: auth.role }) : J({ error: 'Wrong PIN' }, 401);
  }
  const role = auth.role;
  if (!role) return J({ error: 'Not signed in' }, 401);
  const mgr = role === 'manager';
  const need = () => J({ error: 'Manager PIN required' }, 403);

  // ---- station + manager ----
  if (method === 'POST' && path === '/api/scan') {
    const b = await body(req);
    return J(await stub.scan({
      id: String(b.id || '').toUpperCase().slice(0, 12), location: str(b.location, 30), meal: str(b.meal, 20) || null,
      auto: !!b.auto, client_key: str(b.client_key, 64) || null, role,
    }));
  }
  if (method === 'POST' && path === '/api/redeem') {
    const b = await body(req);
    const r = await stub.redeem({
      ticket_id: str(b.ticket_id, 12).toUpperCase(), ent_id: Number(b.ent_id), qty: b.qty,
      station: { location: str(b.location, 30), meal: str(b.meal, 20) || null },
      role, client_key: str(b.client_key, 64) || null,
    });
    return r.ok ? J(r) : J(r, 409);
  }
  if (method === 'POST' && path === '/api/undo') {
    const b = await body(req);
    const r = await stub.undo(Number(b.id), role);
    return r.error ? errResp(r) : J(r);
  }
  if (method === 'POST' && path === '/api/search') return J(await stub.search((await body(req)).q));
  if (method === 'GET' && path === '/api/roster') return J(await stub.roster());
  if (method === 'POST' && path === '/api/sync') return J(await stub.sync((await body(req)).items, role));

  // ---- manager only ----
  if (!path.startsWith('/api/')) return J({ error: 'Not found' }, 404);
  if (method === 'GET' && path === '/api/groups') return mgr ? J(await stub.listGroups()) : need();
  if (method === 'POST' && path === '/api/groups') {
    if (!mgr) return need();
    const r = await stub.createGroup(await body(req));
    return r.error ? errResp(r) : J(r);
  }
  if ((m = path.match(/^\/api\/groups\/([A-Za-z0-9]{10})(\/tickets|\/meals)?$/))) {
    if (!mgr) return need();
    const id = m[1], sub = m[2];
    let r;
    if (!sub && method === 'GET') r = await stub.groupDetail(id);
    else if (!sub && method === 'PATCH') r = await stub.updateGroup(id, await body(req));
    else if (!sub && method === 'DELETE') r = await stub.deleteGroup(id);
    else if (sub === '/tickets' && method === 'POST') r = await stub.addTickets(id, await body(req));
    else if (sub === '/meals' && method === 'POST') r = await stub.addMeals(id, await body(req));
    else return J({ error: 'Not found' }, 404);
    return r.error ? errResp(r) : J(r);
  }
  if ((m = path.match(/^\/api\/meals\/(\d{1,9})$/))) {
    if (!mgr) return need();
    const r = method === 'PATCH' ? await stub.updateMeal(Number(m[1]), await body(req))
      : method === 'DELETE' ? await stub.deleteMeal(Number(m[1])) : { error: 'Not found' };
    return r.error ? errResp(r) : J(r);
  }
  if ((m = path.match(/^\/api\/tickets\/([A-Za-z0-9]{8})(\/unclaim)?$/))) {
    if (!mgr) return need();
    const id = m[1].toUpperCase();
    const r = m[2] && method === 'POST' ? await stub.unclaim(id)
      : !m[2] && method === 'PATCH' ? await stub.updateTicket(id, await body(req)) : { error: 'Not found' };
    return r.error ? errResp(r) : J(r);
  }
  if (method === 'GET' && path === '/api/dashboard') return mgr ? J(await stub.dashboard()) : need();
  if (method === 'GET' && path === '/api/activity') return mgr ? J(await stub.activity(url.searchParams.get('limit'))) : need();
  if (method === 'GET' && path === '/api/export') return mgr ? J(await stub.exportAll()) : need();
  return J({ error: 'Not found' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (/^\/(g|t)\/[A-Za-z0-9]{6,12}\/?$/.test(url.pathname)) {
        const r = await env.ASSETS.fetch(new Request(new URL('/claim', url), { method: 'GET', headers: req.headers }));
        return withHeaders(r);
      }
      return withHeaders(await env.ASSETS.fetch(req));
    } catch (e) {
      return J({ error: 'Server error: ' + (e && e.message ? e.message : String(e)) }, 500);
    }
  },
};
