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
