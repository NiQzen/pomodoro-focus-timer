// End-to-end test: runs the built plugin (dist) against a fake Stream Deck WebSocket server.
// Uses session lengths of a few seconds, checks what the keys and the touch strip show, the 30 fps frame clock,
// that a stopped timer sends nothing, that the chime really plays (Windows audio session seen through Volume Mixer
// Dial's mixer-helper.exe, when it is built), and that a running timer survives a plugin restart.
// Usage: node tools/test-e2e.js   (build first: build.ps1)
'use strict';
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'dist', 'com.niqzen.pomodoro.sdPlugin', 'bin');
const ACTION = 'com.niqzen.pomodoro.timer';
const MIXER = path.join(ROOT, '..', 'Volume Mixer Dial', 'build', 'mixer-helper.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, what) => { console.log((ok ? '  ok   ' : '  FAIL ') + what); if (!ok) failures++; };

/* ---------- Fake Stream Deck: WebSocket server ---------- */
class FakeDeck {
  constructor() { this.msgs = []; this.sock = null; this.waiters = []; }
  listen() {
    return new Promise((resolve) => {
      this.server = net.createServer((s) => this._conn(s));
      this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port));
    });
  }
  _conn(s) {
    let buf = Buffer.alloc(0), up = false;
    this.sock = s;
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(buf.slice(0, i).toString())[1].trim();
        const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
        buf = buf.slice(i + 4); up = true;
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + 4 + len) return;
        const mask = buf.slice(off, off + 4), p = Buffer.from(buf.slice(off + 4, off + 4 + len));
        for (let j = 0; j < p.length; j++) p[j] ^= mask[j & 3];
        buf = buf.slice(off + 4 + len);
        const m = JSON.parse(p.toString('utf8')); m.t = Date.now();
        this.msgs.push(m);
        this.waiters = this.waiters.filter((w) => !(w.test(m) && (w.resolve(m), true)));
      }
    });
  }
  send(obj) {
    const p = Buffer.from(JSON.stringify(obj));
    const head = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
    this.sock.write(Buffer.concat([head, p]));
  }
  wait(test, ms = 4000) {
    const found = this.msgs.find(test);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const w = { test, resolve }; this.waiters.push(w);
      setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error('timeout waiting')); }, ms);
    });
  }
  /** Every picture sent for a context (key image, or the strip's canvas layer), oldest first */
  frames(ctx, since = 0) {
    const dec = (url) => Buffer.from(url.split(',')[1], 'base64').toString('utf8');
    return this.msgs.slice(since).filter((m) => m.context === ctx && (m.event === 'setImage' || (m.event === 'setFeedback' && m.payload.canvas)))
      .map((m) => ({ t: m.t, svg: dec(m.event === 'setImage' ? m.payload.image : m.payload.canvas), bg: !!(m.payload && m.payload.bg) }));
  }
  last(ctx) { const f = this.frames(ctx); return f.length ? f[f.length - 1].svg : ''; }
  lastGlobal() { return [...this.msgs].reverse().find((m) => m.event === 'setGlobalSettings'); }
}
const texts = (svg) => [...svg.matchAll(/<text([^>]*)>([^<]*)/g)].map((m) => ({ attr: m[1], t: m[2] }));
/** The time on screen (only fully drawn characters, so a rolling digit doesn't count twice) */
const timeOf = (svg) => texts(svg).filter((x) => /^[0-9:]$/.test(x.t) && !/fill-opacity="0\.\d/.test(x.attr)).map((x) => x.t).join('');
/** The time from the last frame that wasn't in the middle of a digit roll */
function settledTime(deck, ctx) {
  const f = deck.frames(ctx);
  for (let i = f.length - 1; i >= 0; i--) {
    const all = texts(f[i].svg).filter((x) => /^[0-9:]$/.test(x.t));
    if (all.every((x) => !/fill-opacity="0\.\d/.test(x.attr))) return timeOf(f[i].svg);
  }
  return '';
}
const label = (svg) => (texts(svg).find((x) => /^(FOCUS|BREAK|LONG BREAK)$/.test(x.t)) || {}).t || '';
const has = (svg, word) => texts(svg).some((x) => x.t === word);
const secs = (t) => { const [m, s] = t.split(':').map(Number); return m * 60 + s; };
const gap = (fr) => (fr.length > 1 ? (fr[fr.length - 1].t - fr[0].t) / (fr.length - 1) : 999);
/** Median time between frames (only changed pictures are sent, so the mean includes pauses where nothing moved) */
const medGap = (fr) => { const g = fr.slice(1).map((f, i) => f.t - fr[i].t).sort((a, b) => a - b); return g.length ? g[g.length >> 1] : 999; };

function startPlugin(port) {
  return spawn(process.execPath, [path.join(BIN, 'plugin.js'), '-port', String(port), '-pluginUUID', 'PLUGIN', '-registerEvent', 'registerPlugin', '-info', '{}'], { cwd: BIN, stdio: 'inherit' });
}
function audioSessions() {
  const out = execFileSync(MIXER, { input: 'list\n', encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n')[1]).apps || [];
}

const d0 = new Date();
const TODAY = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;
const todayN = (g) => (g && g.payload.history && g.payload.history[TODAY] ? g.payload.history[TODAY].n : 0);
/** Windows notifications this plugin delivered since a time (read from Windows' own notification database) */
function toastsSince(t) {
  const script = "import sys,sqlite3,os,json\np=os.path.join(os.environ['LOCALAPPDATA'],'Microsoft','Windows','Notifications','wpndatabase.db').replace(os.sep,'/')\n" +
    "c=sqlite3.connect('file:'+p+'?mode=ro',uri=True)\nft=int(sys.argv[1])*10000+116444736000000000\n" +
    "print(json.dumps([r[0] for r in c.execute(\"select cast(n.Payload as text) from Notification n join NotificationHandler h on n.HandlerId=h.RecordId where h.PrimaryId='NiQzen.PomodoroFocusTimer' and n.ArrivalTime>?\",(ft,))]))";
  try { return JSON.parse(execFileSync('python', ['-I', '-c', script, String(t)], { encoding: 'utf8' })); } catch (e) { return null; }
}
const SETTINGS = { focus: 0.05, short: 0.05, long: 0.25, every: 2, autoBreak: true, autoFocus: false, sound: 'bell', volume: 10, goal: 3, motion: 'smooth', notify: true };

async function main() {
  if (!fs.existsSync(path.join(BIN, 'plugin.js'))) throw new Error('Build first: build.ps1');
  let deck = new FakeDeck();
  let port = await deck.listen();
  let plugin = startPlugin(port);
  const key = (ctx, ev, payload = {}) => deck.send({ event: ev, action: ACTION, context: ctx, payload });
  const tap = async (ctx, down = 'keyDown', up = 'keyUp', hold = 60) => { key(ctx, down); await sleep(hold); key(ctx, up); };
  try {
    console.log('Registration');
    const reg = await deck.wait((m) => m.event === 'registerPlugin');
    check(reg.uuid === 'PLUGIN', 'plugin registers with its UUID');
    await deck.wait((m) => m.event === 'getGlobalSettings');
    deck.send({ event: 'didReceiveGlobalSettings', payload: { settings: SETTINGS } });

    console.log('Keys and dial appear');
    key('KEY', 'willAppear', { controller: 'Keypad', settings: {} });
    key('SKIP', 'willAppear', { controller: 'Keypad', settings: { press: 'skip' } });
    key('ADD', 'willAppear', { controller: 'Keypad', settings: { press: 'add', add: 2 } });
    key('DIAL', 'willAppear', { controller: 'Encoder', settings: {} });
    await sleep(500);
    check(label(deck.last('KEY')) === 'FOCUS' && timeOf(deck.last('KEY')) === '00:03', `key shows FOCUS 00:03 (${label(deck.last('KEY'))} ${timeOf(deck.last('KEY'))})`);
    check(timeOf(deck.last('DIAL')) === '00:03' && has(deck.last('DIAL'), 'Press to start'), 'touch strip shows 00:03 and "Press to start"');
    check(texts(deck.last('DIAL')).some((x) => x.t === 'Today 0 / 3'), 'strip shows today\'s count and goal');
    check(/<circle cx="17" cy="17"/.test(deck.last('SKIP')), 'skip key has its badge');
    let n0 = deck.msgs.length;
    await sleep(1000);
    check(deck.msgs.length === n0, `stopped timer sends nothing (${deck.msgs.length - n0} messages in 1 s)`);

    console.log('Start: 30 fps while running');
    n0 = deck.msgs.length;
    await tap('KEY');
    await sleep(1000);
    const kf = deck.frames('KEY', n0), sf = deck.frames('DIAL', n0);
    check(kf.length >= 25 && gap(kf) <= 40, `key animates at about 30 fps: ${kf.length} frames in 1 s, one every ${Math.round(gap(kf))} ms`);
    check(sf.length >= 25 && gap(sf) <= 40, `touch strip animates at about 30 fps: ${sf.length} frames, one every ${Math.round(gap(sf))} ms`);
    const bgFrames = deck.msgs.slice(n0).filter((m) => m.context === 'DIAL' && m.payload && m.payload.bg).length;
    check(bgFrames <= 2, `strip background is sent only when the phase changes (${bgFrames} times)`);
    const avg = Math.round(sf.reduce((n, f) => n + f.svg.length, 0) / Math.max(1, sf.length));
    check(avg < 5000, `strip frames stay small: ${avg} bytes`);
    await sleep(400);
    const t1 = settledTime(deck, 'KEY');
    check(t1 === '00:02' || t1 === '00:01', `time counts down (${t1})`);
    check(/ends \d+:\d\d/.test(deck.last('DIAL')), 'strip shows the clock time the session ends');
    const rolled = deck.frames('KEY', n0).some((f) => texts(f.svg).some((x) => /^[0-9]$/.test(x.t) && /fill-opacity="0\.\d/.test(x.attr)));
    check(rolled, 'digits roll when the second changes (old and new digit drawn together)');
    const startedAt = Date.now() - 1500;

    console.log('Focus ends: chime, count, break starts on its own');
    let sawSound = null;
    const soundWatch = (async () => {
      if (!fs.existsSync(MIXER)) return;
      sawSound = false;
      const until = Date.now() + 6000;
      while (Date.now() < until && !sawSound) {
        try { sawSound = audioSessions().some((a) => /powershell\.exe$/i.test(a.id)); } catch (_) {}
        await sleep(150);
      }
    })();
    await deck.wait((m) => m.event === 'setGlobalSettings' && todayN(m) === 1, 5000).catch(() => null);
    const g1 = deck.lastGlobal();
    check(todayN(g1) === 1, 'finished focus session is counted for today (saved in the history)');
    check(g1 && g1.payload.history[TODAY].m > 0, `and its minutes (${g1 && g1.payload.history[TODAY].m})`);
    const warnFrames = deck.frames('KEY').filter((f) => has(f.svg, 'ALMOST DONE'));
    check(warnFrames.length >= 5, `the last part of the session shows ALMOST DONE (${warnFrames.length} frames)`);
    check(warnFrames.some((f) => /#ffb020/i.test(f.svg) || /#f[cdef][a-f0-9]{4}/i.test(f.svg)), 'and the ring turns amber');
    const ops = warnFrames.map((f) => (/ALMOST DONE/.test(f.svg) && f.svg.match(/fill-opacity="([0-9.]+)">ALMOST DONE/) || [])[1]).filter(Boolean);
    check(new Set(ops).size >= 3, `the warning blinks (${new Set(ops).size} different brightness steps)`);
    check(deck.frames('DIAL').some((f) => has(f.svg, 'Almost done')), 'the touch strip says "Almost done"');
    await sleep(300);
    check(label(deck.last('KEY')) === 'BREAK', `key switches to BREAK (${label(deck.last('KEY'))})`);
    check(g1 && g1.payload.timers.A.run.state === 'running' && g1.payload.timers.A.run.phase === 'short', 'break started on its own (auto-start breaks)');
    const burstFrames = deck.frames('KEY').slice(-30).filter((f) => (f.svg.match(/#FFD166/g) || []).length >= 3).length;
    check(burstFrames > 0, 'finished focus session plays the burst animation');
    check(texts(deck.last('DIAL')).some((x) => x.t === 'Today 1 / 3'), 'strip shows Today 1 / 3');
    await soundWatch;
    if (sawSound === null) console.log('  skip  chime check (Volume Mixer Dial\\build\\mixer-helper.exe not built)');
    else check(sawSound, 'the chime really plays (a Windows audio session appears while it sounds)');
    await sleep(1500);
    const t1s = toastsSince(startedAt);
    if (t1s === null) console.log('  skip  notification check (could not read the Windows notification database)');
    else check(t1s.some((x) => /Focus session done/.test(x) && /break has started/.test(x) && /Today: 1 of 3/.test(x)), `Windows shows the notification "Focus session done … Today: 1 of 3" (${t1s.length} found)`);

    console.log('Break ends: next focus session waits for a press');
    await deck.wait((m) => m.event === 'setGlobalSettings' && m.payload.timers.A.run.phase === 'focus' && m.payload.timers.A.run.state === 'ready', 6000).catch(() => null);
    await sleep(300);
    check(label(deck.last('KEY')) === 'FOCUS' && has(deck.last('KEY'), 'READY'), 'key shows FOCUS + READY');
    n0 = deck.msgs.length;
    await sleep(500);
    check(deck.frames('KEY', n0).length >= 12, 'ready key pulses (animated) to get attention');

    console.log('Pause and resume');
    await tap('KEY');
    await sleep(1200);
    await tap('KEY');
    await sleep(400);
    check(has(deck.last('KEY'), 'PAUSED') && has(deck.last('DIAL'), 'Paused'), 'key shows PAUSED, strip shows Paused');
    const tp = settledTime(deck, 'KEY');
    n0 = deck.msgs.length;
    await sleep(1200);
    check(deck.msgs.length === n0, `paused timer sends nothing (${deck.msgs.slice(n0).map((m) => m.context + ':' + m.event).join(', ') || 'no messages'})`);
    check(settledTime(deck, 'KEY') === tp && tp === '00:02', `time stays where it was paused (${tp})`);

    console.log('Hold = reset');
    await tap('KEY', 'keyDown', 'keyUp', 800);
    await sleep(400);
    check(timeOf(deck.last('KEY')) === '00:03' && !has(deck.last('KEY'), 'PAUSED'), `holding the key resets the session (${timeOf(deck.last('KEY'))})`);
    check(deck.lastGlobal().payload.timers.A.run.state === 'idle', 'timer is stopped after the reset');

    console.log('Dial');
    key('DIAL', 'dialRotate', { ticks: 2, pressed: false });
    await sleep(1200);
    check(timeOf(deck.last('KEY')) === '02:00', `turning a stopped dial sets the focus length in whole minutes (${timeOf(deck.last('KEY'))})`);
    check(deck.lastGlobal().payload.timers.A.focus === 2, `new length is saved in the settings (${deck.lastGlobal().payload.timers.A.focus})`);
    key('DIAL', 'dialRotate', { ticks: -2, pressed: false });
    await sleep(1000);
    check(Math.abs(deck.lastGlobal().payload.timers.A.focus - 1) < 0.001 && timeOf(deck.last('KEY')) === '01:00', `turning back (whole minutes, at least 1): ${timeOf(deck.last('KEY'))}`);
    deck.send({ event: 'sendToPlugin', action: ACTION, context: 'KEY', payload: { type: 'global', patch: { focus: 0.05 } } });
    await sleep(300);
    await tap('DIAL', 'dialDown', 'dialUp');
    await sleep(500);
    check(deck.lastGlobal().payload.timers.A.run.state === 'running', 'dial press starts the timer');
    n0 = deck.msgs.length;
    key('DIAL', 'dialRotate', { ticks: 1, pressed: false });
    await sleep(300);
    check(secs(timeOf(deck.last('KEY'))) >= 60, `turning while it runs adds a minute (${timeOf(deck.last('KEY'))})`);
    check(deck.frames('DIAL', n0).some((f) => texts(f.svg).some((x) => x.t === '+1 min')), 'strip shows "+1 min"');
    await tap('ADD');
    await sleep(300);
    check(secs(timeOf(deck.last('KEY'))) >= 180, `add key adds its 2 minutes (${timeOf(deck.last('KEY'))})`);
    await tap('DIAL', 'dialDown', 'dialUp', 800);
    await sleep(300);
    check(timeOf(deck.last('KEY')) === '00:03' && deck.lastGlobal().payload.timers.A.run.state === 'idle', 'holding the dial resets the session');
    key('DIAL', 'touchTap', { hold: false, tapPos: [100, 50] });
    await sleep(800);
    check(label(deck.last('KEY')) === 'BREAK', 'tapping the strip skips to the break');
    check(deck.lastGlobal().payload.history[TODAY].n === 1, 'a skipped session is not counted');
    await tap('SKIP');
    await sleep(800);
    check(label(deck.last('KEY')) === 'FOCUS', 'skip key goes back to focus');
    key('DIAL', 'touchTap', { hold: true, tapPos: [100, 50] });
    await sleep(500);
    check(deck.lastGlobal().payload.timers.A.run.done === 0 && label(deck.last('KEY')) === 'FOCUS', 'touch and hold starts over from the first focus session');

    console.log('Long break after every 2 focus sessions');
    deck.send({ event: 'sendToPlugin', action: ACTION, context: 'KEY', payload: { type: 'global', patch: { focus: 0.05, autoFocus: true } } });
    await sleep(200);
    await tap('KEY');
    await deck.wait((m) => m.event === 'setGlobalSettings' && m.payload.timers.A.run.phase === 'long', 14000).catch(() => null);
    await sleep(200);
    check(label(deck.last('KEY')) === 'LONG BREAK', `after 2 focus sessions comes the LONG BREAK (${label(deck.last('KEY'))})`);
    check(todayN(deck.lastGlobal()) === 3, `today's count: ${todayN(deck.lastGlobal())}`);
    check(texts(deck.last('DIAL')).some((x) => x.t === 'Today 3 / 3' && /#FFD166/.test(x.attr)), 'reaching the daily goal turns the count gold');

    console.log('Statistics key');
    deck.send({ event: 'willAppear', action: 'com.niqzen.pomodoro.stats', context: 'STATS', payload: { controller: 'Keypad', settings: {} } });
    key('OLD', 'willAppear', { controller: 'Keypad', settings: { press: 'stats' } });
    await sleep(150);
    const growing = deck.frames('STATS').length;
    await sleep(1000);
    const st = deck.last('STATS');
    check(has(st, '7 DAYS') && has(st, '3'), 'stats key shows the last 7 days with 3 sessions');
    check(deck.frames('STATS').length >= 10 && growing >= 1 && medGap(deck.frames('STATS')) <= 40, `bars grow in at 30 fps (${deck.frames('STATS').length} changed frames, median gap ${Math.round(medGap(deck.frames('STATS')))} ms)`);
    check(/stroke-dasharray/.test(st), 'daily goal line is drawn');
    check(label(deck.last('OLD')) !== '' && !has(deck.last('OLD'), '7 DAYS'), 'the timer action itself stays a timer (statistics is its own action)');
    key('OLD', 'willDisappear');
    n0 = deck.msgs.length;
    await sleep(600);
    check(deck.frames('STATS', n0).length === 0, 'a settled stats key sends nothing while the timer runs');
    await tap('STATS');
    await sleep(1000);
    const tot = deck.last('STATS');
    check(deck.frames('STATS').some((f) => has(f.svg, 'STREAK') && has(f.svg, '7 DAYS') && /opacity="0\.\d/.test(f.svg) && /translate\(-/.test(f.svg)), 'the key slides from the bars to the totals');
    check(has(tot, 'TODAY') && has(tot, 'STREAK') && has(tot, 'day') && texts(tot).filter((x) => x.t === '3').length >= 2, 'press: today 3, last 7 days 3 and a 1-day streak');
    check(texts(tot).some((x) => x.t === '3' && /font-size="27"/.test(x.attr)), 'totals are drawn big (27 px numbers fill the key)');
    key('STATS', 'willDisappear');

    console.log('Statistics on a dial');
    deck.send({ event: 'willAppear', action: 'com.niqzen.pomodoro.stats', context: 'SDIAL', payload: { controller: 'Encoder', settings: {} } });
    await sleep(1100);
    const sd = deck.last('SDIAL');
    check(has(sd, 'TODAY') && has(sd, '3') && /stroke-dasharray/.test(sd) && texts(sd).filter((x) => /^[SMTWF]$/.test(x.t)).length === 7, 'touch strip: today selected (3 sessions) next to the bars and the goal line');
    check(deck.frames('SDIAL').length >= 10 && medGap(deck.frames('SDIAL')) <= 40, `strip bars grow in at 30 fps (${deck.frames('SDIAL').length} changed frames, median gap ${Math.round(medGap(deck.frames('SDIAL')))} ms)`);
    const sbg = deck.msgs.filter((m) => m.context === 'SDIAL' && m.payload && m.payload.bg).length;
    check(sbg === 1, `strip background sent once (${sbg})`);
    const timerBefore = deck.lastGlobal().payload.timers.A.run;
    const leftLabel = (svg) => (texts(svg).find((x) => /^(TODAY|YESTERDAY|[A-Z]{3} \d+)$/.test(x.t)) || {}).t || '';
    n0 = deck.msgs.length;
    key('SDIAL', 'dialRotate', { ticks: -1, pressed: false });
    await sleep(600);
    check(leftLabel(deck.last('SDIAL')) === 'YESTERDAY' && texts(deck.last('SDIAL')).some((x) => x.t === '0'), `turning back one step selects yesterday (${leftLabel(deck.last('SDIAL'))}, 0 sessions)`);
    check(deck.frames('SDIAL', n0).length >= 6, `the selected bar moves with a short animation (${deck.frames('SDIAL', n0).length} frames)`);
    key('SDIAL', 'dialRotate', { ticks: -6, pressed: false });
    await sleep(600);
    const wk = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'], d7 = new Date(Date.now() - 7 * 86400000);
    check(leftLabel(deck.last('SDIAL')) === `${wk[d7.getDay()]} ${d7.getDate()}`, `7 days back: ${leftLabel(deck.last('SDIAL'))}`);
    n0 = deck.msgs.length;
    key('SDIAL', 'dialRotate', { ticks: -1, pressed: false });
    await sleep(80);
    const mid = deck.frames('SDIAL', n0);
    check(mid.length > 0, 'past the 7th day the row of bars slides along');
    await sleep(500);
    key('SDIAL', 'dialRotate', { ticks: 20, pressed: false });
    await sleep(600);
    check(leftLabel(deck.last('SDIAL')) === 'TODAY', 'turning forward stops at today');
    n0 = deck.msgs.length;
    key('SDIAL', 'dialDown'); await sleep(60); key('SDIAL', 'dialUp');
    await sleep(150);
    const during = deck.frames('SDIAL', n0).slice(-1)[0];
    check(during && has(during.svg, 'STREAK') && has(during.svg, 'TODAY') && /translate\(-?\d/.test(during.svg), 'pressing the dial slides to the totals (both views drawn mid-way)');
    await sleep(600);
    const tt = deck.last('SDIAL');
    check(has(tt, 'STREAK') && has(tt, '7 DAYS') && (tt.match(/<g text-anchor="middle"/g) || []).length === 3 && (tt.match(/font-size="(?:3\d|2\d)/g) || []).length === 3, 'totals: today, 7 days and streak in three centred columns');
    check(deck.frames('SDIAL', n0).length >= 12, `the switch is animated at 30 fps (${deck.frames('SDIAL', n0).length} frames)`);
    const swF = deck.frames('SDIAL', n0), swGap = gap(swF), swMax = Math.max(...swF.map((f) => f.svg.length));
    check(swGap <= 40, `view change frames come every ${Math.round(swGap)} ms`);
    check(swMax <= 2600, `view change frames stay small, like the timer strip (largest ${swMax} bytes)`);
    // The timer dial (running) and the statistics dial share the strip: their frames must go out in the same tick
    const tf = deck.frames('DIAL', n0).map((f) => f.t);
    const together = swF.filter((f) => tf.some((t) => Math.abs(t - f.t) <= 4)).length;
    check(tf.length >= 8 && together >= swF.length * 0.8, `timer dial and statistics dial frames go out together (${together} of ${swF.length} within 4 ms)`);
    key('SDIAL', 'touchTap', { hold: false, tapPos: [100, 50] });
    await sleep(800);
    check(!has(deck.last('SDIAL'), 'STREAK') && leftLabel(deck.last('SDIAL')) === 'TODAY', 'tapping the strip slides back to the bars');
    key('SDIAL', 'touchTap', { hold: false, tapPos: [100, 50] });
    await sleep(700);
    key('SDIAL', 'dialRotate', { ticks: -2, pressed: false });
    await sleep(800);
    check(!has(deck.last('SDIAL'), 'STREAK') && leftLabel(deck.last('SDIAL')) !== 'TODAY', 'turning while the totals show goes back to the days');
    n0 = deck.msgs.length;
    await sleep(500);
    check(deck.frames('SDIAL', n0).length === 0, 'a settled statistics dial sends nothing');
    const timerAfter = deck.lastGlobal().payload.timers.A.run;
    check(timerAfter.state === timerBefore.state && timerAfter.endAt === timerBefore.endAt && timerAfter.done === timerBefore.done, 'the statistics dial never touches the timer (no pause, no reset, no skip)');
    key('SDIAL', 'willDisappear');

    console.log('Plugin restart keeps the running timer');
    await sleep(500);
    const saved = deck.lastGlobal().payload;
    const leftBefore = saved.timers.A.run.endAt - Date.now();
    deck.sock.destroy();
    await sleep(300);
    plugin.kill();
    deck.server.close();
    deck = new FakeDeck(); port = await deck.listen(); plugin = startPlugin(port);
    await deck.wait((m) => m.event === 'getGlobalSettings');
    deck.send({ event: 'didReceiveGlobalSettings', payload: { settings: saved } });
    key('KEY', 'willAppear', { controller: 'Keypad', settings: {} });
    await sleep(400);
    const tAfter = secs(settledTime(deck, 'KEY'));
    check(label(deck.last('KEY')) === 'LONG BREAK' && tAfter > 0 && tAfter <= Math.ceil(leftBefore / 1000), `still in the long break, counting down (${settledTime(deck, 'KEY')})`);
    check(deck.frames('KEY').length >= 8, 'and still animating after the restart');

    console.log('Property inspector and settings');
    key('KEY', 'propertyInspectorDidAppear');
    const caps = await deck.wait((m) => m.event === 'sendToPropertyInspector');
    check(caps.payload.settings.every === 2 && caps.payload.today.n === 3 && caps.payload.week.n === 3 && caps.payload.streak === 1, 'inspector gets the settings, today, the last 7 days and the streak');
    check(caps.payload.global.warn === true && caps.payload.global.warnSound === false && caps.payload.global.notify === true, 'last-minute warning on, its sound off by default; notifications on');
    key('KEY', 'sendToPlugin', { type: 'global', patch: { motion: 'calm', focus: 0.5 } });
    key('KEY', 'sendToPlugin', { type: 'resetCycle' }); // a 30 s focus session runs through the whole measurement
    await sleep(200);
    await tap('KEY');
    await sleep(900);
    n0 = deck.msgs.length;
    await sleep(2100);
    const calm = deck.frames('KEY', n0).length;
    check(calm >= 2 && calm <= 4, `calm animation: only a few frames a second (${calm} in 2.1 s)`);
    key('KEY', 'sendToPlugin', { type: 'resetToday' });
    await sleep(300);
    check(todayN(deck.lastGlobal()) === 0, 'reset today\'s count');
    key('KEY', 'didReceiveSettings', { settings: { press: 'reset' } });
    await sleep(300);
    check(/<circle cx="17" cy="17"/.test(deck.last('KEY')), 'key redraws with the reset badge after a settings change');
    key('KEY', 'sendToPlugin', { type: 'global', patch: { long: 0.05, motion: 'smooth' } });
    key('KEY', 'willDisappear');
    await sleep(300);
    n0 = deck.msgs.length;
    await sleep(500);
    check(deck.msgs.slice(n0).every((m) => m.context !== 'KEY' || m.event === 'setGlobalSettings'), 'a removed key gets no more frames');

    console.log('Presets (in the settings)');
    key('KEY', 'willAppear', { controller: 'Keypad', settings: {} });
    key('KEY', 'sendToPlugin', { type: 'preset', preset: 'long' });
    await sleep(500);
    let gp = deck.lastGlobal().payload.timers.A;
    check(gp.focus === 50 && gp.short === 10 && gp.long === 30 && gp.every === 2 && gp.run.state === 'idle' && gp.run.phase === 'focus', 'choosing Long 50/10: lengths change, back to the first focus session');
    check(timeOf(deck.last('KEY')) === '50:00', `the key shows 50:00 (${timeOf(deck.last('KEY'))})`);
    key('KEY', 'propertyInspectorDidAppear');
    await sleep(300);
    check(deck.msgs.filter((m) => m.event === 'sendToPropertyInspector').pop().payload.preset === 'long', 'inspector shows the preset in use');
    key('KEY', 'sendToPlugin', { type: 'global', patch: { focus: 45 } });
    await sleep(300);
    check(deck.msgs.filter((m) => m.event === 'sendToPropertyInspector').pop().payload.preset === 'custom', 'changing a length makes it Custom');
    key('KEY', 'sendToPlugin', { type: 'preset', preset: 'classic' });
    await sleep(300);
    gp = deck.lastGlobal().payload.timers.A;
    check(gp.focus === 25 && gp.every === 4 && timeOf(deck.last('KEY')) === '25:00', 'Classic 25/5 again');
    key('KEY', 'willDisappear');

    console.log('Several timers (A–D), each on its own');
    const t0 = Date.now() - 500;
    key('TA', 'willAppear', { controller: 'Keypad', settings: { timer: 'A' } });
    key('TB', 'willAppear', { controller: 'Keypad', settings: { timer: 'B' } });
    key('TB2', 'willAppear', { controller: 'Encoder', settings: { timer: 'B' } });
    await sleep(300);
    key('TB', 'sendToPlugin', { type: 'global', patch: { name: 'Study', focus: 0.1, autoBreak: true } });
    await sleep(400);
    let gt = deck.lastGlobal().payload.timers;
    check(gt.B.name === 'Study' && Math.abs(gt.B.focus - 0.1) < 1e-9 && gt.A.focus === 25 && gt.A.name === '', 'timer B gets its own name and length; timer A keeps 25 min');
    check(timeOf(deck.last('TA')) === '25:00' && timeOf(deck.last('TB')) === '00:06', `keys show their own timers (A ${timeOf(deck.last('TA'))}, B ${timeOf(deck.last('TB'))})`);
    check(has(deck.last('TB'), 'STUDY') && !has(deck.last('TA'), 'STUDY'), 'the timer B key shows its name');
    check(texts(deck.last('TB2')).some((x) => x.t === 'STUDY'), 'and so does a dial on timer B');
    key('TA', 'propertyInspectorDidAppear');
    await sleep(200);
    const capA = deck.msgs.filter((m) => m.event === 'sendToPropertyInspector' && m.context === 'TA').pop().payload;
    check(capA.timer === 'A' && capA.settings.focus === 25 && capA.names.B === 'Study', 'inspector of a timer A key shows timer A settings and the other timers\' names');
    await tap('TA');
    await sleep(400);
    gt = deck.lastGlobal().payload.timers;
    check(gt.A.run.state === 'running' && gt.B.run.state === 'idle', 'starting timer A leaves timer B stopped');
    await tap('TB');
    await sleep(300);
    await tap('TA');
    await sleep(400);
    gt = deck.lastGlobal().payload.timers;
    check(gt.A.run.state === 'paused' && gt.B.run.state === 'running', 'pausing A does not pause B');
    const aLeft = gt.A.run.left;
    await sleep(1200);
    check(deck.lastGlobal().payload.timers.A.run.left === aLeft && /^00:0[0-5]$/.test(settledTime(deck, 'TB')), `A stays paused while B counts down (B ${settledTime(deck, 'TB')})`);
    check(timeOf(deck.last('TB2')) === settledTime(deck, 'TB') || Math.abs(secs(timeOf(deck.last('TB2'))) - secs(settledTime(deck, 'TB'))) <= 1, 'the timer B dial follows the timer B key');
    await deck.wait((m) => m.event === 'setGlobalSettings' && m.payload.timers.B.run.phase === 'short', 8000).catch(() => null);
    await sleep(1800);
    gt = deck.lastGlobal().payload.timers;
    check(gt.B.run.phase === 'short' && gt.A.run.phase === 'focus' && gt.A.run.state === 'paused', 'B finishes its focus session and starts its break; A is untouched');
    const tb = toastsSince(t0);
    if (tb === null) console.log('  skip  notification check');
    else check(tb.some((x) => /Study: Focus session done/.test(x)), `the notification names the timer ("Study: Focus session done", ${tb.length} found)`);
    key('TB2', 'touchTap', { hold: true, tapPos: [100, 50] });
    await sleep(300);
    check(deck.lastGlobal().payload.timers.B.run.phase === 'focus' && deck.lastGlobal().payload.timers.A.run.state === 'paused', 'starting B over from its dial does not touch A');
    key('TA', 'sendToPlugin', { type: 'resetCycle' });
    key('TB', 'sendToPlugin', { type: 'global', patch: { name: '' } });
    await sleep(300);
    key('TB', 'didReceiveSettings', { settings: { timer: 'A' } });
    await sleep(300);
    check(timeOf(deck.last('TB')) === timeOf(deck.last('TA')), 'switching a key to timer A in its settings shows timer A');
    for (const c of ['TA', 'TB', 'TB2']) key(c, 'willDisappear');

    console.log('Last-minute sound (off by default, real sound check)');
    if (!fs.existsSync(MIXER)) console.log('  skip  (Volume Mixer Dial\\build\\mixer-helper.exe not built)');
    else {
      const T0 = Date.now();
      key('W', 'willAppear', { controller: 'Keypad', settings: {} });
      // 15 s focus: the warning starts 3 s before the end. Is there any sound before the end chime?
      const watch = async (ms) => { const until = Date.now() + ms; while (Date.now() < until) { try { if (audioSessions().some((a) => /powershell\.exe$/i.test(a.id))) return true; } catch (_) {} await sleep(120); } return false; };
      key('W', 'sendToPlugin', { type: 'global', patch: { focus: 0.25, autoBreak: false, warnSound: false } });
      await sleep(4000); // let the earlier chimes finish
      await tap('W');
      await sleep(11500);
      const quiet = await watch(3000);
      check(!quiet, 'warning sound off (default): no sound in the last minute');
      await sleep(4000);
      key('W', 'sendToPlugin', { type: 'global', patch: { warnSound: true } });
      key('W', 'sendToPlugin', { type: 'resetCycle' }); // back to a focus session
      await sleep(300);
      await tap('W');
      await sleep(11500);
      const heard = await watch(3200);
      check(heard, 'warning sound on: a soft sound plays before the session ends');
      key('W', 'willDisappear');
    }

    console.log('Sound files');
    const synth = require(path.join(BIN, 'plugin.js')).synth;
    for (const k of ['bell', 'chime', 'digital', 'soft']) {
      const w = synth(k, 80), n = (w.length - 44) / 2;
      let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(w.readInt16LE(44 + i * 2)));
      check(w.toString('ascii', 0, 4) === 'RIFF' && peak > 15000 && peak < 32767, `${k}: valid WAV, peak ${peak}`);
    }
  } finally {
    deck.sock && deck.sock.destroy();
    await sleep(300);
    plugin.kill();
    deck.server.close();
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
