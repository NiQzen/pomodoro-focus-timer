'use strict';
/**
 * Pomodoro Focus Timer – Stream Deck plugin (dependency-free, Node.js).
 *
 * One Pomodoro timer shared by every key and dial: focus, short break, long break after every N focus sessions.
 *   Key (default)   press = start / pause          hold = reset this session
 *   Dial            turn = change the time (stopped: the session length, running: add / take minutes)
 *                   press = start / pause          hold = reset this session
 *                   touch = skip to the next phase touch and hold = back to the first focus session
 * The timer runs on the wall clock and is saved in the global settings, so it keeps going when Stream Deck restarts.
 * A chime (synthesised WAV, played by Windows' SoundPlayer through PowerShell) marks the end of each phase.
 */
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const LOG = path.join(os.tmpdir(), 'pomodoro-focus-timer.log');
function log(...a) {
  try {
    const st = fs.statSync(LOG);
    if (st.size > 1024 * 1024) fs.renameSync(LOG, LOG + '.old');
  } catch (_) {}
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${a.join(' ')}\n`); } catch (_) {}
}
process.on('uncaughtException', (e) => log('uncaught', (e && e.stack) || e));
process.on('unhandledRejection', (e) => log('unhandled', (e && e.stack) || e));

/* ------------------------------------------------------------------ */
/* Minimal WebSocket client for the local Stream Deck server           */
/* ------------------------------------------------------------------ */
class MiniWS {
  constructor(port, { onOpen, onMessage, onClose }) {
    this.onOpen = onOpen; this.onMessage = onMessage; this.onClose = onClose;
    this.buf = Buffer.alloc(0); this.upgraded = false; this.frags = [];
    const key = crypto.randomBytes(16).toString('base64');
    this.sock = net.connect(Number(port), '127.0.0.1');
    this.sock.setNoDelay(true);
    this.sock.on('connect', () => {
      this.sock.write(
        'GET / HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    this.sock.on('data', (d) => this._data(d));
    this.sock.on('close', () => this.onClose && this.onClose());
    this.sock.on('error', (e) => { log('socket error', e.message); });
  }
  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    if (!this.upgraded) {
      const i = this.buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = this.buf.slice(0, i).toString();
      if (!/^HTTP\/1\.1 101/.test(head)) { log('handshake failed', head); process.exit(1); }
      this.buf = this.buf.slice(i + 4);
      this.upgraded = true;
      this.onOpen && this.onOpen();
    }
    this._frames();
  }
  _frames() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      let mask = null;
      if (masked) { if (b.length < off + 4) return; mask = b.slice(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      const payload = Buffer.from(b.slice(off, off + len));
      this.buf = b.slice(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (op === 0x8) { this.sock.end(); return; }
      if (op === 0x9) { this._send(0xA, payload); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x2) this.frags = [];
      this.frags.push(payload);
      if (fin) {
        const text = Buffer.concat(this.frags).toString('utf8');
        this.frags = [];
        try { this.onMessage && this.onMessage(text); } catch (e) { log('onMessage', e.stack || e); }
      }
    }
  }
  _send(op, payload) {
    if (this.sock.destroyed) return;
    const n = payload.length;
    let head;
    if (n < 126) head = Buffer.from([0x80 | op, 0x80 | n]);
    else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 0x80 | 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
    this.sock.write(Buffer.concat([head, mask, body]));
  }
  send(obj) { this._send(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }
}
let ws = null;

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */
const PHASES = {
  focus: { label: 'FOCUS', name: 'Focus', color: '#FF5B4F' },
  short: { label: 'BREAK', name: 'Short break', color: '#2DD4A0' },
  long: { label: 'LONG BREAK', name: 'Long break', color: '#7B8CFF' }
};
const SOUNDS = ['bell', 'chime', 'digital', 'off'];
const AMBER = '#FFB020';
const PRESETS = {
  classic: { name: 'Classic 25/5', short: '25/5', focus: 25, shortBreak: 5, long: 15, every: 4 },
  long: { name: 'Long 50/10', short: '50/10', focus: 50, shortBreak: 10, long: 30, every: 2 },
  deep: { name: 'Deep work 90/20', short: '90/20', focus: 90, shortBreak: 20, long: 30, every: 2 },
  ratio: { name: '52/17', short: '52/17', focus: 52, shortBreak: 17, long: 30, every: 3 }
};
// Settings shared by every timer
const GLOBAL_DEFAULTS = { sound: 'bell', volume: 70, goal: 8, motion: 'smooth', warn: true, warnSound: false, notify: true, timers: null, history: null };
const GLOBAL_KEYS = ['sound', 'volume', 'goal', 'motion', 'warn', 'warnSound', 'notify'];
// Independent timers: each key or dial picks one; keys and dials on the same timer show and control the same countdown
const TIMERS = ['A', 'B', 'C', 'D'];
const TIMER_DEFAULTS = { name: '', focus: 25, short: 5, long: 15, every: 4, autoBreak: true, autoFocus: false };
const TIMER_KEYS = Object.keys(TIMER_DEFAULTS);
/** Which preset a timer's lengths match ('custom' if none) */
const presetOf = (g = C) => Object.keys(PRESETS).find((k) => {
  const P = PRESETS[k];
  return P.focus === g.focus && P.shortBreak === g.short && P.long === g.long && P.every === g.every;
}) || 'custom';
let gs = null;
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
let loaded = false; // the first didReceiveGlobalSettings restores the timer; later ones only bring settings

// Minutes may have decimals (the end-to-end test uses a few seconds); the settings page offers whole minutes.
const minutes = (v, d) => { const n = Number(v); return isFinite(n) && n > 0 ? Math.max(0.05, Math.min(180, n)) : d; };
function normTimer(t) {
  const o = Object.assign({}, TIMER_DEFAULTS, t || {});
  o.name = String(o.name || '').replace(/[<>&"]/g, '').trim().slice(0, 14);
  o.focus = minutes(o.focus, 25); o.short = minutes(o.short, 5); o.long = minutes(o.long, 15);
  o.every = Math.max(1, Math.min(12, Math.round(Number(o.every)) || 4));
  o.autoBreak = !!o.autoBreak; o.autoFocus = !!o.autoFocus;
  return o;
}
function normGlobal(s) {
  s = s || {};
  const o = Object.assign({}, GLOBAL_DEFAULTS, s);
  // Timers: { A: { name, focus, short, long, every, autoBreak, autoFocus, run: saved countdown }, B: … }.
  // Settings from before there were several timers (lengths at the top level, "timer") become timer A.
  const src = s.timers && typeof s.timers === 'object' ? s.timers : {};
  o.timers = {};
  for (const k of TIMERS) {
    const old = k === 'A' && !src.A ? Object.assign({}, s, { run: s.timer }) : src[k];
    o.timers[k] = Object.assign(normTimer(old), { run: old && old.run ? old.run : null });
  }
  for (const k of [...TIMER_KEYS, 'timer']) if (k !== 'name') delete o[k];
  o.goal = Math.max(0, Math.min(30, Math.round(Number(o.goal)) || 0));
  o.volume = Math.max(0, Math.min(100, Math.round(Number(o.volume))));
  if (!isFinite(o.volume)) o.volume = 70;
  if (!SOUNDS.includes(o.sound)) o.sound = 'bell';
  if (o.motion !== 'calm') o.motion = 'smooth';
  o.warn = !!o.warn; o.warnSound = !!o.warnSound; o.notify = !!o.notify;
  // Finished focus sessions per day: { 'YYYY-MM-DD': { n: sessions, m: minutes } }, the last 120 days
  const h = {}, oldest = dayKey(new Date(Date.now() - 120 * 86400000));
  if (o.history && typeof o.history === 'object') {
    for (const [d, v] of Object.entries(o.history)) {
      if (/^\d{4}-\d\d-\d\d$/.test(d) && d >= oldest && v && Number(v.n) >= 0) h[d] = { n: Math.round(Number(v.n)), m: Math.max(0, Number(v.m) || 0) };
    }
  }
  if (o.today && o.today.date && !h[o.today.date]) h[o.today.date] = { n: Number(o.today.count) || 0, m: (Number(o.today.count) || 0) * 25 };
  delete o.today;
  o.history = h;
  return o;
}
gs = normGlobal({});
const PRESS = ['toggle', 'skip', 'reset', 'add', 'stats'];
const DEFAULTS = { press: 'toggle', add: 5, timer: 'A' };
// Statistics is an action of its own in the action list; the timer action's key press is one of the first four
function norm(s, action = '') {
  const o = Object.assign({}, DEFAULTS, s || {});
  if (!PRESS.slice(0, 4).includes(o.press)) o.press = 'toggle';
  if (action.endsWith('.stats')) o.press = 'stats';
  o.add = Math.max(1, Math.min(30, Math.round(Number(o.add)) || 5));
  if (!TIMERS.includes(o.timer)) o.timer = 'A';
  return o;
}

/* ------------------------------------------------------------------ */
/* Timer                                                               */
/* ------------------------------------------------------------------ */
// state: idle (not started) | running | paused | ready (a phase just ended, waiting for a press)
const newTimer = () => ({ phase: 'focus', state: 'idle', endAt: 0, left: 25 * 60000, total: 25 * 60000, done: 0, changedAt: 0, jump: 0, warned: false, alertUntil: 0, burstAt: 0 });
const TS = Object.fromEntries(TIMERS.map((k) => [k, newTimer()]));
// T = state, C = settings of the timer being worked on. Every entry point (key, dial, inspector, tick, render)
// calls use() with its timer first; render puts the previous one back, so a redraw in the middle of an action is safe.
let CUR = 'A', T = TS.A, C = gs.timers.A;
function use(k) { CUR = TIMERS.includes(k) ? k : 'A'; T = TS[CUR]; C = gs.timers[CUR]; return CUR; }
const timerLabel = (k = CUR) => gs.timers[k].name || (k === 'A' ? '' : 'Timer ' + k);
const warnAt = () => Math.min(60000, T.total / 5); // the last minute (a fifth of very short sessions)
const durMs = (phase) => Math.round(C[phase] * 60000);
const remaining = (now = Date.now()) => (T.state === 'running' ? Math.max(0, T.endAt - now) : T.left);

const hist = (d = dayKey()) => (gs.history && gs.history[d]) || { n: 0, m: 0 };
function todayCount() { return hist().n; }
function record(min) {
  const d = dayKey(), h = hist(d);
  gs.history = Object.assign({}, gs.history, { [d]: { n: h.n + 1, m: Math.round((h.m + min) * 10) / 10 } });
}
/** Every day of the history window (oldest first), for scrolling through days on the dial */
function dayList(n = 120, now = new Date()) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i), h = hist(dayKey(d));
    out.push({ key: dayKey(d), dow: d.getDay(), date: d.getDate(), n: h.n, m: h.m, back: i });
  }
  return out;
}
/** The last 7 days (oldest first), today, the 7-day total and the streak of days with at least one session */
function stats(now = new Date()) {
  const day = (i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = day(i), h = hist(dayKey(d)); days.push({ key: dayKey(d), dow: d.getDay(), n: h.n, m: h.m, today: i === 0 }); }
  const week = days.reduce((t, d) => ({ n: t.n + d.n, m: t.m + d.m }), { n: 0, m: 0 });
  let streak = 0;
  for (let i = hist(dayKey(day(0))).n > 0 ? 0 : 1; i < 400 && hist(dayKey(day(i))).n > 0; i++) streak++;
  return { days, today: hist(dayKey(now)), week, streak };
}

function saveGlobal() {
  for (const k of TIMERS) { const t = TS[k]; gs.timers[k].run = { phase: t.phase, state: t.state, endAt: t.endAt, left: t.left, total: t.total, done: t.done }; }
  if (ws) ws.send({ event: 'setGlobalSettings', context: pluginUUID, payload: gs });
}
function changed(save = true) {
  T.changedAt = Date.now(); T.jump++;
  if (save) saveGlobal();
  renderAll();
  sendCapsAll();
}
function start() {
  if (T.state === 'running') return;
  if (T.left <= 0) T.left = T.total = durMs(T.phase);
  T.endAt = Date.now() + T.left;
  T.state = 'running'; T.alertUntil = 0;
  changed();
}
function pause() {
  if (T.state !== 'running') return;
  T.left = Math.max(0, T.endAt - Date.now());
  T.state = 'paused';
  changed();
}
function toggle() { if (T.state === 'running') pause(); else start(); }
function resetPhase() {
  T.left = T.total = durMs(T.phase);
  T.state = 'idle'; T.alertUntil = 0; T.warned = false;
  changed();
}
function resetCycle() {
  T.phase = 'focus'; T.done = 0;
  resetPhase();
}
/** Goes to the phase after this one. counted: the phase was finished (a finished focus session counts). */
function advance(counted, run) {
  if (T.phase === 'focus') {
    if (counted) {
      T.done++;
      record(T.total / 60000);
    }
    T.phase = T.done >= C.every ? 'long' : 'short';
  } else {
    if (T.phase === 'long') T.done = 0;
    T.phase = 'focus';
  }
  T.left = T.total = durMs(T.phase);
  T.warned = false;
  if (run) { T.endAt = Date.now() + T.left; T.state = 'running'; }
  else T.state = counted ? 'ready' : 'idle';
}
function skip() {
  const wasRunning = T.state === 'running';
  advance(false, wasRunning);
  T.alertUntil = 0;
  changed();
}
function finish(silent) {
  const from = T.phase;
  const auto = from === 'focus' ? C.autoBreak : C.autoFocus;
  advance(true, auto);
  if (from === 'focus') { T.burstAt = Date.now(); regrowStats(); }
  T.alertUntil = auto ? 0 : Date.now() + 30000; // the keys pulse for half a minute, then wait quietly
  if (!silent) playSound(gs.sound, gs.volume);
  if (!silent && gs.notify) notify(from, auto);
  log('finished', from, '->', T.phase, T.state);
  changed();
}
/** Adds (or takes away) minutes. setting: change the phase length itself (dial on a stopped timer). */
function addTime(min, setting) {
  const ms = min * 60000;
  T.jump++;
  if (T.state === 'running') {
    const rem = T.endAt - Date.now() + ms;
    if (rem <= 1000) { T.endAt = Date.now() + 1000; }
    else { T.endAt += ms; }
    T.total = Math.max(T.total + ms, T.endAt - Date.now(), 60000);
    if (T.endAt - Date.now() > warnAt()) T.warned = false;
  } else if (setting && T.state !== 'paused') {
    C[T.phase] = Math.max(1, Math.min(180, Math.round(C[T.phase] + min)));
    T.left = T.total = durMs(T.phase);
    sendCapsAll();
  } else {
    T.left = Math.max(60000, Math.min(180 * 60000, T.left + ms));
    T.total = Math.max(T.left, T.state === 'paused' ? T.total + ms : T.left, 60000);
  }
  saveGlobalSoon();
}
/** Switches to a preset's lengths and goes back to the first focus session (started at once if run) */
function applyPreset(k, run) {
  const P = PRESETS[k];
  if (!P) return;
  Object.assign(C, { focus: P.focus, short: P.shortBreak, long: P.long, every: P.every });
  T.phase = 'focus'; T.done = 0; T.left = T.total = durMs('focus'); T.state = 'idle'; T.warned = false; T.alertUntil = 0;
  if (run) start(); else changed();
}
function regrowStats() { for (const a of actions.values()) if (a.settings.press === 'stats') a.growAt = Date.now(); }
let saveTimer = null;
function saveGlobalSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveGlobal, 700); renderAll(); }

function tick() {
  for (const k of TIMERS) {
    use(k);
    if (T.state === 'running' && Date.now() >= T.endAt) finish(false);
    if (T.state === 'running' && !T.warned && T.endAt - Date.now() <= warnAt()) {
      T.warned = true;
      if (gs.warn && gs.warnSound) playSound('soft', Math.round(gs.volume * 0.8));
      renderAll();
    }
  }
  const d = dayKey();
  if (d !== lastDay) { lastDay = d; for (const a of actions.values()) a.growAt = Date.now(); renderAll(); sendCapsAll(); }
}
let lastDay = dayKey();

function restoreAll() { for (const k of TIMERS) { use(k); restore(gs.timers[k].run); } }
function restore(saved) {
  if (!saved || !PHASES[saved.phase]) { T.left = T.total = durMs(T.phase); return; }
  T.phase = saved.phase;
  T.state = ['idle', 'running', 'paused', 'ready'].includes(saved.state) ? saved.state : 'idle';
  T.done = Math.max(0, Math.round(Number(saved.done)) || 0);
  T.total = Number(saved.total) > 0 ? Number(saved.total) : durMs(T.phase);
  T.left = Number(saved.left) >= 0 ? Number(saved.left) : T.total;
  T.endAt = Number(saved.endAt) || 0;
  if (T.state === 'idle') T.left = T.total = durMs(T.phase);
  if (T.state === 'running' && Date.now() >= T.endAt) finish(Date.now() - T.endAt > 60000); // ended while Stream Deck was closed
  T.warned = T.state === 'running' && remaining() <= warnAt();
  log('restored', CUR, T.phase, T.state, Math.round(remaining() / 1000) + 's');
}

/* ------------------------------------------------------------------ */
/* Sound                                                               */
/* ------------------------------------------------------------------ */
// Chimes are synthesised here (no sound files from anywhere else), written once as WAV per sound and volume.
function synth(kind, volume) {
  const rate = 44100, secs = kind === 'digital' || kind === 'soft' ? 1.1 : 2.2, n = Math.round(rate * secs);
  const out = new Float32Array(n);
  const note = (t0, f, partials, tau, amp = 1) => {
    const s0 = Math.round(t0 * rate);
    for (let i = s0; i < n; i++) {
      const t = (i - s0) / rate;
      const att = Math.min(1, t / 0.004);
      let v = 0;
      for (const [r, a, k] of partials) v += a * Math.sin(2 * Math.PI * f * r * t) * Math.exp(-t / (tau * k));
      out[i] += v * att * amp;
    }
  };
  if (kind === 'bell') {
    const P = [[1, 1, 1], [2.0, 0.45, 0.6], [3.01, 0.22, 0.4], [4.17, 0.12, 0.3], [5.43, 0.05, 0.2]];
    note(0, 1318.5, P, 0.75); note(0.32, 1046.5, P, 0.95);
  } else if (kind === 'soft') { // "one minute left": two quiet high notes
    const P = [[1, 1, 1], [2, 0.18, 0.5], [3, 0.05, 0.3]];
    note(0, 987.77, P, 0.3); note(0.15, 1318.5, P, 0.4, 0.85);
  } else if (kind === 'chime') {
    const P = [[1, 1, 1], [4, 0.28, 0.25], [2, 0.12, 0.5]];
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => note(i * 0.13, f, P, 0.55, i === 3 ? 1 : 0.8));
  } else {
    const P = [[1, 1, 1], [3, 0.12, 1]];
    for (let i = 0; i < 3; i++) {
      const s0 = Math.round(i * 0.17 * rate), len = Math.round(0.085 * rate);
      for (let j = 0; j < len && s0 + j < n; j++) {
        const t = j / rate, env = Math.min(1, j / 200, (len - j) / 300);
        let v = 0;
        for (const [r, a] of P) v += a * Math.sin(2 * Math.PI * 1760 * r * t);
        out[s0 + j] += v * env;
      }
    }
  }
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  const gain = (peak ? 0.85 / peak : 0) * Math.pow(volume / 100, 1.6); // perceptual curve
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(out[i] * gain * 32767))), 44 + i * 2);
  return buf;
}
function playSound(kind, volume) {
  if (kind === 'off' || volume <= 0) return;
  try {
    const dir = path.join(os.tmpdir(), 'pomodoro-focus-timer');
    fs.mkdirSync(dir, { recursive: true });
    const wav = path.join(dir, `${kind}-${volume}.wav`);
    if (!fs.existsSync(wav)) fs.writeFileSync(wav, synth(kind, volume));
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(New-Object System.Media.SoundPlayer '${wav.replace(/'/g, "''")}').PlaySync()`], { stdio: 'ignore', windowsHide: true });
    p.on('error', (e) => log('sound', e.message));
  } catch (e) { log('sound', e.message); }
}

// Desktop notification: a Windows toast under the plugin's own name (registered for the current user, no admin)
const NOTIFY_ID = 'NiQzen.PomodoroFocusTimer';
const xmlEsc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const len = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`);
function notify(from, auto) {
  const next = T.phase === 'long' ? 'long break' : 'break';
  const title = (timerLabel() ? timerLabel() + ': ' : '') + (from === 'focus' ? 'Focus session done' : 'Break over');
  let body;
  if (from === 'focus') body = (auto ? `Your ${len(T.total)} ${next} has started.` : `Press the Stream Deck key to start your ${len(T.total)} ${next}.`) +
    ` Today: ${todayCount()}${gs.goal ? ' of ' + gs.goal : ''}.`;
  else body = auto ? `Your ${len(T.total)} focus session has started.` : `Press the Stream Deck key to start your next ${len(T.total)} focus session.`;
  showToast(title, body);
}
function showToast(title, body) {
  const q = (t) => t.replace(/'/g, "''");
  const icon = path.join(__dirname, '..', 'imgs', 'plugin-icon.png');
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${xmlEsc(title)}</text><text>${xmlEsc(body)}</text></binding></visual><audio silent="true"/></toast>`;
  const ps = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$id = '${NOTIFY_ID}'`, "$k = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $id",
    'if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }',
    "Set-ItemProperty -Path $k -Name DisplayName -Value 'Pomodoro Focus Timer'",
    `Set-ItemProperty -Path $k -Name IconUri -Value '${q(icon)}'`,
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument', `$x.LoadXml('${q(xml)}')`,
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show((New-Object Windows.UI.Notifications.ToastNotification $x))'
  ].join('; ');
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    p.stderr.on('data', (d) => log('toast', String(d).trim().slice(0, 300)));
    p.on('error', (e) => log('toast', e.message));
  } catch (e) { log('toast', e.message); }
}

/* ------------------------------------------------------------------ */
/* Drawing                                                             */
/* ------------------------------------------------------------------ */
// Stream Deck renders SVG with Qt's small engine: gradients, opacity, paths and text only (no filters, masks or clips).
const svgUrl = (svg) => 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
const FG = '#F4F5F7', DIM = '#8A92A0', TRACK = '#23262C';
const FONT = `font-family="Segoe UI, Arial, sans-serif"`;
const SVG_OPEN = (w, h) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`;
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n1 = (v) => (Math.round(v * 10) / 10).toString();
const f2 = (v) => Math.max(0, Math.min(1, v)).toFixed(2);
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const hexRgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
function mix2(a, b, t) {
  t = clamp01(t);
  const A = hexRgb(a), B = hexRgb(b);
  return '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
const easeOut = (x) => 1 - Math.pow(1 - x, 3);
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const polar = (cx, cy, r, deg) => { const a = ((deg - 90) * Math.PI) / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
function arcPath(cx, cy, r, a0, a1) { // degrees, clockwise from 12 o'clock
  const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
  return `M${n1(x0)} ${n1(y0)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${n1(x1)} ${n1(y1)}`;
}
const fmt = (ms) => {
  const s = Math.ceil(Math.max(0, ms) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const clock = (t) => { const d = new Date(t); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
const ICONS = {
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>',
  pause: '<path d="M8 5.5v13M16 5.5v13"/>',
  skip: '<path d="M5.5 6l8 6-8 6z" fill="currentColor"/><path d="M17.5 6v12"/>',
  reset: '<path d="M5 12a7 7 0 1 0 2.1-5"/><path d="M5 4.5v4h4"/>',
  plus: '<path d="M12 6v12M6 12h12"/>'
};
const glyph = (name, color, cx, cy, size, sw = 2.2) => {
  const s = size / 24;
  return `<g transform="translate(${n1(cx - 12 * s)} ${n1(cy - 12 * s)}) scale(${n1(s * 100) / 100})" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" color="${color}">${ICONS[name]}</g>`;
};
const text = (x, y, size, color, t, extra = '') =>
  `<text x="${n1(x)}" y="${n1(y)}" text-anchor="middle" ${FONT} font-size="${size}" font-weight="700" fill="${color}" ${extra}>${esc(t)}</text>`;

/** The time, one character at a time; characters that just changed roll up into place (p: 0..1, null = still) */
function rollingTime(str, prev, p, x, y, size, color, anchor = 'middle', opacity = 1) {
  const w = (c) => (c === ':' ? 0.3 : 0.565) * size;
  const W = [...str].reduce((s, c) => s + w(c), 0);
  let cx = anchor === 'middle' ? x - W / 2 : x;
  const same = prev && prev.length === str.length;
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const c = str[i], mid = cx + w(c) / 2;
    if (p != null && prev && (!same || prev[i] !== c)) {
      const e = easeOut(p), d = size * 0.34;
      const old = same ? prev[i] : null;
      if (old && e < 0.5) out += text(mid, y - e * d, size, color, old, `fill-opacity="${f2((1 - 2 * e) * opacity)}"`);
      out += text(mid, y + (1 - e) * d, size, color, c, `fill-opacity="${f2(e * opacity)}"`);
    } else {
      out += text(mid, y, size, color, c, opacity < 1 ? `fill-opacity="${f2(opacity)}"` : '');
    }
    cx += w(c);
  }
  return out;
}
/** Session dots: finished focus sessions in this round, the current one glows */
function dots(o, cx, y, gap, r, anchor = 'middle') {
  const n = o.every;
  const x0 = anchor === 'middle' ? cx - ((n - 1) * gap) / 2 : cx - (n - 1) * gap;
  let s = '';
  for (let i = 0; i < n; i++) {
    const x = x0 + i * gap;
    if (i < o.done) s += `<circle cx="${n1(x)}" cy="${y}" r="${r}" fill="${PHASES.focus.color}"/>`;
    else if (i === o.done && o.phase === 'focus') {
      s += `<circle cx="${n1(x)}" cy="${y}" r="${n1(r - 0.6)}" fill="none" stroke="${PHASES.focus.color}" stroke-width="1.4"/>`;
      if (o.state === 'running') s += `<circle cx="${n1(x)}" cy="${y}" r="${n1(r * 0.45 + r * 0.25 * (o.breath || 0))}" fill="${PHASES.focus.color}" fill-opacity="${f2(0.5 + 0.5 * (o.breath || 0))}"/>`;
    } else s += `<circle cx="${n1(x)}" cy="${y}" r="${n1(r - 0.6)}" fill="none" stroke="#4A505A" stroke-width="1.4"/>`;
  }
  return s;
}
/** Confetti-like burst when a focus session is finished (p: 0..1) */
function burst(cx, cy, p, col, scale = 1) {
  if (p == null) return '';
  const e = easeOut(p);
  let s = '';
  for (let i = 0; i < 14; i++) {
    const ang = i * (360 / 14) + 9, dist = (18 + 46 * e) * scale * (i % 2 ? 0.82 : 1);
    const [x, y] = polar(cx, cy, dist, ang);
    const c = i % 3 === 0 ? '#FFFFFF' : i % 3 === 1 ? col : '#FFD166';
    s += `<circle cx="${n1(x)}" cy="${n1(y)}" r="${n1((3.2 - 2.4 * e) * scale)}" fill="${c}" fill-opacity="${f2(1 - p * p)}"/>`;
  }
  return s + `<circle cx="${cx}" cy="${cy}" r="${n1((30 + 40 * e) * scale)}" fill="none" stroke="${col}" stroke-opacity="${f2(0.7 * (1 - e))}" stroke-width="${n1(3 - 2 * e)}"/>`;
}

/* ---------- Key (144 × 144) ----------
 * o = { phase, state, col, frac, time, prevTime, roll, done, every, comet, breath, pulse, press, ripple, burst, toast } */
function keySvg(o) {
  const col = o.col || PHASES[o.phase].color;
  const running = o.state === 'running', paused = o.state === 'paused', ready = o.state === 'ready';
  const warn = running && o.warn != null;
  const glowOp = warn ? 0.18 + 0.2 * o.warn : running ? 0.2 : ready ? 0.12 + 0.2 * (o.pulse || 0) : 0.09;
  let b = `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#181A1F"/><stop offset="1" stop-color="#09090B"/></linearGradient>` +
    `<radialGradient id="gl" cx="72" cy="72" r="78" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${col}" stop-opacity="${f2(glowOp)}"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>`;
  b += '<rect width="144" height="144" fill="url(#bg)"/><rect width="144" height="144" fill="url(#gl)"/>';
  const cx = 72, cy = 72, R = 60;
  b += `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${TRACK}" stroke-width="7"/>`;
  const frac = clamp01(o.frac), ringOp = paused ? 0.45 : ready ? 0.6 + 0.4 * (o.pulse || 0) : warn ? 0.5 + 0.5 * o.warn : 1;
  if (frac >= 0.9995) b += `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${col}" stroke-opacity="${f2(ringOp)}" stroke-width="7"/>`;
  else if (frac > 0.002) {
    const a1 = 360 * frac, [ex, ey] = polar(cx, cy, R, a1);
    b += `<path d="${arcPath(cx, cy, R, 0, a1)}" fill="none" stroke="${col}" stroke-opacity="${f2(ringOp)}" stroke-width="7" stroke-linecap="round"/>`;
    if (!paused) b += `<circle cx="${n1(ex)}" cy="${n1(ey)}" r="5.5" fill="${col}" fill-opacity="0.35"/><circle cx="${n1(ex)}" cy="${n1(ey)}" r="2.3" fill="#FFFFFF"/>`;
  }
  // Seconds: a small comet sweeps an inner hairline once a minute
  if (o.comet != null) {
    b += `<circle cx="${cx}" cy="${cy}" r="51" fill="none" stroke="#FFFFFF" stroke-opacity="0.06" stroke-width="1"/>`;
    for (let i = 7; i >= 0; i--) {
      const [x, y] = polar(cx, cy, 51, o.comet - i * 3.2);
      b += `<circle cx="${n1(x)}" cy="${n1(y)}" r="${n1(2.4 - i * 0.24)}" fill="${i ? col : '#FFFFFF'}" fill-opacity="${f2(i ? 0.75 - i * 0.09 : 1)}"/>`;
    }
  }
  const label = PHASES[o.phase].label;
  if (o.name) b += text(cx, 31, fitSize(o.name, 62, 9.5), '#AEB4BE', o.name.toUpperCase(), 'letter-spacing="0.8"');
  b += label.length > 6 ? text(cx, 47, 9.5, col, label, 'letter-spacing="1.2"') : text(cx, 46, 12, col, label, 'letter-spacing="2.2"');
  const size = o.time.length > 5 ? 28 : 34;
  b += rollingTime(o.time, o.prevTime, o.roll, cx, 86, size, paused ? '#C3C8D0' : FG);
  b += dots(o, cx, 102, 10, 3.2);
  const sub = paused ? 'PAUSED' : ready ? 'READY' : warn && !o.toast ? 'ALMOST DONE' : '';
  if (sub) b += text(cx, 119, ready ? 10 : 9, ready || warn ? col : DIM, sub, 'letter-spacing="1.3"' + (ready ? ` fill-opacity="${f2(0.55 + 0.45 * (o.pulse || 0))}"` : warn ? ` fill-opacity="${f2(0.6 + 0.4 * o.warn)}"` : ''));
  else if (paused === false && running === false && o.state === 'idle') b += glyph('play', '#5C636E', cx, 118, 11, 2);
  // What the key does when it isn't start / pause
  const badge = { skip: 'skip', reset: 'reset', add: 'plus' }[o.press];
  if (badge) {
    b += `<circle cx="17" cy="17" r="12" fill="#000000" fill-opacity="0.5"/>` + glyph(badge, '#FFFFFF', 17, 17, 14, 2.4);
    if (o.press === 'add') b += `<text x="127" y="22" text-anchor="end" ${FONT} font-size="11" font-weight="700" fill="${DIM}">+${o.add}</text>`;
  }
  b += burst(cx, cy, o.burst, PHASES.focus.color);
  if (o.toast) b += text(cx, 124 - 8 * o.toast.p, 12, '#FFFFFF', o.toast.text, `fill-opacity="${f2(1 - o.toast.p * o.toast.p)}"`);
  if (o.ripple != null) {
    const t = easeOut(o.ripple);
    b += `<rect width="144" height="144" fill="${col}" fill-opacity="${f2(0.16 * (1 - o.ripple))}"/>`;
    b += `<circle cx="${cx}" cy="${cy}" r="${n1(40 + 34 * t)}" fill="none" stroke="${col}" stroke-opacity="${f2(0.7 * (1 - o.ripple))}" stroke-width="${n1(4 - 2.5 * t)}"/>`;
  }
  return SVG_OPEN(144, 144) + b + '</svg>';
}

/* ---------- Statistics: key (144 × 144) and touch strip (200 × 100) ----------
 * Key:   o = { stats, view: 'week' | 'totals', goal, grow (0..1 while bars grow), ripple, trans: { p, from } }
 * Strip: o = { list: days (oldest first), sel: selected day (days back), win: days back of the rightmost bar (eased),
 *              max: tallest bar in view (eased), bump: 0..1 after the selection moved, view, goal, grow, flash, trans } */
const DOW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAY = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const GOLD = '#FFD166';
const hm = (min) => { const h = Math.floor(min / 60), m = Math.round(min - h * 60); return h ? `${h}h ${m}m` : `${m}m`; };
const barDefs = () => `<linearGradient id="bar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${PHASES.focus.color}"/><stop offset="1" stop-color="${mix2(PHASES.focus.color, '#000000', 0.45)}"/></linearGradient>`;
/** The old view slides out and the new one slides in (p: 0..1; dist > 0 slides to the left) */
function swap(oldSvg, newSvg, p, dist) {
  const e = easeInOut(p);
  return `<g transform="translate(${n1(-dist * e)} 0)" opacity="${f2(1 - e)}">${oldSvg}</g><g transform="translate(${n1(dist * (1 - e))} 0)" opacity="${f2(e)}">${newSvg}</g>`;
}
const views = (o, body, dist) => {
  const view = o.view === 'totals' ? 'totals' : 'week';
  return o.trans && o.trans.from !== view ? swap(body(o, o.trans.from), body(o, view), o.trans.p, view === 'totals' ? dist : -dist) : body(o, view);
};
/** Font size that keeps a text inside `room` pixels (rough bold Segoe UI widths) */
const fitSize = (t, room, max) => n1(Math.min(max, room / (String(t).length * 0.6)));

function statsKeyBody(o, view) {
  const st = o.stats, g = o.grow == null ? 1 : o.grow;
  let b = '';
  if (view === 'week') {
    b += `<text x="14" y="27" ${FONT} font-size="10.5" font-weight="700" fill="${DIM}" letter-spacing="1.2">7 DAYS</text>`;
    b += `<text x="130" y="29" text-anchor="end" ${FONT} font-size="21" font-weight="700" fill="${FG}">${st.week.n}</text>`;
    const max = Math.max(o.goal || 0, 1, ...st.days.map((d) => d.n));
    const x0 = 14, bw = 13, gap = (116 - 7 * bw) / 6, base = 108, H = 66;
    if (o.goal) b += `<path d="M14 ${n1(base - (H * o.goal) / max)}H130" stroke="${GOLD}" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>`;
    st.days.forEach((d, i) => {
      const x = x0 + i * (bw + gap), e = easeOut(clamp01(g * 1.7 - i * 0.1)), h = ((H * d.n) / max) * e;
      b += `<rect x="${n1(x)}" y="${base - H}" width="${bw}" height="${H}" rx="3" fill="#FFFFFF" fill-opacity="0.04"/>`;
      if (h > 0.5) b += `<rect x="${n1(x)}" y="${n1(base - h)}" width="${bw}" height="${n1(h)}" rx="3" fill="${o.goal && d.n >= o.goal ? GOLD : 'url(#bar)'}" fill-opacity="${d.today ? 1 : 0.55}"/>`;
      if (d.today && d.n) b += text(x + bw / 2, base - h - 4, 9, FG, d.n, `fill-opacity="${f2(e)}"`);
      b += text(x + bw / 2, 126, 10.5, d.today ? FG : '#5C636E', DOW[d.dow]);
    });
  } else {
    // Three rows that fill the key: label, big count on the left, time (or "days") on the right
    const rows = [['TODAY', st.today.n, hm(st.today.m)], ['7 DAYS', st.week.n, hm(st.week.m)], ['STREAK', st.streak, st.streak === 1 ? 'day' : 'days']];
    rows.forEach(([k, n, sub], i) => {
      const e = easeOut(clamp01(g * 1.6 - i * 0.15)), y = 8 + i * 45, dx = (1 - e) * 14;
      if (i) b += `<path d="M12 ${y - 2}H132" stroke="#FFFFFF" stroke-opacity="0.07" stroke-width="1"/>`;
      const gold = i === 2 && st.streak ? GOLD : null;
      b += `<g transform="translate(${n1(dx)} 0)" opacity="${f2(e)}"><text x="13" y="${y + 13}" ${FONT} font-size="10.5" font-weight="700" fill="${gold || DIM}" letter-spacing="1.2">${k}</text>` +
        `<text x="12" y="${y + 40}" ${FONT} font-size="${fitSize(n, 62, 27)}" font-weight="700" fill="${gold || FG}">${n}</text>` +
        `<text x="132" y="${y + 39}" text-anchor="end" ${FONT} font-size="15" font-weight="600" fill="#B9BEC6">${esc(sub)}</text></g>`;
    });
  }
  return b;
}
function statsSvg(o) {
  const col = PHASES.focus.color;
  let b = `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#181A1F"/><stop offset="1" stop-color="#09090B"/></linearGradient>` +
    `<radialGradient id="gl" cx="72" cy="110" r="100" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${col}" stop-opacity="0.14"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient>${barDefs()}</defs>`;
  b += '<rect width="144" height="144" fill="url(#bg)"/><rect width="144" height="144" fill="url(#gl)"/>';
  b += views(o, statsKeyBody, 30);
  if (o.ripple != null) b += `<rect width="144" height="144" fill="${col}" fill-opacity="${f2(0.16 * (1 - o.ripple))}"/>`;
  return SVG_OPEN(144, 144) + b + '</svg>';
}

function statsStripBg() {
  const col = PHASES.focus.color;
  return SVG_OPEN(200, 100) + `<defs><linearGradient id="sb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#121418"/><stop offset="1" stop-color="#040506"/></linearGradient>` +
    `<radialGradient id="sg" cx="150" cy="95" r="170" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${col}" stop-opacity="0.16"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>` +
    '<rect width="200" height="100" fill="url(#sb)"/><rect width="200" height="100" fill="url(#sg)"/></svg>';
}
// Compact markup: every frame of the strip goes over the WebSocket and is drawn by Stream Deck, and a view change draws
// both views at once, so fonts are set once on a group, the empty tracks share one path and day letters share a group.
const tx = (x, y, size, fill, t, extra = '') => `<text x="${n1(x)}" y="${n1(y)}" ${extra}font-size="${size}" fill="${fill}">${t}</text>`;
function statsStripBody(o, view) {
  const g = o.grow == null ? 1 : o.grow;
  let s = '';
  if (view === 'week') {
    // Like a mixer: turning the dial moves along the days; the selected day is lit and its numbers are on the left
    const L = o.list, N = L.length, sel = Math.min(o.sel || 0, N - 1), d = L[N - 1 - sel];
    const bump = o.bump == null ? 0 : 1 - easeOut(o.bump);
    const label = sel === 0 ? 'TODAY' : sel === 1 ? 'YESTERDAY' : `${DAY[d.dow]} ${d.date}`;
    s += tx(14, 24, 11, sel === 0 ? FG : DIM, label, 'letter-spacing="1.2" ');
    s += tx(13, 61 - 4 * bump, fitSize(d.n, 74, 36), o.goal && d.n >= o.goal ? GOLD : FG, d.n);
    s += tx(14, 82, 13, '#B9BEC6', esc(hm(d.m)), 'font-weight="600" ');
    const x0 = 92, step = 14.3, bw = 10, base = 78, H = 60, max = Math.max(1, o.max || 1);
    if (o.goal) s += `<path d="M88 ${n1(base - (H * o.goal) / max)}H192" stroke="${GOLD}" stroke-opacity=".45" stroke-dasharray="3 3"/>`;
    let tracks = '', letters = '', front = '';
    for (let back = Math.floor(o.win) - 1; back <= Math.ceil(o.win) + 7; back++) {
      if (back < 0 || back >= N) continue;
      const slot = 6 - (back - o.win); // 6 = the rightmost bar
      if (slot < -0.95 || slot > 6.95) continue;
      const vis = clamp01(1 - Math.max(0, -slot, slot - 6)); // bars fade at the edges while the row slides
      const day = L[N - 1 - back], isSel = back === sel, x = x0 + slot * step, xs = n1(x);
      const e = easeOut(clamp01(g * 1.7 - (6 - slot) * 0.1));
      const h = Math.min(H + 4, ((H * day.n) / max) * e * (isSel ? 1 + 0.12 * bump : 1));
      if (isSel) s += `<rect x="${n1(x - 2.5)}" y="${base - H - 4}" width="${bw + 5}" height="${H + 19}" rx="4" fill="#FFF" fill-opacity="${f2(0.09 * vis)}"/>`;
      if (vis > 0.99) tracks += `M${xs} ${base - H}h${bw}v${H}h-${bw}z`;
      else s += `<rect x="${xs}" y="${base - H}" width="${bw}" height="${H}" fill="#FFF" fill-opacity="${f2(0.04 * vis)}"/>`;
      if (h > 0.5) {
        const op = (isSel ? 1 : 0.42) * vis;
        front += `<rect x="${xs}" y="${n1(base - h)}" width="${bw}" height="${n1(h)}" rx="3" fill="${o.goal && day.n >= o.goal ? GOLD : 'url(#bar)'}"${op < 0.995 ? ` fill-opacity="${f2(op)}"` : ''}/>`;
        if (isSel) front += `<rect x="${n1(x + 1.5)}" y="${n1(base - h)}" width="${bw - 3}" height="2" fill="#FFF" fill-opacity="${f2(0.9 * vis)}"/>`;
      }
      if (!isSel && vis > 0.99) letters += `<text x="${n1(x + bw / 2)}" y="93">${DOW[day.dow]}</text>`;
      else front += tx(x + bw / 2, 93, 9.5, isSel ? FG : '#5C636E', DOW[day.dow], `text-anchor="middle" ${vis < 0.99 ? `fill-opacity="${f2(vis)}" ` : ''}`);
    }
    if (tracks) s += `<path d="${tracks}" fill="#FFF" fill-opacity=".04"/>`;
    s += front;
    if (letters) s += `<g text-anchor="middle" font-size="9.5" fill="#5C636E">${letters}</g>`;
  } else {
    // Today, 7 days and streak in three equal, centred columns
    const st = o.stats;
    const cols = [['TODAY', st.today.n, hm(st.today.m)], ['7 DAYS', st.week.n, hm(st.week.m)], ['STREAK', st.streak, st.streak === 1 ? 'day' : 'days']];
    s += '<path d="M67 18V84M133 18V84" stroke="#FFF" stroke-opacity=".08"/>';
    cols.forEach(([k, n, sub], i) => {
      const e = easeOut(clamp01(g * 1.6 - i * 0.15)), cx = 34 + i * 66, dy = (1 - e) * 10;
      const gold = i === 2 && st.streak ? GOLD : null;
      const body = tx(cx, 26, 10.5, gold || DIM, k, 'letter-spacing="1.1" ') + tx(cx, 64, fitSize(n, 58, 32), gold || FG, n) +
        tx(cx, 84, fitSize(sub, 60, 12), '#B9BEC6', esc(sub), 'font-weight="600" ');
      s += e > 0.995 ? `<g text-anchor="middle">${body}</g>` : `<g text-anchor="middle" transform="translate(0 ${n1(dy)})" opacity="${f2(e)}">${body}</g>`;
    });
  }
  return s;
}
function statsStripCanvas(o) {
  let s = `<defs>${barDefs()}</defs><g font-family="Segoe UI, Arial, sans-serif" font-weight="700">` + views(o, statsStripBody, 36) + '</g>';
  if (o.flash != null) s += `<rect width="200" height="100" fill="${PHASES.focus.color}" fill-opacity="${f2(0.22 * (1 - o.flash))}"/>`;
  return SVG_OPEN(200, 100) + s + '</svg>';
}
/* Both layers as one picture (store images); without a day list it uses the 7 days of o.stats */
function statsStripSvg(o) {
  const list = o.list || o.stats.days.map((d, i) => Object.assign({ date: '' }, d, { back: 6 - i }));
  const max = o.max || Math.max(o.goal || 0, 1, ...list.slice(-7).map((d) => d.n));
  const full = Object.assign({ sel: 0, win: 0 }, o, { list, max });
  return SVG_OPEN(200, 100) + inner(statsStripBg()) + inner(statsStripCanvas(full)) + '</svg>';
}
const inner = (svg) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');

/* ---------- Touch strip segment (200 × 100, custom layout) ----------
 * Two layers, so the frames sent every 33 ms stay small:
 *   bg      background glow in the phase color (changes only with the phase)
 *   canvas  label, time, dots, progress bar (every frame) */
function stripBg(o) {
  const col = o.col || PHASES[o.phase].color;
  const op = o.state === 'running' ? 0.26 : 0.14;
  return SVG_OPEN(200, 100) + `<defs><linearGradient id="sb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#121418"/><stop offset="1" stop-color="#040506"/></linearGradient>` +
    `<radialGradient id="sg" cx="40" cy="58" r="190" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${col}" stop-opacity="${f2(op)}"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient></defs>` +
    '<rect width="200" height="100" fill="url(#sb)"/><rect width="200" height="100" fill="url(#sg)"/></svg>';
}
function stripCanvas(o) {
  const col = o.col || PHASES[o.phase].color;
  const running = o.state === 'running', paused = o.state === 'paused', ready = o.state === 'ready';
  let s = '';
  if (ready) s += `<rect width="200" height="100" fill="${col}" fill-opacity="${f2(0.1 * (o.pulse || 0))}"/>`;
  s += `<text x="14" y="25" ${FONT} font-size="12" font-weight="700" fill="${col}" letter-spacing="2.2">${PHASES[o.phase].label}</text>`;
  // The timer's name goes next to the phase label when there is room before the session dots, else on the right
  const nameX = 14 + PHASES[o.phase].label.length * 9.6 + 8, nameRoom = 186 - (o.every - 1) * 9 - 10 - nameX;
  const nameTop = o.name && nameRoom >= o.name.length * 6.6;
  if (nameTop) s += `<text x="${n1(nameX)}" y="25" ${FONT} font-size="11" font-weight="700" fill="#AEB4BE" letter-spacing="0.6">${esc(o.name.toUpperCase())}</text>`;
  s += dots(o, 186, 21, 9, 2.8, 'end');
  const size = o.time.length > 5 ? 30 : 36;
  s += rollingTime(o.time, o.prevTime, o.roll, 13, 67, size, paused ? '#C3C8D0' : FG, 'start');
  const warn = running && o.warn != null;
  const st = warn ? 'Almost done' : running ? (o.endsAt ? 'ends ' + clock(o.endsAt) : '') : paused ? 'Paused' : 'Press to start';
  const stCol = ready || warn ? col : running ? '#C9CED6' : DIM;
  if (!o.toast) s += `<text x="186" y="49" text-anchor="end" ${FONT} font-size="11.5" font-weight="600" fill="${stCol}"${ready ? ` fill-opacity="${f2(0.55 + 0.45 * (o.pulse || 0))}"` : ''}>${esc(st)}</text>`;
  const today = `Today ${o.today}${o.goal ? ' / ' + o.goal : ''}`;
  if (o.name && !nameTop) s += `<text x="186" y="66" text-anchor="end" ${FONT} font-size="${fitSize(o.name, 84, 11)}" font-weight="700" fill="#AEB4BE" letter-spacing="0.6">${esc(o.name.toUpperCase())}</text>`;
  else s += `<text x="186" y="66" text-anchor="end" ${FONT} font-size="11" font-weight="600" fill="${o.goal && o.today >= o.goal ? '#FFD166' : DIM}">${esc(today)}</text>`;
  // Progress bar with a soft light sweeping along it while the timer runs
  const x = 14, y = 80, w = 172, f = clamp01(o.frac), fw = Math.max(6, w * f);
  s += `<defs><linearGradient id="pf" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${mix2(col, '#000000', 0.45)}"/><stop offset="1" stop-color="${col}"/></linearGradient>`;
  if (o.shine != null) {
    const sx = x - 40 + (w + 80) * o.shine;
    s += `<linearGradient id="sh" x1="${n1(sx - 30)}" y1="0" x2="${n1(sx + 30)}" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0.55"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>`;
  }
  s += '</defs>';
  s += `<rect x="${x}" y="${y}" width="${w}" height="7" rx="3.5" fill="#1E2126"/>`;
  if (f > 0.003) {
    s += `<rect x="${x}" y="${y}" width="${n1(fw)}" height="7" rx="3.5" fill="url(#pf)" fill-opacity="${paused ? 0.5 : warn ? f2(0.55 + 0.45 * o.warn) : 1}"/>`;
    if (o.shine != null) s += `<rect x="${x}" y="${y}" width="${n1(fw)}" height="7" rx="3.5" fill="url(#sh)"/>`;
    if (!paused) s += `<circle cx="${n1(x + fw - 3.5)}" cy="${y + 3.5}" r="7" fill="${col}" fill-opacity="0.25"/><circle cx="${n1(x + fw - 3.5)}" cy="${y + 3.5}" r="3.6" fill="#FFFFFF"/>`;
  }
  s += burst(62, 54, o.burst, PHASES.focus.color, 0.8);
  if (o.toast) s += `<text x="186" y="${n1(53 - 8 * o.toast.p)}" text-anchor="end" ${FONT} font-size="13" font-weight="700" fill="#FFFFFF" fill-opacity="${f2(1 - o.toast.p * o.toast.p)}">${esc(o.toast.text)}</text>`;
  if (o.flash != null) s += `<rect width="200" height="100" fill="${col}" fill-opacity="${f2(0.22 * (1 - o.flash))}"/>`;
  return SVG_OPEN(200, 100) + s + '</svg>';
}
/* Both layers as one picture (store images and previews) */
function stripSvg(o) {
  const inner = (svg) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
  return SVG_OPEN(200, 100) + inner(stripBg(o)) + inner(stripCanvas(o)) + '</svg>';
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */
// Everything that moves runs at 30 fps through one 5 ms frame clock. A stopped timer sends no frames at all.
const ANIM_MS = 33;
const SLACK = 6; // a frame may go out this early: two coarse Windows timer steps can add up to only 29 ms
const actions = new Map(); // context -> action state
/** A value that eases to its target over dur ms whenever the target changes */
function eased(a, k, target, dur, now = Date.now()) {
  const E = (a.ez = a.ez || {});
  const at = (t) => t.from + (t.to - t.from) * easeOut(clamp01((now - t.at) / t.dur));
  if (!E[k]) E[k] = { from: target, to: target, at: 0, dur };
  else if (E[k].to !== target) E[k] = { from: at(E[k]), to: target, at: now, dur };
  const p = phaseP(a, E[k].at, dur);
  return p == null ? target : at(E[k]);
}
function phaseP(a, at, dur) { // 0..1 while a one-shot effect runs, null otherwise
  if (!at) return null;
  const p = (Date.now() - at) / dur;
  if (p >= 1 || p < 0) return null;
  a.animating = true;
  return p;
}

function viewModel(a, now = Date.now()) {
  const rem = remaining(now);
  const vm = { phase: T.phase, state: T.state, done: T.done, every: C.every, today: todayCount(), goal: gs.goal, press: a.settings.press, add: a.settings.add, name: timerLabel() };
  const smooth = gs.motion === 'smooth';
  const running = T.state === 'running';
  // Phase color crossfades
  const warnOn = running && gs.warn && rem <= warnAt();
  const target = warnOn ? AMBER : PHASES[T.phase].color;
  if (!a.col) a.col = { from: target, to: target, at: 0 };
  if (a.col.to !== target) a.col = { from: a.colNow || a.col.to, to: target, at: now };
  const cp = phaseP(a, a.col.at, 650);
  vm.col = a.colNow = cp == null ? target : mix2(a.col.from, a.col.to, easeInOut(cp));
  // Ring / bar: follows the time; a jump (new phase, minutes added) eases in instead of snapping
  const frac = T.total > 0 ? rem / T.total : 0;
  if (!a.frac) a.frac = { off: 0, at: 0 };
  if (a.jump !== T.jump) { // new phase, reset, minutes added: ease from what is on screen now
    a.jump = T.jump;
    const off = a.fracShown == null ? 0 : a.fracShown - frac;
    if (Math.abs(off) > 0.02) a.frac = { off, at: now };
  }
  const fp = phaseP(a, a.frac.at, 700);
  vm.frac = a.fracShown = frac + (fp == null ? 0 : a.frac.off * (1 - easeOut(fp)));
  // Digits roll when they change
  vm.time = fmt(rem);
  if (a.time !== vm.time) { a.prevTime = a.time; a.time = vm.time; a.rollAt = a.prevTime && smooth ? now : 0; }
  vm.prevTime = a.prevTime;
  vm.roll = phaseP(a, a.rollAt, 260);
  if (running) {
    vm.endsAt = T.endAt;
    if (smooth) {
      vm.comet = 360 - ((rem % 60000) / 60000) * 360;
      vm.breath = 0.5 + 0.5 * Math.sin((now / 1000) * Math.PI);  // one breath every 2 s
      vm.shine = ((now % 2600) / 2600);
      a.animating = true;
    }
  }
  if (warnOn) {
    vm.warn = smooth ? 0.5 + 0.5 * Math.cos((now / 1000) * Math.PI * 2) : 1; // blinks once a second
    if (smooth) a.animating = true;
  }
  if (T.state === 'ready' && now < T.alertUntil) {
    vm.pulse = 0.5 + 0.5 * Math.sin((now / 1000) * Math.PI * 2 * 0.9);
    a.animating = true;
  } else if (T.state === 'ready') vm.pulse = 1;
  vm.burst = phaseP(a, T.burstAt, 1100);
  vm.ripple = phaseP(a, a.pressAt, 420);
  vm.flash = phaseP(a, a.flashAt, 380);
  const tp = a.toast ? phaseP(a, a.toast.at, 900) : null;
  vm.toast = tp == null ? null : { text: a.toast.text, p: tp };
  return vm;
}

function render(ctx) {
  const a = actions.get(ctx);
  if (!a) return;
  const prev = CUR;
  use(a.settings.timer);
  try { draw(ctx, a); } finally { use(prev); }
}
function draw(ctx, a) {
  const now = Date.now();
  a.lastRender = now;
  a.animating = false;
  if (a.settings.press === 'stats') {
    const o = { stats: stats(), view: a.view, goal: gs.goal, grow: phaseP(a, a.growAt, 900), ripple: phaseP(a, a.pressAt, 420), flash: phaseP(a, a.flashAt, 380) };
    const tp = phaseP(a, a.viewAt, 340);
    if (tp != null) o.trans = { p: tp, from: a.viewFrom };
    if (a.controller === 'Encoder') {
      const list = dayList(), N = list.length;
      a.sel = Math.max(0, Math.min(a.sel || 0, N - 1));
      if (a.winT == null) a.winT = 0;
      if (a.sel < a.winT) a.winT = a.sel;            // keep the selected day in view: the row slides
      if (a.sel > a.winT + 6) a.winT = a.sel - 6;
      let mx = Math.max(gs.goal || 0, 1);
      for (let b = a.winT; b <= a.winT + 6 && b < N; b++) mx = Math.max(mx, list[N - 1 - b].n);
      Object.assign(o, { list, sel: a.sel, win: eased(a, 'win', a.winT, 260, now), max: eased(a, 'max', mx, 320, now), bump: phaseP(a, a.selAt, 280) });
      const parts = { bg: statsStripBg(), canvas: statsStripCanvas(o) }, payload = {};
      for (const k of ['bg', 'canvas']) if (parts[k] !== a.parts[k]) { a.parts[k] = parts[k]; payload[k] = svgUrl(parts[k]); }
      if (Object.keys(payload).length) { ws.send({ event: 'setFeedback', context: ctx, payload }); a.frames++; }
    } else {
      const image = statsSvg(o);
      if (image !== a.image) { a.image = image; ws.send({ event: 'setImage', context: ctx, payload: { image: svgUrl(image) } }); a.frames++; }
    }
    if (a.animating) scheduleRender(ctx, ANIM_MS);
    return;
  }
  const vm = viewModel(a, now);
  if (a.controller === 'Encoder') {
    const parts = { bg: stripBg(vm), canvas: stripCanvas(vm) };
    const payload = {};
    for (const k of ['bg', 'canvas']) if (parts[k] !== a.parts[k]) { a.parts[k] = parts[k]; payload[k] = svgUrl(parts[k]); }
    if (Object.keys(payload).length) { ws.send({ event: 'setFeedback', context: ctx, payload }); a.frames++; }
  } else {
    const image = keySvg(vm);
    if (image !== a.image) { a.image = image; ws.send({ event: 'setImage', context: ctx, payload: { image: svgUrl(image) } }); a.frames++; }
  }
  if (a.animating) scheduleRender(ctx, ANIM_MS);
  else if (T.state === 'running') scheduleRender(ctx, Math.max(ANIM_MS, (remaining(now) % 1000) + 15)); // calm: once a second
}
/* Draws the action again no sooner than `gap` ms after its last frame; a shorter gap wins over a pending one.
 * Windows timers tick every ~15.6 ms, so a 33 ms timeout really fires after ~47 ms (21 fps); one 5 ms
 * clock lands on ~31 ms instead (32 fps). */
const due = new Map(); // context -> gap it is waiting for
let frameClock = null;
/* All dials share one touch strip, so everything that moves is drawn in the same tick: when one action is due,
 * every other waiting animation that was not drawn in this tick comes along (one Windows timer step is 15.6 ms,
 * so a threshold of half a frame would leave two actions one step apart for good). Frames that drift apart would make
 * Stream Deck refresh the strip twice as often, and it drops frames (a timer dial + a statistics dial stuttered). */
function frameTick() {
  const now = Date.now();
  let go = false;
  for (const [ctx, gap] of due) {
    const a = actions.get(ctx);
    if (!a) { due.delete(ctx); continue; }
    if (now - a.lastRender >= gap - SLACK) go = true;
  }
  if (go) {
    for (const [ctx, gap] of [...due]) {
      const a = actions.get(ctx);
      if (a && (now - a.lastRender >= gap - SLACK || (gap <= ANIM_MS && now - a.lastRender >= 8))) { due.delete(ctx); render(ctx); }
    }
  }
  if (!due.size) { clearInterval(frameClock); frameClock = null; }
}
function scheduleRender(ctx, gap = ANIM_MS) {
  const a = actions.get(ctx);
  if (!a) return;
  if (Date.now() - a.lastRender >= gap - SLACK) { due.delete(ctx); render(ctx); return; }
  if (!due.has(ctx) || due.get(ctx) > gap) due.set(ctx, gap);
  // 5 ms, not 15: when Windows runs its timers in coarse 15.6 ms steps, a 15 ms interval fires only every ~26 ms and
  // the animation drops to ~23 frames a second.
  if (!frameClock) frameClock = setInterval(frameTick, 5);
}
function renderAll() { for (const ctx of actions.keys()) scheduleRender(ctx); }

/* ------------------------------------------------------------------ */
/* Behaviour                                                           */
/* ------------------------------------------------------------------ */
const HOLD_MS = 600;
function toastAll(textValue) { const now = Date.now(); for (const a of actions.values()) if (a.settings.timer === CUR) a.toast = { text: textValue, at: now }; }

function keyDown(ctx, a) {
  a.pressAt = Date.now(); a.down = true; a.held = false;
  scheduleRender(ctx);
  clearTimeout(a.holdTimer);
  const press = a.settings.press;
  if (press === 'add') { addTime(a.settings.add, false); toastAll(`+${a.settings.add} min`); return; }
  if (press === 'stats') return;
  a.holdTimer = setTimeout(() => {
    use(a.settings.timer);
    if (!a.down) return;
    a.held = true; a.pressAt = Date.now();
    if (press === 'toggle') resetPhase(); else resetCycle();
  }, HOLD_MS);
}
/** Statistics: switch between the 7-day bars and the totals (key press, dial turn / press, strip tap) */
function statsView(ctx, a, view) {
  const next = view || (a.view === 'totals' ? 'week' : 'totals');
  if (next !== (a.view || 'week')) { a.viewFrom = a.view || 'week'; a.view = next; a.viewAt = Date.now(); }
  scheduleRender(ctx);
}
/* Statistics dial: press or tap = totals (and back); turn = move along the days, one day per step, like a mixer */
function statsDial(ctx, a, msg, p) {
  if (msg.event === 'dialRotate') {
    if (!p.ticks) return;
    if (a.view === 'totals') statsView(ctx, a, 'week');
    a.sel = Math.max(0, Math.min(119, (a.sel || 0) - p.ticks)); // clockwise: towards today
    a.selAt = Date.now();
    scheduleRender(ctx);
  } else if (msg.event === 'dialDown' || msg.event === 'touchTap') { a.flashAt = Date.now(); statsView(ctx, a); }
}
function keyUp(ctx, a) {
  clearTimeout(a.holdTimer);
  const wasDown = a.down;
  a.down = false;
  if (!wasDown || a.held) return;
  const press = a.settings.press;
  if (press === 'toggle') toggle();
  else if (press === 'skip') skip();
  else if (press === 'reset') resetPhase();
  else if (press === 'stats') statsView(ctx, a);
}
function dialRotate(ctx, a, p) {
  const ticks = Math.max(-10, Math.min(10, p.ticks || 0));
  if (!ticks) return;
  const before = T.state === 'running' || T.state === 'paused';
  addTime(ticks, true);
  const now = Date.now();
  a.turned = (a.turned && now - a.turnedAt < 900 ? a.turned : 0) + ticks;
  a.turnedAt = now;
  if (before) toastAll(`${a.turned > 0 ? '+' : '−'}${Math.abs(a.turned)} min`);
}
function dialDown(ctx, a) {
  a.flashAt = Date.now(); a.down = true; a.held = false;
  scheduleRender(ctx);
  clearTimeout(a.holdTimer);
  a.holdTimer = setTimeout(() => { use(a.settings.timer); if (a.down) { a.held = true; a.flashAt = Date.now(); resetPhase(); } }, HOLD_MS);
}
function dialUp(ctx, a) {
  clearTimeout(a.holdTimer);
  const wasDown = a.down;
  a.down = false;
  if (wasDown && !a.held) toggle();
}
function touchTap(ctx, a, p) {
  a.flashAt = Date.now();
  if (p.hold) resetCycle(); else skip();
}

/* ------------------------------------------------------------------ */
/* Property inspector                                                  */
/* ------------------------------------------------------------------ */
const piOpen = new Map(); // context -> action UUID with an open inspector
function caps(k) {
  const g = {}, t = {};
  for (const x of GLOBAL_KEYS) g[x] = gs[x];
  for (const x of TIMER_KEYS) t[x] = gs.timers[k][x];
  const st = stats(), names = Object.fromEntries(TIMERS.map((x) => [x, gs.timers[x].name]));
  return { type: 'caps', global: g, timer: k, settings: t, names, preset: presetOf(gs.timers[k]), today: st.today, week: st.week, streak: st.streak, phase: TS[k].phase, state: TS[k].state, done: TS[k].done };
}
function sendCaps(ctx) {
  const a = actions.get(ctx);
  if (a) ws.send({ event: 'sendToPropertyInspector', action: a.action, context: ctx, payload: caps(a.settings.timer) });
}
function sendCapsAll() { if (ws) for (const ctx of piOpen.keys()) sendCaps(ctx); }

function fromInspector(ctx, p) {
  const a = actions.get(ctx);
  use(a ? a.settings.timer : 'A');
  if (p.type === 'refresh') { sendCaps(ctx); return; }
  if (p.type === 'preview') { const g = normGlobal(Object.assign({}, gs, { sound: p.sound, volume: p.volume })); playSound(g.sound, g.volume); return; }
  if (p.type === 'resetToday') { gs.history = Object.assign({}, gs.history, { [dayKey()]: { n: 0, m: 0 } }); regrowStats(); changed(); return; }
  if (p.type === 'clearHistory') { gs.history = {}; regrowStats(); changed(); return; }
  if (p.type === 'testNotify') { showToast('Pomodoro Focus Timer', 'This is how the end of each session is announced.'); return; }
  if (p.type === 'preset') { applyPreset(p.preset, false); return; }
  if (p.type === 'resetCycle') { resetCycle(); return; }
  if (p.type === 'global' && p.patch) {
    // Shared settings go to every timer; lengths, name and auto-start go to this action's timer
    for (const k of GLOBAL_KEYS) if (k in p.patch) gs[k] = p.patch[k];
    const old = Object.assign({}, C), patch = {};
    for (const k of TIMER_KEYS) if (k in p.patch) patch[k] = p.patch[k];
    gs.timers[CUR] = Object.assign(normTimer(Object.assign({}, C, patch)), { run: C.run });
    gs = normGlobal(gs);
    use(CUR);
    // A stopped timer shows the new length right away
    if ((T.state === 'idle' || T.state === 'ready') && C[T.phase] !== old[T.phase]) T.left = T.total = durMs(T.phase);
    if (T.done >= C.every && T.phase !== 'long') T.done = Math.min(T.done, C.every);
    changed();
  }
}

/* ------------------------------------------------------------------ */
/* Stream Deck events                                                  */
/* ------------------------------------------------------------------ */
let pluginUUID = '';
function handle(msg) {
  const ctx = msg.context;
  const p = msg.payload || {};
  if (msg.event === 'didReceiveGlobalSettings') {
    const s = p.settings || {};
    const history = gs.history;
    gs = normGlobal(s);
    use(CUR);
    if (!loaded) { loaded = true; restoreAll(); }
    else gs.history = history; // the plugin owns the countdowns (TS) and the history
    renderAll(); sendCapsAll();
    return;
  }
  if (msg.event === 'systemDidWakeUp') { tick(); renderAll(); return; }
  if (msg.event === 'willAppear') {
    actions.set(ctx, {
      action: msg.action, controller: p.controller, settings: norm(p.settings, msg.action),
      image: null, parts: {}, frames: 0, lastRender: 0, pressAt: 0, flashAt: 0,
      down: false, held: false, holdTimer: null, toast: null, view: 'week', growAt: Date.now()
    });
    render(ctx);
    return;
  }
  const a = actions.get(ctx);
  if (!a) return;
  use(a.settings.timer);
  switch (msg.event) {
    case 'willDisappear': due.delete(ctx); clearTimeout(a.holdTimer); actions.delete(ctx); piOpen.delete(ctx); break;
    case 'didReceiveSettings': a.settings = norm(p.settings, a.action); a.image = null; a.parts = {}; a.growAt = Date.now(); scheduleRender(ctx); if (piOpen.has(ctx)) sendCaps(ctx); break;
    case 'propertyInspectorDidAppear': piOpen.set(ctx, a.action); sendCaps(ctx); break;
    case 'propertyInspectorDidDisappear': piOpen.delete(ctx); break;
    case 'sendToPlugin': fromInspector(ctx, p); break;
    case 'keyDown': keyDown(ctx, a); break;
    case 'keyUp': keyUp(ctx, a); break;
    case 'dialRotate': case 'dialDown': case 'dialUp': case 'touchTap':
      if (a.settings.press === 'stats') statsDial(ctx, a, msg, p);
      else if (msg.event === 'dialRotate') dialRotate(ctx, a, p);
      else if (msg.event === 'dialDown') dialDown(ctx, a);
      else if (msg.event === 'dialUp') dialUp(ctx, a);
      else touchTap(ctx, a, p);
      break;
  }
}

function argv(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; }

function main() {
  const port = argv('-port'), registerEvent = argv('-registerEvent');
  pluginUUID = argv('-pluginUUID');
  log('start', 'port', port);
  use('A');
  for (const k of TIMERS) { use(k); T.left = T.total = durMs('focus'); }
  use('A');
  setInterval(tick, 100);
  ws = new MiniWS(port, {
    onOpen: () => { ws.send({ event: registerEvent, uuid: pluginUUID }); ws.send({ event: 'getGlobalSettings', context: pluginUUID }); },
    onMessage: (t) => { let m; try { m = JSON.parse(t); } catch (_) { return; } handle(m); },
    onClose: () => { log('closed'); process.exit(0); }
  });
}

if (require.main === module) main();
else module.exports = { keySvg, stripSvg, statsSvg, statsStripSvg, PHASES, PRESETS, ICONS, FG, DIM, AMBER, fmt, synth };
