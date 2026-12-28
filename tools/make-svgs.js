// Writes the SVG action-list icons (imgs/actions) and the default key images (imgs/keys).
// Usage: node tools/make-svgs.js
'use strict';
const fs = require('fs');
const path = require('path');
const P = require('../src/plugin.js');

const root = path.join(__dirname, '..', 'src', 'imgs');
fs.mkdirSync(path.join(root, 'actions'), { recursive: true });
fs.mkdirSync(path.join(root, 'keys'), { recursive: true });

// Action list icons: white strokes on transparent (Stream Deck tints them)
const actionSvg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>\n`;
// Timer: a countdown ring with a leaf on top; Statistics: bars
fs.writeFileSync(path.join(root, 'actions', 'timer.svg'), actionSvg('<path d="M12 4.5a8 8 0 1 1-7.4 5"/><path d="M12 12V8.2"/><path d="M12 12l2.6 1.6"/><path d="M12 4.5c-.3-1.6.6-2.6 2.4-2.8"/><path d="M12 4.5c-1.2-1.1-2.6-1.2-3.8-.3"/>'));
fs.writeFileSync(path.join(root, 'actions', 'stats.svg'), actionSvg('<path d="M5 20V13M10 20V8M15 20V11M20 20V5"/><path d="M3 20h18"/>'));

// Default key images, shown until the plugin draws the live key: the real drawings
fs.writeFileSync(path.join(root, 'keys', 'timer.svg'),
  P.keySvg({ phase: 'focus', state: 'idle', frac: 1, time: '25:00', done: 0, every: 4, press: 'toggle' }) + '\n');
const days = [3, 5, 2, 6, 4, 7, 0].map((n, i) => ({ n, m: 0, dow: i, today: i === 6 }));
fs.writeFileSync(path.join(root, 'keys', 'stats.svg'),
  P.statsSvg({ stats: { days, today: { n: 0, m: 0 }, week: { n: 27, m: 0 }, streak: 0 }, view: 'week', goal: 8 }) + '\n');
console.log('SVG icons written to', root);
