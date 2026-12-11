import test from 'node:test';
import assert from 'node:assert/strict';
import { smoothLine, strokeOutline } from '../src/core/stroke-outline.mjs';
import { makeStroke } from '../src/core/model.mjs';
import { strokeDisplay } from '../src/core/stroke-geometry.mjs';
import { brushWidth } from '../src/core/brushes.mjs';

// Flattens an outline path (M, L, Q, A, Z as written by stroke-outline.mjs) into a polygon.
function flatten(d) {
  const tokens = d.match(/[MLQAZ]|-?\d+(?:\.\d+)?/g), out = [];
  let i = 0, at = null;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const op = tokens[i++];
    if (op === 'M' || op === 'L') { at = { x: num(), y: num() }; out.push(at); }
    else if (op === 'Q') {
      const c = { x: num(), y: num() }, e = { x: num(), y: num() }, s = at;
      for (let t = .125; t <= 1; t += .125) out.push({ x: (1 - t) ** 2 * s.x + 2 * (1 - t) * t * c.x + t * t * e.x, y: (1 - t) ** 2 * s.y + 2 * (1 - t) * t * c.y + t * t * e.y });
      at = e;
    } else if (op === 'A') {
      const r = num(); num(); num(); const large = num(), sweep = num(), e = { x: num(), y: num() }, s = at;
      const mx = (s.x + e.x) / 2, my = (s.y + e.y) / 2, half = Math.hypot(e.x - s.x, e.y - s.y) / 2, h = Math.sqrt(Math.max(0, r * r - half * half));
      const ux = (e.x - s.x) / (2 * half || 1), uy = (e.y - s.y) / (2 * half || 1), sign = large === sweep ? -1 : 1;
      const cx = mx - sign * uy * h, cy = my + sign * ux * h;
      let a0 = Math.atan2(s.y - cy, s.x - cx), a1 = Math.atan2(e.y - cy, e.x - cx), delta = a1 - a0;
      if (sweep && delta < 0) delta += 2 * Math.PI; if (!sweep && delta > 0) delta -= 2 * Math.PI;
      for (let k = 1; k <= 16; k++) out.push({ x: cx + r * Math.cos(a0 + delta * k / 16), y: cy + r * Math.sin(a0 + delta * k / 16) });
      at = e;
    }
  }
  return out;
}
function winding(poly, p) {
  let w = 0;
  for (let k = 0; k < poly.length; k++) {
    const a = poly[k], b = poly[(k + 1) % poly.length];
    if (a.y <= p.y) { if (b.y > p.y && (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y) > 0) w++; }
    else if (b.y <= p.y && (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y) < 0) w--;
  }
  return w;
}
const segDist = (p, a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
};
/** Every point well inside the ink (within `inner` of the smooth centre line) is painted by the outline or the spine. */
function assertNoGaps(stroke, inner) {
  // Measured from the smooth centre line: smoothing rounds a sharp corner, which is wanted; a hole inside the ink is not.
  const display = strokeDisplay(stroke), poly = flatten(display.fill), pts = flatten(display.line);
  let checked = 0;
  for (let x = -10; x <= 110; x += 1) for (let y = -10; y <= 120; y += 1) {
    const p = { x, y };
    let d = Infinity; for (let k = 1; k < pts.length && d > inner; k++) d = Math.min(d, segDist(p, pts[k - 1], pts[k]));
    if (d > inner) continue;
    checked++;
    if (d > display.lineWidth / 2) assert.notEqual(winding(poly, p), 0, `gap at ${x},${y}`);
  }
  assert.ok(checked > 50);
}

test('a plain stroke is one curve through the midpoints of its samples, rounded to hundredths', () => {
  const wavy = Array.from({ length: 12 }, (_, i) => ({ x: 10 + i * 5.123456, y: 50 + Math.sin(i) * 5 }));
  const d = smoothLine(wavy);
  assert.match(d, /^M\S+ \S+ L\S+ \S+( Q\S+ \S+ \S+ \S+){10} L\S+ \S+$/);
  assert.doesNotMatch(d, /\d\.\d{3}/);
  assert.equal(smoothLine([{ x: 1, y: 2 }]), 'M1 2 L1 2');
});

test('samples closer than 0.35 are dropped and the last sample is kept', () => {
  const d = smoothLine([{ x: 0, y: 0 }, { x: .1, y: 0 }, { x: .2, y: 0 }, { x: 10, y: 0 }, { x: 10.1, y: 0 }]);
  assert.equal(d, 'M0 0 L10.1 0');
});

test('a pressure stroke is one closed outline with round ends; a tap is a circle', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 5 }, { x: 20, y: 0 }, { x: 30, y: 5 }];
  const d = strokeOutline(pts, [2, 4, 6, 8]);
  assert.match(d, /^M[^AZ]* A[^AZ]* A[^AZ]* Z$/);
  assert.equal((d.match(/Q/g) ?? []).length, 4);
  assert.match(strokeOutline([{ x: 5, y: 5 }], [4]), /^M3 5 A2 2 0 1 0 7 5 A2 2 0 1 0 3 5 Z$/);
});

test('pens are painted as a smooth outline and spine; square pens as one smooth line', () => {
  const pts = [{ x: 0, y: 0, p: .2 }, { x: 20, y: 10, p: .5 }, { x: 40, y: 0, p: .9 }];
  for (const type of [undefined, 'pen', 'pencil', 'fountain']) {
    const display = strokeDisplay(makeStroke(pts, '#171717', 3, type));
    assert.match(display.fill, / Z$/); assert.match(display.line, /^M/); assert.equal(display.cap, 'round');
  }
  for (const type of ['marker', 'highlighter']) {
    const display = strokeDisplay(makeStroke(pts, '#171717', 3, type));
    assert.equal(display.fill, null); assert.equal(display.cap, 'square');
    assert.equal(display.lineWidth, pts.reduce((sum, p) => sum + brushWidth(3, p.p, type), 0) / 3);
  }
  assert.equal(strokeDisplay(makeStroke([pts[0]], '#171717', 3, 'marker')), null);
});

test('display never changes the stored points and is cached for committed strokes', () => {
  const stroke = Object.freeze({ ...makeStroke([{ x: 0, y: 0, p: .5 }, { x: 0.1, y: 0, p: .5 }, { x: 9, y: 3, p: .5 }], '#171717', 3, 'pen') });
  Object.freeze(stroke.points); stroke.points.forEach(Object.freeze);
  const before = JSON.stringify(stroke.points);
  assert.equal(strokeDisplay(stroke), strokeDisplay(stroke));
  assert.equal(JSON.stringify(stroke.points), before);
});

test('sharp turns leave no gaps in the ink', () => {
  const zig = [{ x: 0, y: 0, p: .7 }, { x: 60, y: 10, p: .8 }, { x: 5, y: 25, p: .8 }, { x: 70, y: 45, p: .6 }, { x: 70, y: 110, p: .5 }, { x: 20, y: 60, p: .9 }];
  for (const [type, width] of [['pen', 6], ['pen', 12], ['pencil', 12], [undefined, 6], ['fountain', 6], ['fountain', 12]]) {
    const stroke = makeStroke(zig, '#171717', width, type);
    // 90% of the narrowest half width; the spine is 60% of the narrowest width.
    assertNoGaps(stroke, strokeDisplay(stroke).lineWidth * .75);
  }
});

test('nib tapers narrow the ends, flow smooths width, and other pens ignore a nib', async () => {
  const pts = Array.from({ length: 60 }, (_, i) => ({ x: i * 3, y: Math.sin(i / 6) * 12, p: .7 }));
  const radii = stroke => [...strokeDisplay(stroke).fill.matchAll(/ A([\d.]+) /g)].map(m => Number(m[1]));
  const [plainEnd, plainStart] = radii(makeStroke(pts, '#171717', 6, 'fountain'));
  const [taperEnd, taperStart] = radii(makeStroke(pts, '#171717', 6, 'fountain', { taperStart: 1, taperEnd: 1 }));
  assert.ok(taperEnd < plainEnd * .4 && taperStart < plainStart * .4);
  assert.equal(makeStroke(pts, '#171717', 6, 'pen', { angle: 10 }).nib, undefined);
  assert.equal(makeStroke(pts, '#171717', 6, 'fountain', {}).nib, undefined);
  assert.deepEqual(makeStroke(pts, '#171717', 6, 'fountain', { flow: .5 }).nib.flow, .5);
});
