import { decide, nowNY, parseTicketId, prettyDate, addDays, LOCATIONS, MEALS } from '/decide.js';

/* ============================== helpers ============================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const shortRoom = (r) => r === 'Any' ? 'Any room' : r.replace(' Dining', '');
const fmtTime = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const fmtStamp = (ms) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const origin = location.origin;

function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
function openModal(html) { $('#modalContent').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); $('#modalContent').innerHTML = ''; }
$('#modalClose').onclick = closeModal;
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

function qrSvg(text) {
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount(), m = 3;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  const s = n + m * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" shape-rendering="crispEdges"><rect width="${s}" height="${s}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
const ticketUrl = (id) => `${origin}/t/${id}`;
const groupUrl = (code) => `${origin}/g/${code}`;

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formulas
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function downloadCsv(name, rows) {
  const blob = new Blob(['﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
async function copyText(text, okMsg = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(okMsg); } catch { toast('Copy failed. Select and copy manually.'); }
    ta.remove();
  }
}

/* ============================== state & api ============================== */
const state = {
  pin: ls.get('lj_pin', ''), role: null,
  settings: Object.assign({ location: LOCATIONS[0], meal: '', auto: true, sound: true, hw: false, sens: 'fast' }, ls.get('lj_settings', {})),
  roster: null, rosterById: new Map(), outbox: ls.get('lj_outbox', []),
  recent: [], last: null, online: true,
};

function setNet(on) {
  state.online = on;
  const p = $('#netPill');
  p.className = 'pill ' + (on ? 'ok' : 'off');
  const q = state.outbox.length;
  p.textContent = on ? (q ? `Syncing ${q}…` : 'Online') : `Offline${q ? ' · ' + q + ' saved' : ''}`;
}

async function api(method, path, body, timeout = 9000) {
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), timeout);
  let r;
  try {
    r = await fetch(path, { method, headers: { 'content-type': 'application/json', 'x-staff-pin': state.pin || '' }, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
  } catch {
    setNet(false);
    const e = new Error('offline'); e.offline = true; throw e;
  } finally { clearTimeout(to); }
  setNet(true);
  let j = {}; try { j = await r.json(); } catch { /* not json */ }
  if (r.status === 401 && state.pin && path !== '/api/login') { signOut('Your session ended. Please sign in again.'); }
  if (!r.ok) { const e = new Error(j.error || `Error ${r.status}`); e.status = r.status; e.data = j; throw e; }
  return j;
}

/* ============================== sign in ============================== */
function show(id) { for (const v of ['loginView', 'setupView', 'appView']) $('#' + v).classList.toggle('hidden', v !== id); }

async function boot() {
  try {
    const me = await api('GET', '/api/me');
    if (!me.configured) { show('setupView'); return; }
    if (me.role) return enter(me.role);
    show('loginView');
    if (me.blocked) $('#loginMsg').textContent = 'Too many wrong PINs. Wait 10 minutes and try again.';
  } catch (e) {
    if (e.offline && state.pin && ls.get('lj_role')) return enter(ls.get('lj_role')); // offline restart
    show('loginView'); $('#loginMsg').textContent = e.offline ? 'No connection. Connect once to sign in.' : e.message;
  }
}
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const pin = $('#pinInput').value.trim(); if (!pin) return;
  state.pin = pin; $('#loginMsg').textContent = '';
  try {
    const r = await api('POST', '/api/login', {});
    ls.set('lj_pin', pin); ls.set('lj_role', r.role); $('#pinInput').value = '';
    enter(r.role);
  } catch (err) { state.pin = ''; $('#loginMsg').textContent = err.message; }
};
function signOut(msg) {
  stopCam(); ls.del('lj_pin'); ls.del('lj_role'); state.pin = ''; state.role = null;
  $('#roleBadge').classList.add('hidden'); $('#logoutBtn').classList.add('hidden');
  show('loginView'); $('#loginMsg').textContent = msg || '';
}
$('#logoutBtn').onclick = () => signOut();

function enter(role) {
  state.role = role;
  const b = $('#roleBadge'); b.textContent = role === 'manager' ? 'Manager' : 'Station'; b.classList.remove('hidden');
  $('#logoutBtn').classList.remove('hidden');
  $$('.mgr').forEach(el => el.classList.toggle('hidden', role !== 'manager'));
  show('appView'); setTab('scan'); setNet(state.online);
  loadRoster(); flushOutbox();
}

/* ============================== tabs ============================== */
let dashTimer = null;
function setTab(name) {
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === name));
  $$('.tabpane').forEach(p => p.classList.toggle('hidden', p.id !== 'tab-' + name));
  if (name !== 'scan') stopCam();
  clearInterval(dashTimer);
  if (name === 'groups') showGroupsList();
  if (name === 'dash') { loadDash(); dashTimer = setInterval(() => { if (!document.hidden) loadDash(true); }, 20000); }
  if (name === 'scan') { hwFocus(); if (state.pin) loadRoster(); }
}
$$('.tab').forEach(t => t.onclick = () => setTab(t.dataset.tab));

/* ============================== station settings ============================== */
const stRoom = $('#stRoom'), stMeal = $('#stMeal');
stRoom.innerHTML = LOCATIONS.map(l => `<option>${esc(l)}</option>`).join('');
stMeal.innerHTML = `<option value="">Automatic (by time)</option>` + MEALS.map(m => `<option>${esc(m)}</option>`).join('');
function applySettings() {
  const s = state.settings;
  stRoom.value = s.location; stMeal.value = s.meal;
  $('#optAuto').checked = s.auto; $('#optSound').checked = s.sound; $('#optHw').checked = s.hw; $('#optSens').value = s.sens;
  $('#hwInput').inputMode = s.hw ? 'none' : 'text';
  const n = nowNY();
  $('#stNote').textContent = s.meal ? `Serving ${s.meal} in ${s.location}.` :
    `Automatic: it is ${n.meal ? n.meal.toLowerCase() + ' time' : 'between meal times'} right now.`;
}
function saveSettings() {
  Object.assign(state.settings, { location: stRoom.value, meal: stMeal.value, auto: $('#optAuto').checked, sound: $('#optSound').checked, hw: $('#optHw').checked, sens: $('#optSens').value });
  ls.set('lj_settings', state.settings); applySettings();
}
['stRoom', 'stMeal', 'optAuto', 'optSound', 'optHw', 'optSens'].forEach(id => $('#' + id).addEventListener('change', saveSettings));
applySettings(); setInterval(applySettings, 60000);

/* ============================== sound ============================== */
let actx;
function beep(kind) {
  if (!state.settings.sound) return;
  try {
    if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 80 : [120, 60, 120]);
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const tones = kind === 'ok' ? [[880, 0, .12]] : kind === 'warn' ? [[520, 0, .14]] : [[220, 0, .18], [180, .22, .2]];
    for (const [f, at, dur] of tones) {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = f; o.type = 'sine'; g.gain.value = .18;
      o.connect(g); g.connect(actx.destination); o.start(actx.currentTime + at); o.stop(actx.currentTime + at + dur);
    }
  } catch { /* audio unavailable */ }
}

/* ============================== offline roster + outbox ============================== */
function indexRoster() {
  state.rosterById = new Map((state.roster?.tickets || []).map(t => [t.id, t]));
}
async function loadRoster() {
  if (!state.roster) { state.roster = ls.get('lj_roster', null); indexRoster(); }
  try {
    const r = await api('GET', '/api/roster');
    // keep any not-yet-synced local redemptions reflected in the fresh copy
    state.roster = r; indexRoster();
    for (const o of state.outbox) applyUsed(o.ticket_id, o.ent_id, o.qty);
    ls.set('lj_roster', r);
  } catch { /* offline: keep cached copy */ }
}
setInterval(() => { if (state.role && !document.hidden) { loadRoster(); flushOutbox(); } }, 5 * 60 * 1000);
function applyUsed(ticketId, entId, qty) {
  const t = state.rosterById.get(ticketId); if (!t) return;
  const e = t.e.find(x => x[0] === entId); if (e) e[5] += qty;
}
function saveOutbox() { ls.set('lj_outbox', state.outbox); setNet(state.online); }
function queueRedeem(item) {
  state.outbox.push(item); applyUsed(item.ticket_id, item.ent_id, item.qty);
  saveOutbox(); ls.set('lj_roster', state.roster);
}
let flushing = false;
async function flushOutbox() {
  if (flushing || !state.outbox.length || !state.pin) return;
  flushing = true;
  try {
    const batch = state.outbox.slice(0, 200);
    const r = await api('POST', '/api/sync', { items: batch });
    const done = new Set(r.results.filter(x => x.ok).map(x => x.client_key));
    state.outbox = state.outbox.filter(o => !done.has(o.client_key));
    saveOutbox();
    const conflicts = r.results.filter(x => x.conflict).length;
    toast(`Synced ${done.size} saved scan${done.size === 1 ? '' : 's'}` + (conflicts ? `. ${conflicts} guest(s) had already been served elsewhere (flagged for managers).` : ''), conflicts ? 7000 : 3000);
    loadRoster();
    if (state.outbox.length) setTimeout(flushOutbox, 500);
  } catch { /* still offline */ } finally { flushing = false; }
}
window.addEventListener('online', () => { flushOutbox(); loadRoster(); });
window.addEventListener('offline', () => setNet(false));

/* ============================== scanning ============================== */
function station() { return { location: state.settings.location, meal: state.settings.meal || null }; }

const R = $('#result');
function chipsHtml(list) {
  if (!list?.length) return '';
  return '<div class="chips">' + list.map(e => `<span class="chip ${e.remaining <= 0 ? 'done' : ''}">${esc(e.meal)} · ${esc(shortRoom(e.location))}${e.qty > 1 ? ` ${e.used}/${e.qty}` : ''}</span>`).join('') + '</div>';
}
function who(t) {
  if (!t) return '';
  const num = t.group?.kind === 'individual' && t.seq ? ` · #${t.seq}${t.total ? ' of ' + t.total : ''}` : '';
  return `<div class="r-detail"><b>${esc(t.name || 'Guest')}</b> · ${esc(t.group?.name || '')}${num}</div>`;
}
function paint(cls, icon, title, sub, extra = '') {
  R.className = 'result ' + cls;
  R.innerHTML = `<div class="r-icon">${icon}</div><div class="r-title">${esc(title)}</div>${sub ? `<div class="r-sub">${esc(sub)}</div>` : ''}${extra}`;
}
function pushRecent(name, text, cls) {
  state.recent.unshift({ t: Date.now(), name, text, cls }); state.recent = state.recent.slice(0, 10);
  $('#recent').innerHTML = state.recent.map(r => `<div class="list-item"><div class="li-head"><span class="li-name">${esc(r.name || 'Guest')}</span><span class="tag ${r.cls}">${esc(r.text)}</span></div><div class="muted small">${fmtTime(r.t)}</div></div>`).join('');
}
function undoButton() { return `<div class="row" style="justify-content:center"><button class="btn sm" id="undoBtn">Undo</button></div>`; }
function wireUndo() {
  const b = $('#undoBtn'); if (!b) return;
  b.onclick = async () => {
    const l = state.last; if (!l) return;
    b.disabled = true;
    try {
      if (l.redemptionId) await api('POST', '/api/undo', { id: l.redemptionId });
      else if (l.clientKey) {
        const i = state.outbox.findIndex(o => o.client_key === l.clientKey);
        if (i >= 0) { const [o] = state.outbox.splice(i, 1); applyUsed(o.ticket_id, o.ent_id, -o.qty); saveOutbox(); ls.set('lj_roster', state.roster); }
        else throw new Error('Already synced. Ask a manager to undo it.');
      }
      state.last = null; paint('idle', '↩️', 'Undone', 'That meal is available again'); toast('Undone');
    } catch (e) { b.disabled = false; toast(e.message, 5000); }
  };
}

function showOutcome(res) {
  const t = res.ticket, offTag = res.offline ? ' (saved offline)' : '';
  const room = (e) => `${e.meal} · ${e.location === 'Any' ? 'any room' : e.location}`;
  switch (res.status) {
    case 'redeemed': {
      const e = res.ent; const left = e.remaining;
      paint('ok', '✅', 'OK to serve', room(e) + offTag, who(t) + (res.conflict ? '<div class="r-detail"><b>Note:</b> this meal was already used earlier.</div>' : '') + (left > 0 ? `<div class="r-detail">${left} left on this ticket</div>` : '') + chipsHtml(res.today) + undoButton());
      wireUndo(); beep('ok'); pushRecent(t?.name, e.meal + ' ✓', 'ok'); break;
    }
    case 'valid': {
      const e = res.ent;
      paint('ok', '🟢', 'Valid', room(e), who(t) + chipsHtml(res.today) + `<div class="row" style="justify-content:center"><button class="btn primary big" id="goBtn">Serve 1 · ${esc(e.meal)}</button></div>`);
      $('#goBtn').onclick = () => doRedeem(t, e, 1, res.today); beep('warn'); break;
    }
    case 'needs_count': {
      const e = res.ent; let n = 1; const max = res.max;
      paint('info', '👥', 'How many guests?', `${room(e)} · ${max} left`, who(t) + chipsHtml(res.today) +
        `<div class="stepper"><button id="nm">−</button><output id="nv">1</output><button id="np">+</button></div>
         <div class="row" style="justify-content:center"><button class="btn sm" id="n5">+5</button><button class="btn sm" id="nall">All ${max}</button></div>
         <div class="row" style="justify-content:center"><button class="btn primary big" id="goBtn">Serve 1</button></div>`);
      const upd = () => { $('#nv').textContent = n; $('#goBtn').textContent = `Serve ${n}`; };
      $('#nm').onclick = () => { n = Math.max(1, n - 1); upd(); };
      $('#np').onclick = () => { n = Math.min(max, n + 1); upd(); };
      $('#n5').onclick = () => { n = Math.min(max, n + 5); upd(); };
      $('#nall').onclick = () => { n = max; upd(); };
      $('#goBtn').onclick = () => doRedeem(t, e, n, res.today);
      beep('warn'); break;
    }
    case 'wrong_room': case 'choose': {
      const opts = res.options || [];
      paint('warn', '⚠️', res.status === 'wrong_room' ? 'Different dining room' : 'Check the meal', res.message,
        who(t) + chipsHtml(res.today) + `<div class="opt-list">` + opts.map((e, i) => `<button class="btn" data-i="${i}">Serve anyway: ${esc(room(e))}${e.remaining > 1 ? ` (${e.remaining} left)` : ''}</button>`).join('') + `</div>`);
      $$('#result [data-i]').forEach(b => b.onclick = () => pickEnt(t, opts[+b.dataset.i], res.today));
      beep('warn'); pushRecent(t?.name, 'Check', 'warn'); break;
    }
    case 'already_used': {
      const l = res.lastUse ? `Last used ${fmtStamp(res.lastUse.at)}${res.lastUse.station ? ' at ' + res.lastUse.station : ''}` : '';
      paint('bad', '⛔', 'ALREADY USED', res.message, who(t) + (l ? `<div class="r-detail">${esc(l)}</div>` : '') + chipsHtml(res.today));
      beep('bad'); pushRecent(t?.name, 'Used', 'bad'); break;
    }
    case 'no_match':
      paint('bad', '🚫', 'No meal today', res.message, who(t) + chipsHtml(res.today)); beep('bad'); pushRecent(t?.name, 'No meal', 'bad'); break;
    default:
      paint('bad', '❓', 'Ticket not recognised', res.message || 'Not a valid meal ticket', ''); beep('bad'); pushRecent('Unknown', 'Invalid', 'bad');
  }
  hwFocus();
}

async function handleCode(text) {
  const id = parseTicketId(text);
  if (!id) { showOutcome({ status: 'not_found', message: 'That QR code is not a meal ticket' }); return; }
  const { location: loc, meal } = station(), auto = state.settings.auto;
  const clientKey = uuid();
  try {
    const res = await api('POST', '/api/scan', { id, location: loc, meal, auto, client_key: clientKey });
    if (res.status === 'redeemed') { state.last = { redemptionId: res.redemption_id }; if (state.roster) applyUsed(id, res.ent.id, 1); }
    showOutcome(res);
    if (state.outbox.length) flushOutbox();
  } catch (e) {
    if (!e.offline) { paint('bad', '⚠️', 'Something went wrong', e.message); return; }
    showOutcome(offlineScan(id, auto, loc, meal, clientKey));
  }
}

function offlineScan(id, auto, loc, meal, clientKey) {
  const t = state.rosterById.get(id);
  if (!t) return { status: 'not_found', message: 'No connection, and this ticket is not in the saved list. Try again when online.' };
  const n = nowNY();
  const ents = t.e.map(a => ({ id: a[0], meal: a[1], location: a[2], date: a[3], qty: a[4], used: a[5] }));
  const d = decide({ ents, location: loc, meal, today: n.date, period: n.meal });
  const ticket = { id, name: t.n, seq: t.s, group: { name: t.g, kind: t.k } };
  const out = { ...d, ticket, offline: true };
  if (d.status === 'valid' && auto) {
    queueRedeem({ client_key: clientKey, ticket_id: id, ent_id: d.ent.id, qty: 1, location: loc, meal: meal || '', at: Date.now() });
    state.last = { clientKey };
    out.status = 'redeemed';
    out.ent = { ...d.ent, used: d.ent.used + 1, remaining: d.ent.remaining - 1 };
    out.today = d.today.map(e => e.id === d.ent.id ? { ...e, used: e.used + 1, remaining: e.remaining - 1 } : e);
  }
  return out;
}

async function pickEnt(ticket, ent, todayList) {
  if (ent.remaining > 1) return showOutcome({ status: 'needs_count', ticket, ent, max: ent.remaining, today: todayList || [ent] });
  doRedeem(ticket, ent, 1, todayList);
}

async function doRedeem(ticket, ent, qty, todayList) {
  const { location: loc, meal } = station();
  const clientKey = uuid();
  const bump = (list) => (list || [ent]).map(e => e.id === ent.id ? { ...e, used: e.used + qty, remaining: e.remaining - qty } : e);
  try {
    const r = await api('POST', '/api/redeem', { ticket_id: ticket.id, ent_id: ent.id, qty, location: loc, meal, client_key: clientKey });
    state.last = { redemptionId: r.id }; if (state.roster) applyUsed(ticket.id, ent.id, qty);
    showOutcome({ status: 'redeemed', ticket, ent: { ...ent, used: ent.used + qty, remaining: ent.remaining - qty }, today: bump(todayList), conflict: r.conflict });
    if (r.override) toast('Recorded as an override (different room or meal).');
  } catch (e) {
    if (e.offline) {
      queueRedeem({ client_key: clientKey, ticket_id: ticket.id, ent_id: ent.id, qty, location: loc, meal: meal || '', at: Date.now() });
      state.last = { clientKey };
      return showOutcome({ status: 'redeemed', offline: true, ticket, ent: { ...ent, used: ent.used + qty, remaining: ent.remaining - qty }, today: bump(todayList) });
    }
    if (e.status === 409) return showOutcome({ status: 'already_used', ticket, message: e.data.error || 'Already used', today: todayList });
    paint('bad', '⚠️', 'Could not redeem', e.message);
  }
}

/* ---- handheld scanner / typed code ---- */
const hw = $('#hwInput');
function hwFocus() { if (state.settings.hw && !$('#tab-scan').classList.contains('hidden') && !document.activeElement?.matches?.('input,select,textarea')) hw.focus(); }
$('#hwForm').onsubmit = (e) => { e.preventDefault(); const v = hw.value.trim(); hw.value = ''; if (v) handleCode(v); hwFocus(); };
$('#tab-scan').addEventListener('click', (e) => { if (!e.target.closest('input,select,textarea,button,summary,label')) hwFocus(); });
$('#optHw').addEventListener('change', () => { if (state.settings.hw) hw.focus(); });

/* ---- camera ---- */
let stream = null, scanning = false, raf = 0, lastTick = 0, busy = false, lastText = '', lastTextAt = 0, detector = null, wake = null;
const video = $('#video'), canvas = document.createElement('canvas'), cctx = canvas.getContext('2d', { willReadFrequently: true });
async function startCam() {
  $('#camMsg').textContent = '';
  if (!navigator.mediaDevices?.getUserMedia) { $('#camMsg').textContent = 'This browser cannot use the camera here. Use a handheld scanner or type the ticket code below.'; return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    video.srcObject = stream; await video.play();
  } catch (e) {
    stream = null;
    $('#camMsg').textContent = e.name === 'NotAllowedError' ? 'Camera blocked. Tap the lock icon in the address bar, allow Camera for this site, then try again.' :
      e.name === 'NotFoundError' ? 'No camera found on this device.' : `Camera error: ${e.message}`;
    return;
  }
  $('#camBox').classList.remove('hidden'); $('#camBtn').textContent = 'Stop camera';
  const track = stream.getVideoTracks()[0];
  try { if (track.getCapabilities?.().torch) $('#torchBtn').classList.remove('hidden'); } catch { /* ignore */ }
  try { if (window.BarcodeDetector) detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
  try { wake = await navigator.wakeLock?.request('screen'); } catch { wake = null; }
  scanning = true; loop();
}
function stopCam() {
  scanning = false; cancelAnimationFrame(raf);
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; video.srcObject = null;
  try { wake?.release(); } catch { /* ignore */ } wake = null;
  $('#camBox').classList.add('hidden'); $('#torchBtn').classList.add('hidden'); $('#camBtn').textContent = 'Start camera';
}
$('#camBtn').onclick = () => stream ? stopCam() : startCam();
let torchOn = false;
$('#torchBtn').onclick = async () => {
  try { torchOn = !torchOn; await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: torchOn }] }); } catch { torchOn = false; }
};
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden && stream && !wake) { try { wake = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ } }
});
function loop() {
  if (!scanning) return;
  const now = performance.now();
  const gap = state.settings.sens === 'fast' ? 110 : 220;
  if (!busy && now - lastTick >= gap && video.readyState >= 2) { lastTick = now; tick(); }
  raf = requestAnimationFrame(loop);
}
async function tick() {
  busy = true;
  try {
    let text = null;
    if (detector) {
      try { const f = await detector.detect(video); if (f.length) text = f[0].rawValue; } catch { detector = null; }
    }
    if (!text && !detector) {
      const thorough = state.settings.sens === 'thorough';
      const maxW = thorough ? 1280 : 640;
      const scale = Math.min(1, maxW / video.videoWidth);
      const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
      if (w && h) {
        canvas.width = w; canvas.height = h; cctx.drawImage(video, 0, 0, w, h);
        const img = cctx.getImageData(0, 0, w, h);
        const code = jsQR(img.data, w, h, { inversionAttempts: thorough ? 'attemptBoth' : 'dontInvert' });
        if (code) text = code.data;
      }
    }
    if (text) {
      const now = Date.now();
      if (text === lastText && now - lastTextAt < 4000) { lastTextAt = now; return; } // same ticket still in view
      lastText = text; lastTextAt = now;
      await handleCode(text);
    }
  } finally { busy = false; }
}

/* ---- name search ---- */
let sTimer = 0, sSeq = 0;
$('#searchInput').addEventListener('input', (e) => {
  clearTimeout(sTimer); const q = e.target.value.trim();
  if (q.length < 2) { $('#searchResults').innerHTML = ''; return; }
  sTimer = setTimeout(() => runSearch(q), 280);
});
async function runSearch(q) {
  const my = ++sSeq; let results;
  try { results = (await api('POST', '/api/search', { q })).results; }
  catch (e) {
    if (!e.offline) { $('#searchResults').innerHTML = `<p class="msg">${esc(e.message)}</p>`; return; }
    const n = nowNY(), ql = q.toLowerCase();
    results = (state.roster?.tickets || []).filter(t => (t.n + ' ' + t.g + ' ' + t.id).toLowerCase().includes(ql)).slice(0, 15).map(t => ({
      ticket: { id: t.id, name: t.n, seq: t.s, group: { name: t.g, kind: t.k } },
      today: t.e.filter(a => a[3] === n.date).map(a => ({ id: a[0], meal: a[1], location: a[2], date: a[3], qty: a[4], used: a[5], remaining: a[4] - a[5] })),
    }));
  }
  if (my !== sSeq) return;
  const box = $('#searchResults');
  if (!results.length) { box.innerHTML = '<p class="muted">No matches.</p>'; return; }
  box.innerHTML = results.map((r, i) => `<div class="list-item"><div class="li-head"><span class="li-name">${esc(r.ticket.name || 'Unclaimed ticket')}</span><span class="muted small">${esc(r.ticket.group.name)}${r.ticket.group.kind === 'individual' ? ' · #' + r.ticket.seq : ''} · ${esc(r.ticket.id)}</span></div>
    <div class="row">${r.today.length ? r.today.map((e, j) => `<button class="btn sm" data-r="${i}" data-e="${j}" ${e.remaining <= 0 ? 'disabled' : ''}>${esc(e.meal)} · ${esc(shortRoom(e.location))}${e.remaining <= 0 ? ' (used)' : e.qty > 1 ? ` (${e.remaining} left)` : ''}</button>`).join('') : '<span class="muted small">No meals today</span>'}</div></div>`).join('');
  $$('[data-r]', box).forEach(b => b.onclick = () => { const r = results[+b.dataset.r]; pickEnt(r.ticket, r.today[+b.dataset.e], r.today); window.scrollTo({ top: 0, behavior: 'smooth' }); });
}

/* ============================== groups (manager) ============================== */
const groupsList = $('#groupsList'), groupForm = $('#groupForm'), groupDetail = $('#groupDetail');
function mealSummary(meals) {
  const by = new Map();
  for (const m of meals) { if (!by.has(m.date)) by.set(m.date, []); by.get(m.date).push(m); }
  return [...by.entries()].map(([d, ms]) => `${prettyDate(d)}: ` + ms.map(m => `${m.meal} (${shortRoom(m.location)}${m.qty > 1 ? ', ×' + m.qty : ''})`).join(', '));
}

async function showGroupsList() {
  groupForm.classList.add('hidden'); groupDetail.classList.add('hidden'); groupsList.classList.remove('hidden');
  groupsList.innerHTML = '<div class="card muted">Loading…</div>';
  try {
    const { groups } = await api('GET', '/api/groups');
    groupsList.innerHTML = `<div class="row" style="margin:0 0 12px"><button class="btn primary big" id="newGroup">+ New group</button></div>` +
      (groups.length ? groups.map(g => {
        const pct = g.purchased ? Math.min(100, Math.round(g.served / g.purchased * 100)) : 0;
        return `<div class="card" data-g="${esc(g.id)}" style="cursor:pointer"><div class="li-head"><span class="li-name">${esc(g.name)}</span>
          <span class="muted small">${g.first_date ? prettyDate(g.first_date) + (g.last_date !== g.first_date ? ' – ' + prettyDate(g.last_date) : '') : ''}</span></div>
          <div class="row" style="margin-top:6px"><span class="tag">${g.kind === 'shared' ? 'Shared ticket · ' + g.headcount + ' guests' : g.claimed + ' of ' + g.tickets + ' claimed'}</span>
          <span class="tag ${g.claim_enabled ? '' : 'warn'}">${g.claim_enabled ? 'Link open' : 'Link closed'}</span></div>
          <div class="muted small" style="margin-top:6px">${g.served} of ${g.purchased} meals served</div><div class="bar"><i style="width:${pct}%"></i></div></div>`;
      }).join('') : '<div class="card muted">No groups yet. Create one to generate tickets.</div>');
    $('#newGroup').onclick = showGroupForm;
    $$('[data-g]', groupsList).forEach(c => c.onclick = () => openGroup(c.dataset.g));
  } catch (e) { groupsList.innerHTML = `<div class="card"><p class="msg">${esc(e.message)}</p></div>`; }
}

/* meal planner widget: date range x meals x room -> editable rows */
function planner(root, { startDate } = {}) {
  let rows = [];
  const today = nowNY().date;
  root.innerHTML = `<div class="grid2"><label>First day<input type="date" class="p-from" value="${startDate || today}"></label><label>Last day<input type="date" class="p-to" value="${startDate || today}"></label></div>
    <div class="checks">${['Breakfast', 'Lunch', 'Dinner', 'Reception'].map(m => `<label class="chk" style="flex-wrap:wrap"><input type="checkbox" data-m="${m}" ${m !== 'Reception' ? 'checked' : ''}> ${m}
      <select data-r="${m}" style="width:auto;margin:0 0 0 8px;padding:6px">${[...LOCATIONS, 'Any'].map(l => `<option>${l}</option>`).join('')}</select></label>`).join('')}</div>
    <div class="row"><label style="margin:0">Meals per person<input type="number" class="p-qty" min="1" max="20" value="1" style="width:90px"></label><button type="button" class="btn p-gen" style="align-self:flex-end">Add these meals</button></div>
    <p class="msg p-msg"></p><div class="tablewrap"><table class="planner-rows"></table></div>`;
  const render = () => {
    $('.planner-rows', root).innerHTML = rows.length ? `<tr><th>Date</th><th>Meal</th><th>Dining room</th><th>Each</th><th></th></tr>` + rows.map((r, i) =>
      `<tr><td>${esc(prettyDate(r.date))}</td><td>${esc(r.meal)}</td><td><select data-i="${i}" class="rr">${[...LOCATIONS, 'Any'].map(l => `<option ${l === r.location ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
      <td><input type="number" min="1" max="20" value="${r.qty}" data-i="${i}" class="rq" style="width:64px"></td><td><button type="button" class="btn sm danger" data-d="${i}">✕</button></td></tr>`).join('') : '<tr><td class="muted">No meals added yet.</td></tr>';
    $$('.rr', root).forEach(s => s.onchange = () => { rows[+s.dataset.i].location = s.value; });
    $$('.rq', root).forEach(s => s.onchange = () => { rows[+s.dataset.i].qty = Math.max(1, Math.min(20, +s.value || 1)); });
    $$('[data-d]', root).forEach(b => b.onclick = () => { rows.splice(+b.dataset.d, 1); render(); });
  };
  $('.p-gen', root).onclick = () => {
    const from = $('.p-from', root).value, to = $('.p-to', root).value, msg = $('.p-msg', root);
    msg.textContent = '';
    if (!from || !to || to < from) { msg.textContent = 'Pick a first and last day (last day can\'t be before the first).'; return; }
    const meals = $$('[data-m]', root).filter(c => c.checked).map(c => c.dataset.m);
    if (!meals.length) { msg.textContent = 'Tick at least one meal.'; return; }
    const qty = Math.max(1, Math.min(20, +$('.p-qty', root).value || 1));
    let d = from, n = 0;
    while (d <= to && n++ < 60) {
      for (const m of meals) {
        const loc = $(`[data-r="${m}"]`, root).value;
        if (!rows.some(r => r.date === d && r.meal === m && r.location === loc)) rows.push({ date: d, meal: m, location: loc, qty });
      }
      d = addDays(d, 1);
    }
    const order = { Breakfast: 1, Lunch: 2, Dinner: 3, Reception: 4 };
    rows.sort((a, b) => a.date.localeCompare(b.date) || order[a.meal] - order[b.meal]); render();
  };
  render();
  return { rows: () => rows, reset: () => { rows = []; render(); } };
}

function parseRoster(text) {
  return String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
    const parts = l.split(/[,\t;]/).map(s => s.trim());
    if (parts.length === 1) return parts[0].includes('@') ? { name: '', email: parts[0] } : { name: parts[0], email: '' };
    const emailIdx = parts.findIndex(p => p.includes('@'));
    return emailIdx === 0 ? { name: parts[1] || '', email: parts[0] } : { name: parts[0], email: emailIdx > 0 ? parts[emailIdx] : '' };
  });
}

function showGroupForm() {
  groupsList.classList.add('hidden'); groupDetail.classList.add('hidden'); groupForm.classList.remove('hidden');
  groupForm.innerHTML = `<button class="btn back" id="gfBack">← Back to groups</button>
  <div class="card"><h2>New group</h2>
    <label>Group name<input id="gfName" maxlength="100" placeholder="e.g. Smith Family Reunion"></label>
    <div class="grid2"><label>Contact name<input id="gfCName" maxlength="80"></label><label>Contact email<input id="gfCEmail" type="email" maxlength="120"></label></div>
    <label>Notes (staff only)<input id="gfNotes" maxlength="500"></label>
    <h3>How will guests get in?</h3>
    <label class="chk"><input type="radio" name="gfKind" value="individual" checked> One ticket per guest (each guest gets their own QR code)</label>
    <label class="chk"><input type="radio" name="gfKind" value="shared"> One shared QR for the whole group (staff count heads at the door)</label>
    <label>Number of guests<input id="gfCount" type="number" min="1" max="5000" inputmode="numeric" placeholder="e.g. 200"></label>
  </div>
  <div class="card"><h2>Meals purchased</h2><div id="gfPlanner"></div></div>
  <div class="card" id="gfRosterCard"><h2>Guest list (optional)</h2><p class="muted small">Skip this to let guests claim tickets from a link. Or paste one per line, as "Name, email", to pre-assign tickets.</p><textarea id="gfRoster" placeholder="Jane Smith, jane@example.com"></textarea></div>
  <p id="gfMsg" class="msg"></p><button class="btn primary big" id="gfSave" style="width:100%">Create group &amp; tickets</button>`;
  const pl = planner($('#gfPlanner'));
  $('#gfBack').onclick = showGroupsList;
  $$('[name=gfKind]').forEach(r => r.onchange = () => $('#gfRosterCard').classList.toggle('hidden', r.value === 'shared' && r.checked));
  $('#gfSave').onclick = async () => {
    const btn = $('#gfSave'), msg = $('#gfMsg'); msg.textContent = '';
    const kind = $('[name=gfKind]:checked').value, roster = kind === 'individual' ? parseRoster($('#gfRoster').value) : [];
    const body = { name: $('#gfName').value, kind, headcount: +$('#gfCount').value || roster.length, contact_name: $('#gfCName').value, contact_email: $('#gfCEmail').value, notes: $('#gfNotes').value, meals: pl.rows(), roster };
    if (!body.name.trim()) { msg.textContent = 'Please enter a group name.'; return; }
    if (!body.headcount) { msg.textContent = 'Please enter the number of guests.'; return; }
    if (!body.meals.length) { msg.textContent = 'Add the meals this group purchased (pick days and tap "Add these meals").'; return; }
    btn.disabled = true; btn.textContent = 'Creating…';
    try { const d = await api('POST', '/api/groups', body, 30000); toast('Group created'); renderGroup(d); }
    catch (e) { msg.textContent = e.message; btn.disabled = false; btn.textContent = 'Create group & tickets'; }
  };
}

async function openGroup(id) {
  groupsList.classList.add('hidden'); groupForm.classList.add('hidden'); groupDetail.classList.remove('hidden');
  groupDetail.innerHTML = '<div class="card muted">Loading…</div>';
  try { renderGroup(await api('GET', '/api/groups/' + id)); }
  catch (e) { groupDetail.innerHTML = `<div class="card"><p class="msg">${esc(e.message)}</p></div>`; }
}

function leaderMessage(g, meals) {
  return `Hello! Here is the meal ticket link for ${g.name}.\n\nPlease forward this message to everyone in your group. Each guest opens the link on their phone, taps "Get my meal ticket", and shows the QR code at the dining room. Please share it only within your group: there is one ticket per guest.\n\n${groupUrl(g.code)}\n\nMeals included:\n${mealSummary(meals).join('\n')}\n\nQuestions? Contact Lake Junaluska Food & Beverage.`;
}

function renderGroup(d) {
  groupsList.classList.add('hidden'); groupForm.classList.add('hidden'); groupDetail.classList.remove('hidden');
  const g = d.group, shared = g.kind === 'shared', link = groupUrl(g.code);
  const claimed = d.tickets.filter(t => t.claimed_at).length;
  const perPerson = (m) => shared ? Math.round(m.qty / g.headcount) : m.qty;
  groupDetail.innerHTML = `
  <button class="btn back" id="gdBack">← All groups</button>
  <div class="card"><div class="li-head"><h1 style="margin:0">${esc(g.name)}</h1><span class="tag">${shared ? 'Shared ticket · ' + g.headcount + ' guests' : d.tickets.length + ' tickets · ' + claimed + ' claimed'}</span></div>
    <p class="muted small" style="margin:6px 0 0">${esc(g.contact_name || '')} ${g.contact_email ? '· ' + esc(g.contact_email) : ''} ${g.notes ? '· ' + esc(g.notes) : ''}</p></div>

  <div class="card"><h2>Send tickets to guests</h2>
    <p class="muted small" style="margin-top:0">${shared ? 'Everyone in this group shows the same QR code; staff enter how many guests are eating. You can also share this link so guests can show it on their phones.' : 'Send this one link to the group leader. They forward it to their whole list, and each guest taps once to get their own personal ticket.'}</p>
    <div class="linkbox"><input readonly value="${esc(link)}" id="gdLink" aria-label="Group link"><button class="btn" id="gdCopy">Copy</button></div>
    <div class="row"><button class="btn primary" id="gdShare">Share…</button><button class="btn" id="gdMsg">Copy message for group leader</button><button class="btn" id="gdFlyer">Print QR flyer</button></div>
    ${shared ? '' : `<label class="chk" style="margin-top:8px"><input type="checkbox" id="gdOpen" ${g.claim_enabled ? 'checked' : ''}> Link is open for claiming tickets</label>`}</div>

  <div class="card"><h2>Print or export</h2><div class="row">
    <button class="btn" id="gdPrint">Print ${shared ? 'shared ticket' : 'all tickets'}</button>
    ${shared ? '' : '<button class="btn" id="gdPrintU">Print unclaimed only</button><button class="btn" id="gdCsv">Mail-merge CSV</button>'}
    <button class="btn" id="gdCsvServed">Served report (CSV)</button></div>
    <p class="muted small">The mail-merge CSV (name, email, personal ticket link) works with Outlook or Word mail merge if you want to email every guest their own ticket.</p></div>

  <div class="card"><h2>Meals</h2><div class="tablewrap"><table><tr><th>Date</th><th>Meal</th><th>Dining room</th><th>${shared ? 'Per person' : 'Per ticket'}</th><th class="num">Served</th><th></th></tr>
    ${d.meals.map(m => `<tr><td>${esc(prettyDate(m.date))}</td><td>${esc(m.meal)}</td><td><select data-me="${m.id}">${[...LOCATIONS, 'Any'].map(l => `<option ${l === m.location ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
      <td><input type="number" min="1" max="50" value="${perPerson(m)}" data-mq="${m.id}" style="width:64px"></td><td class="num">${m.served} / ${m.qty * (shared ? 1 : d.tickets.length)}</td><td><button class="btn sm danger" data-md="${m.id}">Remove</button></td></tr>`).join('')}</table></div>
    <details><summary class="muted">Add more meals</summary><div id="gdPlanner" style="margin-top:8px"></div><button class="btn primary" id="gdAddMeals">Save added meals</button></details></div>

  ${shared ? '' : `<div class="card"><h2>Tickets</h2><div class="tablewrap"><table><tr><th>#</th><th>Guest</th><th>Status</th></tr>
    ${d.tickets.map(t => `<tr><td>${t.seq}</td><td style="white-space:normal">${esc(t.name || '')}${t.email ? `<div class="muted small">${esc(t.email)}</div>` : ''}<div class="row" style="margin-top:4px"><button class="btn sm" data-tq="${esc(t.id)}">QR</button> <button class="btn sm" data-te="${esc(t.id)}">Edit</button></div></td><td><span class="tag ${t.claimed_at ? 'ok' : ''}">${t.claimed_at ? 'Claimed' : 'Unclaimed'}</span>${t.used ? `<div class="muted small">${t.used} used</div>` : ''}</td></tr>`).join('')}</table></div>
    <details><summary class="muted">Add more tickets</summary><label>How many more<input id="gdMore" type="number" min="1" max="500" value="1"></label>
      <label>Or paste names (Name, email per line)<textarea id="gdMoreRoster"></textarea></label><button class="btn primary" id="gdAddT">Add tickets</button></details></div>`}

  <div class="card"><h2>Group details</h2><label>Name<input id="gdName" value="${esc(g.name)}"></label>
    <div class="grid2"><label>Contact name<input id="gdCN" value="${esc(g.contact_name || '')}"></label><label>Contact email<input id="gdCE" value="${esc(g.contact_email || '')}"></label></div>
    <label>Notes<input id="gdNotes" value="${esc(g.notes || '')}"></label>
    ${shared ? `<label>Headcount<input id="gdHead" type="number" min="1" value="${g.headcount}"></label>` : ''}
    <div class="row"><button class="btn primary" id="gdSave">Save details</button><button class="btn danger" id="gdDel">Delete group</button></div><p class="msg" id="gdMsgOut"></p></div>`;

  const err = (e) => toast(e.message, 5000);
  const upd = (p) => p.then(renderGroup).catch(err);
  $('#gdBack').onclick = showGroupsList;
  $('#gdCopy').onclick = () => copyText(link, 'Link copied');
  $('#gdMsg').onclick = () => copyText(leaderMessage(g, d.meals), 'Message copied. Paste it into your email.');
  $('#gdShare').onclick = () => navigator.share ? navigator.share({ title: `${g.name} meal tickets`, text: leaderMessage(g, d.meals) }).catch(() => {}) : copyText(leaderMessage(g, d.meals), 'Sharing is not available here, so the message was copied.');
  $('#gdFlyer').onclick = () => printFlyer(g, d.meals);
  if ($('#gdOpen')) $('#gdOpen').onchange = (e) => upd(api('PATCH', '/api/groups/' + g.id, { claim_enabled: e.target.checked }));
  $('#gdPrint').onclick = () => printTickets(g, d, false);
  if ($('#gdPrintU')) $('#gdPrintU').onclick = () => printTickets(g, d, true);
  if ($('#gdCsv')) $('#gdCsv').onclick = () => downloadCsv(`${g.name} - ticket links.csv`, [['Name', 'Email', 'TicketID', 'TicketLink', 'GroupName', 'GroupClaimLink'], ...d.tickets.map(t => [t.name || '', t.email || '', t.id, ticketUrl(t.id), g.name, link])]);
  $('#gdCsvServed').onclick = async () => {
    try {
      const { items } = await api('GET', '/api/export');
      const mine = items.filter(i => i.gname === g.name);
      downloadCsv(`${g.name} - served.csv`, [['Date', 'Meal', 'Entitled room', 'Served at', 'Guest', 'Ticket', 'Count', 'Time', 'Override', 'Offline conflict', 'Undone'],
        ...mine.map(i => [i.date, i.meal, i.ent_loc, i.station || '', i.name || '', i.ticket_id, i.qty, fmtStamp(i.at), i.override ? 'Yes' : '', i.conflict ? 'Yes' : '', i.undone_at ? 'Yes' : ''])]);
    } catch (e) { err(e); }
  };
  $$('[data-me]').forEach(s => s.onchange = () => upd(api('PATCH', '/api/meals/' + s.dataset.me, { location: s.value })));
  $$('[data-mq]').forEach(s => s.onchange = () => upd(api('PATCH', '/api/meals/' + s.dataset.mq, { qty: +s.value })));
  $$('[data-md]').forEach(b => b.onclick = () => { if (confirm('Remove this meal from the group?')) upd(api('DELETE', '/api/meals/' + b.dataset.md)); });
  const pl = planner($('#gdPlanner'), { startDate: d.meals[0]?.date });
  $('#gdAddMeals').onclick = () => { if (!pl.rows().length) return toast('Choose days and meals, then tap "Add these meals" first.'); upd(api('POST', `/api/groups/${g.id}/meals`, { meals: pl.rows() })); };
  $$('[data-tq]').forEach(b => b.onclick = () => showTicketModal(g, d, d.tickets.find(t => t.id === b.dataset.tq)));
  $$('[data-te]').forEach(b => b.onclick = () => editTicketModal(d.tickets.find(t => t.id === b.dataset.te), upd));
  if ($('#gdAddT')) $('#gdAddT').onclick = () => upd(api('POST', `/api/groups/${g.id}/tickets`, { count: +$('#gdMore').value || 0, roster: parseRoster($('#gdMoreRoster').value) }));
  $('#gdSave').onclick = () => {
    const body = { name: $('#gdName').value, contact_name: $('#gdCN').value, contact_email: $('#gdCE').value, notes: $('#gdNotes').value };
    if ($('#gdHead')) body.headcount = +$('#gdHead').value;
    upd(api('PATCH', '/api/groups/' + g.id, body)); toast('Saved');
  };
  $('#gdDel').onclick = async () => {
    if (!confirm(`Delete "${g.name}" and all its tickets? This cannot be undone.`)) return;
    try { await api('DELETE', '/api/groups/' + g.id); toast('Group deleted'); showGroupsList(); } catch (e) { $('#gdMsgOut').textContent = e.message; }
  };
}

function ticketMealsHtml(meals) { return mealSummary(meals).map(l => `<div>${esc(l)}</div>`).join(''); }

function showTicketModal(g, d, t) {
  const link = ticketUrl(t.id);
  const subj = `Your meal ticket for ${g.name}`;
  const body = `Hello${t.name ? ' ' + t.name : ''},\n\nHere is your personal meal ticket for ${g.name}. Open the link and show the QR code at the dining room:\n${link}`;
  openModal(`<h2>${esc(t.name || 'Ticket #' + t.seq)}</h2><div class="muted small">${esc(g.name)} · ticket ${esc(t.id)}</div><div class="qr">${qrSvg(link)}</div>
    <div class="row" style="justify-content:center"><button class="btn" id="tmCopy">Copy link</button>
    ${t.email ? `<a class="btn" href="mailto:${encodeURIComponent(t.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}" style="text-decoration:none">Email it</a>` : ''}
    <button class="btn" id="tmPrint">Print</button>
    ${g.kind === 'individual' && t.claimed_at ? '<button class="btn danger" id="tmUn">Release claim</button>' : ''}</div>`);
  $('#tmCopy').onclick = () => copyText(link, 'Link copied');
  $('#tmPrint').onclick = () => { closeModal(); printTickets(g, { ...d, tickets: [t] }, false); };
  if ($('#tmUn')) $('#tmUn').onclick = async () => {
    if (!confirm('Release this claim so another guest can take this ticket? The current holder\'s phone will stop working for new meals only if they re-claim; the QR code itself stays valid.')) return;
    try { renderGroup(await api('POST', `/api/tickets/${t.id}/unclaim`)); closeModal(); toast('Claim released'); } catch (e) { toast(e.message, 5000); }
  };
}
function editTicketModal(t, upd) {
  openModal(`<h2>Edit ticket #${t.seq}</h2><label style="text-align:left">Name<input id="etName" value="${esc(t.name || '')}" maxlength="80"></label>
    <label style="text-align:left">Email<input id="etEmail" value="${esc(t.email || '')}" maxlength="120"></label><button class="btn primary big" id="etSave" style="width:100%">Save</button>`);
  $('#etSave').onclick = () => { upd(api('PATCH', '/api/tickets/' + t.id, { name: $('#etName').value, email: $('#etEmail').value })); closeModal(); };
}

/* ---- printing ---- */
function doPrint(html) {
  const area = $('#printArea'); area.innerHTML = html;
  setTimeout(() => { window.print(); setTimeout(() => { area.innerHTML = ''; }, 1000); }, 150);
}
function printTickets(g, d, unclaimedOnly) {
  const list = d.tickets.filter(t => !unclaimedOnly || !t.claimed_at);
  if (!list.length) return toast('No tickets to print.');
  const meals = mealSummary(d.meals);
  doPrint(`<div class="pcards">${list.map(t => `<div class="pcard"><div class="pq">${qrSvg(ticketUrl(t.id))}</div><div class="pi"><div class="pn">${esc(t.name || (g.kind === 'shared' ? g.name : 'Guest'))}</div>
    <div>${esc(g.name)}${g.kind === 'shared' ? ' · shared ticket for ' + g.headcount : ' · #' + t.seq}</div><div class="pc">${esc(t.id)}</div><div style="margin-top:4px">${meals.slice(0, 8).map(esc).join('<br>')}${meals.length > 8 ? '<br>…' : ''}</div></div></div>`).join('')}</div>`);
}
function printFlyer(g, meals) {
  doPrint(`<div class="pflyer"><h1>${esc(g.name)}</h1><p><b>Get your meal ticket</b></p><div class="pfq">${qrSvg(groupUrl(g.code))}</div>
    <p>1. Scan this code with your phone camera<br>2. Tap “Get my meal ticket”<br>3. Show your ticket at the dining room</p><p class="purl">${esc(groupUrl(g.code))}</p>
    <p style="font-size:14px;color:#444">${mealSummary(meals).map(esc).join('<br>')}</p></div>`);
}

/* ============================== dashboard (manager) ============================== */
let dash = null;
const fDate = $('#fDate'), fMeal = $('#fMeal'), fRoom = $('#fRoom'), fGroup = $('#fGroup');
async function loadDash(quiet) {
  try {
    dash = await api('GET', '/api/dashboard');
    const keep = { d: fDate.value, m: fMeal.value, r: fRoom.value, g: fGroup.value };
    const dates = [...new Set(dash.rows.map(r => r.date))].sort();
    fDate.innerHTML = '<option value="">All dates</option>' + dates.map(x => `<option value="${x}">${prettyDate(x)}${x === dash.today ? ' (today)' : ''}</option>`).join('');
    fMeal.innerHTML = '<option value="">All meals</option>' + MEALS.map(m => `<option>${m}</option>`).join('');
    fRoom.innerHTML = '<option value="">All rooms</option>' + [...LOCATIONS, 'Any'].map(l => `<option>${l}</option>`).join('');
    const groups = [...new Map(dash.rows.map(r => [r.gid, r.gname])).entries()];
    fGroup.innerHTML = '<option value="">All groups</option>' + groups.map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('');
    fDate.value = quiet || keep.d ? keep.d : (dates.includes(dash.today) ? dash.today : '');
    fMeal.value = keep.m; fRoom.value = keep.r; fGroup.value = keep.g;
    renderDash();
    const a = await api('GET', '/api/activity?limit=40');
    renderActivity(a.items);
  } catch (e) { if (!quiet) $('#tiles').innerHTML = `<p class="msg">${esc(e.message)}</p>`; }
}
function dashRows() {
  return (dash?.rows || []).filter(r => (!fDate.value || r.date === fDate.value) && (!fMeal.value || r.meal === fMeal.value) &&
    (!fRoom.value || r.location === fRoom.value) && (!fGroup.value || r.gid === fGroup.value));
}
function renderDash() {
  const rows = dashRows();
  const P = rows.reduce((s, r) => s + r.purchased, 0), S = rows.reduce((s, r) => s + r.served, 0);
  $('#tiles').innerHTML = `<div class="tile"><b>${P}</b><span>Purchased</span></div><div class="tile"><b>${S}</b><span>Served</span></div><div class="tile"><b>${Math.max(0, P - S)}</b><span>Still to come</span></div>`;
  $('#dashTable').innerHTML = `<tr><th>Date</th><th>Meal</th><th>Room</th><th>Group</th><th class="num">Purchased</th><th class="num">Served</th><th class="num">Left</th><th>Flags</th></tr>` +
    (rows.map(r => `<tr><td>${esc(prettyDate(r.date))}</td><td>${esc(r.meal)}</td><td>${esc(shortRoom(r.location))}</td><td>${esc(r.gname)}</td><td class="num">${r.purchased}</td><td class="num">${r.served}</td><td class="num">${Math.max(0, r.purchased - r.served)}</td>
      <td>${r.overrides ? `<span class="tag warn">${r.overrides} override</span> ` : ''}${r.conflicts ? `<span class="tag bad">${r.conflicts} offline conflict</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No meals match these filters.</td></tr>');
}
[fDate, fMeal, fRoom, fGroup].forEach(s => s.onchange = renderDash);
$('#dashRefresh').onclick = () => loadDash(true);
$('#csvTable').onclick = () => downloadCsv('meal-summary.csv', [['Date', 'Meal', 'Room', 'Group', 'Purchased', 'Served', 'Left', 'Overrides', 'Offline conflicts'],
  ...dashRows().map(r => [r.date, r.meal, r.location, r.gname, r.purchased, r.served, Math.max(0, r.purchased - r.served), r.overrides, r.conflicts])]);
$('#csvLog').onclick = async () => {
  try {
    const { items } = await api('GET', '/api/export', null, 30000);
    downloadCsv('scan-log.csv', [['Time', 'Date of meal', 'Meal', 'Entitled room', 'Served at', 'Group', 'Guest', 'Ticket', 'Count', 'Override', 'Offline conflict', 'Undone'],
      ...items.map(i => [fmtStamp(i.at), i.date, i.meal, i.ent_loc, i.station || '', i.gname, i.name || '', i.ticket_id, i.qty, i.override ? 'Yes' : '', i.conflict ? 'Yes' : '', i.undone_at ? 'Yes' : ''])]);
  } catch (e) { toast(e.message, 5000); }
};
function renderActivity(items) {
  $('#activity').innerHTML = items.length ? items.map(i => `<div class="list-item"><div class="li-head"><span class="li-name">${esc(i.name || 'Guest')} <span class="muted small">· ${esc(i.gname)}</span></span><span class="muted small">${fmtStamp(i.at)}</span></div>
    <div class="row" style="margin-top:2px"><span class="tag">${esc(i.meal)}${i.qty > 1 ? ' ×' + i.qty : ''}</span><span class="tag">${esc(shortRoom(i.station || i.ent_loc))}</span>
    ${i.override ? '<span class="tag warn">override</span>' : ''}${i.conflict ? '<span class="tag bad">offline conflict</span>' : ''}${i.undone_at ? '<span class="tag">undone</span>' : `<button class="btn sm" data-u="${i.id}">Undo</button>`}</div></div>`).join('') : '<p class="muted">No scans yet.</p>';
  $$('[data-u]', $('#activity')).forEach(b => b.onclick = async () => {
    if (!confirm('Undo this redemption? The meal becomes available again.')) return;
    try { await api('POST', '/api/undo', { id: +b.dataset.u }); loadDash(true); toast('Undone'); } catch (e) { toast(e.message, 5000); }
  });
}

/* ============================== go ============================== */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
setNet(true);
boot();
