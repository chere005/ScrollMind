import { brushWidth, brushCap, normalizeNib } from './brushes.mjs';
import { smoothLine, strokeOutline } from './stroke-outline.mjs';

const cache = new WeakMap();
const MAX_POINTS = 200_000;
const MAX_PATH_CHARACTERS = 48 * 1024 * 1024;
const least = values => values.reduce((low, value) => Math.min(low, value), Infinity);
const round = value => Number(value.toFixed(4));
const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, p: a.p + (b.p - a.p) * t });

function rawPoints(stroke) {
  if (!Array.isArray(stroke.points) || !stroke.points.length || stroke.points.length > MAX_POINTS) throw new TypeError('Invalid stroke geometry points.');
  const result = [];
  for (const point of stroke.points) {
    if (![point.x, point.y, point.p].every(value => typeof value === 'number' && Number.isFinite(value))
      || Math.abs(point.x) > 1e9 || Math.abs(point.y) > 1e9 || point.p < 0 || point.p > 1) throw new TypeError('Invalid stroke geometry point.');
    const previous = result.at(-1);
    if (previous && point.x === previous.x && point.y === previous.y) previous.p = Math.max(previous.p, point.p);
    else result.push({ x: point.x, y: point.y, p: point.p });
  }
  return result;
}

function hull(points) {
  const sorted = points.map(point => ({ x: round(point.x), y: round(point.y) }))
    .sort((a, b) => a.x - b.x || a.y - b.y)
    .filter((point, index, all) => !index || point.x !== all[index - 1].x || point.y !== all[index - 1].y);
  if (sorted.length < 3) return null;
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const lower = [], upper = [];
  for (const point of sorted) { while (lower.length > 1 && cross(lower.at(-2), lower.at(-1), point) <= 0) lower.pop(); lower.push(point); }
  for (const point of sorted.toReversed()) { while (upper.length > 1 && cross(upper.at(-2), upper.at(-1), point) <= 0) upper.pop(); upper.push(point); }
  lower.pop(); upper.pop();
  const result = lower.concat(upper);
  return result.length >= 3 ? result : null;
}

function circle(point, radius) {
  const steps = Math.max(12, Math.min(64, Math.ceil(Math.PI * Math.sqrt(radius / .3) / 4) * 4));
  return Array.from({ length: steps }, (_, index) => {
    const angle = index * Math.PI * 2 / steps;
    return { x: round(point.x + Math.cos(angle) * radius), y: round(point.y + Math.sin(angle) * radius) };
  });
}

function box(points) {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const point of points) { x = Math.min(x, point.x); y = Math.min(y, point.y); right = Math.max(right, point.x); bottom = Math.max(bottom, point.y); }
  return { x, y, width: right - x, height: bottom - y };
}

/** Narrows the start and end of a fountain stroke over a length that scales with the pen width. */
function taper(points, widths, width, nib) {
  const along = [0];
  for (let index = 1; index < points.length; index++) along.push(along[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y));
  const total = along.at(-1), reach = Math.max(8, width * 14);
  let start = nib.taperStart * reach, end = nib.taperEnd * reach;
  if (start + end > total && total > 0) { const share = total / (start + end); start *= share; end *= share; }
  const ramp = t => t >= 1 ? 1 : .12 + .88 * t * t * (3 - 2 * t);
  for (let index = 0; index < widths.length; index++) {
    const factor = Math.min(start ? ramp(along[index] / start) : 1, end ? ramp((total - along[index]) / end) : 1);
    widths[index] = Math.max(.2, widths[index] * factor);
  }
}

/** Centre line, direction and filtered width of every sample: shared by the hulls (hit tests) and the display outline. */
function profileOf(stroke) {
  // Smoothing resamples evenly along the stroke and rounds its corners, which the fountain's widths need.
  const points = smoothSamples(rawPoints(stroke), stroke.width);
  const fountain = stroke.penType === 'fountain';
  const nib = normalizeNib(fountain ? stroke.nib : undefined);
  const spread = fountain ? 2 : 1;
  // Ink flow widens the width filter, so a wet nib swells and fades instead of stepping.
  const flowSpread = fountain ? spread + Math.round(nib.flow * 6) : spread;
  const profile = points.map((point, index) => {
    const before = points[Math.max(0, index - spread)], after = points[Math.min(points.length - 1, index + spread)];
    let dx = after.x - before.x, dy = after.y - before.y;
    if (dx === 0 && dy === 0) { const neighbor = points[index + 1] ?? points[index - 1]; dx = neighbor ? neighbor.x - point.x : 1; dy = neighbor ? neighbor.y - point.y : 0; }
    const length = Math.hypot(dx, dy) || 1;
    return { point, ux: dx / length, uy: dy / length, width: brushWidth(stroke.width, point.p, stroke.penType, Math.atan2(dy, dx), nib) };
  });
  // A symmetric width filter removes abrupt broad-nib angle/pressure steps.
  const widths = profile.map((sample, index) => {
    let total = 0, weight = 0;
    for (let offset = -flowSpread; offset <= flowSpread; offset++) {
      const neighbor = profile[Math.max(0, Math.min(profile.length - 1, index + offset))];
      const currentWeight = flowSpread + 1 - Math.abs(offset);
      total += neighbor.width * currentWeight; weight += currentWeight;
    }
    return total / weight;
  });
  if (fountain && (nib.taperStart || nib.taperEnd)) taper(points, widths, stroke.width, nib);
  return { points, profile, widths, fountain };
}

/** The fountain's smooth outline (stroke-outline.mjs) over a thin spine. */
function fountainDisplay({ points, widths }) {
  return Object.freeze({ fill: strokeOutline(points, widths), line: points.length > 1 ? smoothLine(points) : null, lineWidth: Math.max(.25, least(widths) * .6), cap: 'round' });
}

/** One nonzero-winding fill, shared verbatim by Canvas Path2D and SVG/PDF. */
export function strokeGeometry(stroke) {
  if (stroke?.penType !== 'fountain' && stroke?.penType !== 'highlighter') return null;
  if (cache.has(stroke)) return cache.get(stroke);
  const { points, profile, widths, fountain } = profileOf(stroke);
  const rails = profile.map((sample, index) => {
    const radius = widths[index] / 2;
    return { left: { x: sample.point.x - sample.uy * radius, y: sample.point.y + sample.ux * radius },
      right: { x: sample.point.x + sample.uy * radius, y: sample.point.y - sample.ux * radius } };
  });
  const contours = [];
  if (points.length === 1) {
    const radius = widths[0] / 2, point = points[0];
    contours.push(fountain ? circle(point, radius) : hull([
      { x: point.x - radius, y: point.y - radius }, { x: point.x + radius, y: point.y - radius },
      { x: point.x + radius, y: point.y + radius }, { x: point.x - radius, y: point.y + radius },
    ]));
  } else {
    for (let index = 1; index < points.length; index++) {
      const contour = hull([rails[index - 1].left, rails[index].left, rails[index].right, rails[index - 1].right]);
      if (contour) contours.push(contour);
    }
    for (const index of [0, points.length - 1]) {
      const sample = profile[index], radius = widths[index] / 2;
      if (fountain) contours.push(circle(sample.point, radius));
      else {
        const direction = index === 0 ? -1 : 1;
        const rail = rails[index];
        const contour = hull([rail.left, rail.right,
          { x: rail.left.x + direction * sample.ux * radius, y: rail.left.y + direction * sample.uy * radius },
          { x: rail.right.x + direction * sample.ux * radius, y: rail.right.y + direction * sample.uy * radius },
        ]);
        if (contour) contours.push(contour);
      }
    }
  }
  const contourBounds = contours.map(contour => Object.freeze(box(contour)));
  let pathLength = 0;
  const fragments = contours.map(contour => {
    const path = contour.map((point, index) => `${index ? 'L' : 'M'}${point.x} ${point.y}`).join('') + 'Z';
    pathLength += path.length;
    if (pathLength > MAX_PATH_CHARACTERS) throw new RangeError('This stroke is too large to render safely.');
    contour.forEach(Object.freeze); Object.freeze(contour);
    return path;
  });
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const bound of contourBounds) { x = Math.min(x, bound.x); y = Math.min(y, bound.y); right = Math.max(right, bound.x + bound.width); bottom = Math.max(bottom, bound.y + bound.height); }
  const bounds = { x, y, width: right - x, height: bottom - y };
  // The display outline is smooth (stroke-outline.mjs); the convex contours stay for hit testing and bounds.
  const display = fountain ? fountainDisplay({ points, widths }) : null;
  const geometry = Object.freeze({ path: fragments.join(''), bounds: Object.freeze(bounds), contours: Object.freeze(contours), contourBounds: Object.freeze(contourBounds), display });
  if (Object.isFrozen(stroke) && Object.isFrozen(stroke.points) && stroke.points.every(Object.isFrozen)) cache.set(stroke, geometry);
  return geometry;
}

const displays = new WeakMap();
const frozenStroke = stroke => Object.isFrozen(stroke) && Object.isFrozen(stroke.points) && stroke.points.every(Object.isFrozen);

/**
 * How a pen stroke is painted, shared by the canvas (Path2D) and SVG/PDF export; display only, the points never change.
 * Returns { fill, line, lineWidth, cap }: `fill` is one smooth outline (nonzero), `line` a smooth centre curve stroked at
 * `lineWidth` (the thin spine under an outline, or the whole stroke for square-ended pens). Null means the caller paints
 * the stroke its own way (a fill, or a single tap of a square-ended pen).
 */
export function strokeDisplay(stroke) {
  if (!stroke?.points?.length || stroke.penType === 'fill') return null;
  if (displays.has(stroke)) return displays.get(stroke);
  let display = null;
  const points = rawPoints(stroke);
  // A committed stroke shares its hit-test geometry's profile; the stroke being drawn skips the hulls it does not need.
  if (stroke.penType === 'fountain') display = cache.get(stroke)?.display ?? (frozenStroke(stroke) ? strokeGeometry(stroke).display : fountainDisplay(profileOf(stroke)));
  else if (brushCap(stroke.penType) === 'square') {
    if (points.length > 1) {
      let total = 0;
      for (const point of points) total += brushWidth(stroke.width, point.p, stroke.penType);
      display = Object.freeze({ fill: null, line: smoothLine(smoothSamples(points, stroke.width)), lineWidth: total / points.length, cap: 'square' });
    }
  } else display = strokeOutlineDisplay(stroke, points);
  if (display && frozenStroke(stroke)) displays.set(stroke, display);
  return display;
}

/**
 * Display only: the stroke resampled evenly along its length, with position and pressure smoothed by Gaussian windows
 * that scale with the pen width. Pen samples arrive about a pixel apart, quantised and with noisy pressure; drawn
 * as they are, every sample tilts the edge or changes the width, which shows as wobbly edges and beads. Both ends stay
 * exactly where they are. The stored points never change.
 */
const BAND = .55;

export function smoothSamples(points, width) {
  if (points.length < 3) return points;
  const along = [0];
  for (let index = 1; index < points.length; index++) along.push(along[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y));
  const total = along.at(-1);
  if (!(total > 1e-9)) return [points[0], points.at(-1)];
  const step = Math.max(.8, Math.min(2, width * .25), total / 30_000);
  const count = Math.max(2, Math.ceil(total / step));
  const xs = new Float64Array(count + 1), ys = new Float64Array(count + 1), ps = new Float64Array(count + 1);
  for (let sample = 0, segment = 1; sample <= count; sample++) {
    const at = total * sample / count;
    while (segment < points.length - 1 && along[segment] < at) segment++;
    const a = points[segment - 1], b = points[segment], span = along[segment] - along[segment - 1];
    const t = span > 0 ? Math.max(0, Math.min(1, (at - along[segment - 1]) / span)) : 1;
    xs[sample] = t === 1 ? b.x : a.x + (b.x - a.x) * t; ys[sample] = t === 1 ? b.y : a.y + (b.y - a.y) * t; ps[sample] = a.p + (b.p - a.p) * t;
  }
  // Past each end the stroke continues as its own point reflection (2·end − sample), so the window keeps its full width
  // there: the end stays exactly in place and its last samples are smoothed like the rest.
  const blur = (values, sigma) => {
    if (sigma < .5) return values;
    const reach = Math.ceil(sigma * 2.5), weights = Array.from({ length: reach + 1 }, (_, k) => Math.exp(-k * k / (2 * sigma * sigma)));
    const last = values.length - 1, at = index => index < 0 ? 2 * values[0] - values[Math.min(last, -index)]
      : index > last ? 2 * values[last] - values[Math.max(0, 2 * last - index)] : values[index];
    const out = new Float64Array(values.length);
    for (let index = 0; index <= last; index++) {
      let total = values[index] * weights[0], weight = weights[0];
      for (let k = 1; k <= reach; k++) { total += (at(index - k) + at(index + k)) * weights[k]; weight += 2 * weights[k]; }
      out[index] = total / weight;
    }
    return out;
  };
  const place = Math.max(1.6, Math.min(3.5, width * .5)) / step, press = Math.max(2.5, Math.min(8, width * 1.2)) / step;
  // Pens report whole pixels, so a shallow line arrives as a staircase whose steps can be far longer than any blur that
  // keeps handwriting's corners. The true line lies within half a pixel of each sample: pull the curve taut inside that
  // band (blur, then clamp back into it, a few times), which flattens the stairs and leaves real corners where they are.
  const taut = values => {
    let out = values;
    for (let pass = 0; pass < 8; pass++) {
      out = blur(out, Math.max(1, 3 / step));
      for (let index = 0; index < out.length; index++) out[index] = Math.max(values[index] - BAND, Math.min(values[index] + BAND, out[index]));
    }
    return out;
  };
  const dense = total / (points.length - 1) < 3; // sparse samples (imports, shapes) carry no staircase
  const sx = blur(dense ? taut(xs) : xs, place), sy = blur(dense ? taut(ys) : ys, place), sp = blur(ps, press);
  sx[0] = xs[0]; sy[0] = ys[0]; sx[count] = xs[count]; sy[count] = ys[count]; // exact, not off by rounding
  return Array.from({ length: count + 1 }, (_, index) => ({ x: sx[index], y: sy[index], p: Math.max(0, Math.min(1, sp[index])) }));
}

function strokeOutlineDisplay(stroke, original) {
  const points = smoothSamples(original, stroke.width);
  const widths = points.map((point, index) => {
    const before = points[Math.max(0, index - 1)], after = points[Math.min(points.length - 1, index + 1)];
    return brushWidth(stroke.width, point.p, stroke.penType, Math.atan2(after.y - before.y, after.x - before.x));
  });
  return Object.freeze({ fill: strokeOutline(points, widths), line: points.length > 1 ? smoothLine(points) : null,
    lineWidth: Math.max(.25, least(widths) * .6), cap: 'round' });
}

function overlaps(a, b) { return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y; }
function distance(point, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
  return (point.x - a.x - t * dx) ** 2 + (point.y - a.y - t * dy) ** 2;
}
function inside(point, polygon) {
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index], b = polygon[(index + 1) % polygon.length];
    if ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x) < -1e-9) return false;
  }
  return true;
}
function segmentRect(a, b, rect) {
  let start = 0, end = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy], q = [a.x - rect.x, rect.x + rect.width - a.x, a.y - rect.y, rect.y + rect.height - a.y];
  for (let index = 0; index < 4; index++) {
    if (p[index] === 0) { if (q[index] < 0) return false; continue; }
    const t = q[index] / p[index];
    if (p[index] < 0) start = Math.max(start, t); else end = Math.min(end, t);
    if (start > end) return false;
  }
  return true;
}

export function geometryHitsPoint(geometry, point, radius = 0) {
  const rect = { x: point.x - radius, y: point.y - radius, width: radius * 2, height: radius * 2 };
  if (!overlaps(geometry.bounds, rect)) return false;
  return geometry.contours.some((polygon, index) => overlaps(geometry.contourBounds[index], rect)
    && (inside(point, polygon) || polygon.some((a, edge) => distance(point, a, polygon[(edge + 1) % polygon.length]) <= radius * radius)));
}

export function geometryIntersectsRect(geometry, rect) {
  if (!overlaps(geometry.bounds, rect)) return false;
  const corners = [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }, { x: rect.x, y: rect.y + rect.height }];
  return geometry.contours.some((polygon, index) => overlaps(geometry.contourBounds[index], rect)
    && (corners.some(point => inside(point, polygon)) || polygon.some((a, edge) => segmentRect(a, polygon[(edge + 1) % polygon.length], rect))));
}
