// Draws the Pomodoro Focus Timer logo: a smiling pixel-art tomato inside a red countdown ring with a grey track,
// and two yellow "ding" sparks. The design follows the reference the user picked (logo-options/chatgpt-reference.webp),
// redrawn here pixel by pixel on a grid so every size stays sharp.
// Usage: node tools/make-icons.js
// Writes: src/imgs/plugin-icon(.png|@2x.png)    no tile (the Stream Deck app and Windows toasts draw their own background)
//         src/imgs/category-icon(.png|@2x.png)  one-color white glyph on a 28 px grid
//         store-images/logo.svg, logo-1024.png, icon-288.png  (on the dark tile)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const IMGS = path.join(ROOT, 'src', 'imgs');
const STORE = path.join(ROOT, 'store-images');
const WORK = path.join(os.tmpdir(), 'pomodoro-icons');
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(STORE, { recursive: true });
const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));

const lerp = (a, b, t) => a + (b - a) * t;
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const mix = (c1, c2, t) => '#' + hex(c1).map((v, i) => Math.round(lerp(v, hex(c2)[i], t)).toString(16).padStart(2, '0')).join('').toUpperCase();
// Angle of a pixel centre around (cx, cy): 0 = right, 90 = down (clockwise), in 0..360
const ang = (x, y, cx, cy) => ((Math.atan2(y - cy, x - cx) * 180) / Math.PI + 360) % 360;

class Grid {
  constructor(n) { this.n = n; this.px = Array.from({ length: n }, () => Array(n).fill(null)); }
  set(x, y, c) { if (x >= 0 && y >= 0 && x < this.n && y < this.n) this.px[y][x] = c; }
  get(x, y) { return x >= 0 && y >= 0 && x < this.n && y < this.n ? this.px[y][x] : null; }
  each(fn) { for (let y = 0; y < this.n; y++) for (let x = 0; x < this.n; x++) fn(x + 0.5, y + 0.5, x, y); }
  // One <rect> per horizontal run of the same colour
  svg(extra = '') {
    let r = '';
    for (let y = 0; y < this.n; y++) for (let x = 0; x < this.n;) {
      const c = this.px[y][x];
      let e = x + 1;
      while (e < this.n && this.px[y][e] === c) e++;
      if (c) {
        const [col, op] = c.split('@');
        r += `<rect x="${x}" y="${y}" width="${e - x}" height="1" fill="${col}"${op ? ` fill-opacity="${op}"` : ''}/>`;
      }
      x = e;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.n} ${this.n}" shape-rendering="crispEdges">${extra}${r}</svg>`;
  }
}

/* ---------- colour logo, 48 x 48 ---------- */
const N = 48;
const C = { cx: 24, cy: 25, rOut: 19, rIn: 14.6 };           // ring
const T = { cx: 24, cy: 27.4, rx: 10.6, ry: 9.4 };           // tomato body
const RED_FROM = 284, RED_TO = 180 + 360;                    // red arc: just right of 12 o'clock, clockwise round to 9 o'clock

function logo(tile) {
  const g = new Grid(N);

  // Tile: rounded square, pixel-stepped corners, flat near-black with a faint lighter top
  if (tile) {
    const R = 10;
    g.each((x, y, ix, iy) => {
      const qx = Math.max(R - x, x - (N - R), 0), qy = Math.max(R - y, y - (N - R), 0);
      if (qx * qx + qy * qy > R * R) return;
      const edge = qx * qx + qy * qy > (R - 1.1) ** 2 || ix === 0 || iy === 0 || ix === N - 1 || iy === N - 1;
      g.set(ix, iy, edge ? '#26262C' : iy < 3 ? '#1B1B20' : '#141417');
    });
  }

  // Ring: grey track first, then the red arc with round caps; lighter outer row, darker inner row
  const mid = (C.rOut + C.rIn) / 2, half = (C.rOut - C.rIn) / 2;
  const inRed = (a) => { const t = a < RED_FROM ? a + 360 : a; return t >= RED_FROM && t <= RED_TO; };
  const redAt = (a, d) => {
    const t = ((a < RED_FROM ? a + 360 : a) - RED_FROM) / (RED_TO - RED_FROM);   // 0 at the top start, 1 at the end
    const base = t < 0.5 ? mix('#FF7444', '#FF4A36', t * 2) : mix('#FF4A36', '#F2343A', (t - 0.5) * 2);
    if (d > mid + half * 0.45) return mix(base, '#FFB07A', 0.45);
    if (d < mid - half * 0.45) return mix(base, '#B81E2E', 0.45);
    return base;
  };
  const caps = [RED_FROM, RED_TO].map((a) => [C.cx + mid * Math.cos((a * Math.PI) / 180), C.cy + mid * Math.sin((a * Math.PI) / 180)]);
  g.each((x, y, ix, iy) => {
    const d = Math.hypot(x - C.cx, y - C.cy), a = ang(x, y, C.cx, C.cy);
    const onBand = d <= C.rOut && d >= C.rIn;
    const onCap = caps.some(([px, py]) => Math.hypot(x - px, y - py) <= half + 0.15);
    if (onBand && !inRed(a)) g.set(ix, iy, d > mid + half * 0.45 ? '#4A4A55' : d < mid - half * 0.45 ? '#2E2E36' : '#3C3C46');
    if ((onBand && inRed(a)) || onCap) g.set(ix, iy, redAt(onBand && inRed(a) ? a : (Math.hypot(x - caps[0][0], y - caps[0][1]) < 4 ? RED_FROM : RED_TO), d));
  });

  // Tomato body: soft light from the top-left, darker rim at the bottom-right, a dark outline
  const inBody = (x, y) => ((x - T.cx) / T.rx) ** 2 + ((y - T.cy) / T.ry) ** 2 <= 1;
  g.each((x, y, ix, iy) => {
    if (!inBody(x, y)) return;
    const nx = (x - T.cx) / T.rx, ny = (y - T.cy) / T.ry, r = Math.hypot(nx, ny);
    const l = -(nx * 0.55 + ny * 0.75);
    let c = '#FF4B33';
    if (l > 0.42) c = '#FF7650';
    else if (l > 0.12) c = '#FF5E3E';
    if (l < -0.3) c = '#EE3A2C';
    if (l < -0.55 && r > 0.72) c = '#CC2526';
    g.set(ix, iy, c);
  });
  g.each((x, y, ix, iy) => {
    if (inBody(x, y)) return;
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inBody(x + dx, y + dy))) g.set(ix, iy, '#3A0C0E');
  });

  // Shine: a small cream block on the upper left
  for (const [x, y] of [[17, 22], [18, 22], [16, 23], [17, 23], [18, 23], [16, 24], [17, 24]]) g.set(x, y, '#FFE9DC');
  g.set(19, 22, '#FFB59A'); g.set(16, 25, '#FFB59A');

  // Leaves: a five-point star on top, with a short stem (pixel map, x from 16, y from 14)
  const LEAF = [
    '.......kk.......',
    '.......kGk......',
    '......kgGk......',
    '.kkk..kgGk..kkk.',
    'kgggkkkgGkkkgGGk',
    'kkgggggGGGGGGGkk',
    '.kkggggGGGGGGkk.',
    '...kkgggGGGkk...',
    '...kgggkkGGGk...',
    '..kggkk..kkGGk..',
    '..kkk......kkk..',
  ];
  const LC = { k: '#123A12', g: '#4FCB34', G: '#2E9E2A' };
  LEAF.forEach((row, j) => [...row].forEach((ch, i) => { if (LC[ch]) g.set(16 + i, 14 + j, LC[ch]); }));
  // Highlights on the left leaves
  for (const [x, y] of [[17, 18], [18, 18], [19, 19], [20, 19], [23, 16]]) g.set(x, y, '#8BEA5A');

  // Face: two eyes with a white glint, a small smile, pink cheeks
  for (const ex of [19, 27]) {
    for (let j = 0; j < 3; j++) { g.set(ex, 27 + j, '#1A0808'); g.set(ex + 1, 27 + j, '#1A0808'); }
    g.set(ex, 27, '#FFFFFF');
  }
  for (const [x, y] of [[22, 31], [23, 32], [24, 32], [25, 31]]) g.set(x, y, '#1A0808');
  for (const [x, y] of [[16, 31], [17, 31], [30, 31], [31, 31]]) g.set(x, y, '#FF9DB4');

  // Sparks: two short yellow dashes at the top-left ("ding")
  // (thick round-ended dashes: every pixel within 1.25 of the segment; the lower-right side a shade darker)
  const spark = (x1, y1, x2, y2) => g.each((x, y, ix, iy) => {
    const vx = x2 - x1, vy = y2 - y1, t = Math.max(0, Math.min(1, ((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy)));
    const px = x1 + vx * t, py = y1 + vy * t;
    if (Math.hypot(x - px, y - py) <= 1.25) g.set(ix, iy, (x - px) * vy - (y - py) * vx < -0.4 || t > 0.8 ? '#FF9F1C' : '#FFCB2A');
  });
  spark(5.2, 10.2, 8.2, 13);
  spark(11.2, 4.4, 12.6, 7.8);
  return g;
}

/* ---------- one-color category icon, 28 x 28 ---------- */
function mono() {
  const n = 28, g = new Grid(n);
  const cx = 14, cy = 14.4, rO = 12.6, rI = 9.4, mid = (rO + rI) / 2, half = (rO - rI) / 2;
  const caps = [RED_FROM, RED_TO].map((a) => [cx + mid * Math.cos((a * Math.PI) / 180), cy + mid * Math.sin((a * Math.PI) / 180)]);
  g.each((x, y, ix, iy) => {
    const d = Math.hypot(x - cx, y - cy), a = ang(x, y, cx, cy), t = a < RED_FROM ? a + 360 : a;
    const red = t >= RED_FROM && t <= RED_TO;
    if (d <= rO && d >= rI) g.set(ix, iy, red ? '#FFFFFF' : '#FFFFFF@0.4');
    if (caps.some(([px, py]) => Math.hypot(x - px, y - py) <= half + 0.1)) g.set(ix, iy, '#FFFFFF');
  });
  // Tomato: white body, the leaf and the eyes cut out
  g.each((x, y, ix, iy) => { if (((x - 14) / 6.6) ** 2 + ((y - 16) / 5.8) ** 2 <= 1) g.set(ix, iy, '#FFFFFF'); });
  for (const [x, y] of [[13, 8], [13, 9], [14, 9], [13, 10], [14, 10], [10, 10], [11, 10], [16, 10], [17, 10], [12, 11], [13, 11], [14, 11], [15, 11]]) g.set(x, y, '#FFFFFF');
  for (const [x, y] of [[11, 12], [12, 12], [15, 12], [16, 12], [13, 12], [14, 12]]) g.set(x, y, null);
  for (const [x, y] of [[11, 15], [11, 16], [16, 15], [16, 16]]) g.set(x, y, null);
  return g;
}

function render(svg, png, size) {
  const html = path.join(WORK, `icon-${size}.html`);
  fs.writeFileSync(html, `<!doctype html><html><body style="margin:0;background:transparent">` +
    `<img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" style="width:${size}px;height:${size}px;display:block;image-rendering:pixelated"></body></html>`);
  try { fs.unlinkSync(png); } catch {}
  execFileSync(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${size},${size}`,
    '--virtual-time-budget=1500', `--user-data-dir=${path.join(WORK, 'edge')}`, '--default-background-color=00000000',
    `--screenshot=${png}`, 'file:///' + html.replace(/\\/g, '/')], { stdio: 'ignore' });
  if (!fs.existsSync(png)) throw new Error('render failed: ' + png);
  console.log('wrote', path.relative(ROOT, png));
}

const onTile = logo(true).svg(), bare = logo(false).svg(), cat = mono().svg();
fs.writeFileSync(path.join(STORE, 'logo.svg'), onTile);
fs.writeFileSync(path.join(STORE, 'category-icon.svg'), cat);
render(bare, path.join(IMGS, 'plugin-icon.png'), 256);
render(bare, path.join(IMGS, 'plugin-icon@2x.png'), 512);
render(cat, path.join(IMGS, 'category-icon.png'), 28);
render(cat, path.join(IMGS, 'category-icon@2x.png'), 56);
render(onTile, path.join(STORE, 'icon-288.png'), 288);
render(onTile, path.join(STORE, 'logo-1024.png'), 1024);
