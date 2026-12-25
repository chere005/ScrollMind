import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// ScrollMind's mark is one of the MindSuite monograms: the #111111 rounded tile (rx 20), stroke 9 with round caps and
// joins, ending in the suite's short M (MindSuite tools/check-icons.mjs STANDARD_M). build/icon.png is drawn from it.
const STANDARD_M = 'M 58 70 L 58 40 L 68 54 L 78 40 L 78 70';

test('the logo is the suite monogram with the short M', () => {
  const svg = readFileSync(new URL('../assets/logo.svg', import.meta.url), 'utf8');
  assert.match(svg, /<rect width="96" height="96" rx="20" fill="#111111"\/>/);
  const paths = [...svg.matchAll(/\bd="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(paths.length, 1);
  assert.ok(paths[0].endsWith(` ${STANDARD_M}`), paths[0]);
  assert.match(svg, /stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/);
});

test('build/icon.png is a 1024 px RGBA PNG (the rounded cut needs transparent corners)', () => {
  const png = readFileSync(new URL('../build/icon.png', import.meta.url));
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  assert.equal(png[25], 6);
});

// Every app carries its full icon set, shipped or not: assets/icons/ is drawn from assets/logo.svg by MindSuite's one
// renderer (node ../MindSuite/tools/make-app-icons.mjs --svg assets/logo.svg --out assets/icons). iOS, Apple touch and
// Android background are opaque RGB (colour type 2); the rest keep alpha (type 6).
const SET = [['ios/icon-1024.png', 1024, 2], ['android/foreground.png', 1024, 6], ['android/background.png', 1024, 2], ['android/monochrome.png', 1024, 6], ['desktop/icon.png', 1024, 6],
  ['web/favicon-16.png', 16, 6], ['web/favicon-32.png', 32, 6], ['web/apple-touch-icon-180.png', 180, 2], ['web/icon-192.png', 192, 6], ['web/icon-512.png', 512, 6]];

test('assets/icons holds every scenario of the full set', () => {
  for (const [file, size, type] of SET) {
    const png = readFileSync(new URL(`../assets/icons/${file}`, import.meta.url));
    assert.equal(png.readUInt32BE(16), size, file);
    assert.equal(png.readUInt32BE(20), size, file);
    assert.equal(png[25], type, file);
  }
});

// Windows picks the picture of the size it needs (20 px for small icons at 125 %) and blurs a larger one where it is missing.
test('the Windows icon has every size, and the exe and the window use it', () => {
  const ico = readFileSync(new URL('../assets/icons/windows/icon.ico', import.meta.url));
  assert.deepEqual(Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + 16 * i] || 256), [16, 20, 24, 32, 40, 48, 64, 128, 256]);
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).build.win.icon, 'assets/icons/windows/icon.ico');
  assert.match(readFileSync(new URL('../src/main/main.cjs', import.meta.url), 'utf8'), /assets\/icons\/windows\/icon\.ico/);
});
