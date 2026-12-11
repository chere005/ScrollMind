// Smooth display geometry for a stroke (display only: the stored points never change).
// Twin of NoteMind's src/tablet/renderer/strokeOutline.ts; keep the two and their tests in step.
// A plain stroke is one path through the midpoints of its samples (quadratic curves), so pen samples do not show as corners.
// A pressure stroke is one filled outline: both edges offset by the smoothed half width, round ends, curves through
// midpoints; a thin spine under it fills any gap a very sharp turn leaves. One path per stroke, linear in its points.

const r2 = v => Math.round(v * 100) / 100;
const pt = p => r2(p.x) + ' ' + r2(p.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Samples closer than `min` to the one kept before are dropped (with their widths); the last sample is always kept. */
function thin(points, widths, min) {
  const keep = [0];
  for (let i = 1; i < points.length; i++) {
    const last = points[keep[keep.length - 1]], p = points[i];
    if (Math.hypot(p.x - last.x, p.y - last.y) >= min || i === points.length - 1) keep.push(i);
  }
  if (keep.length > 1) {
    const end = keep[keep.length - 1], before = points[keep[keep.length - 2]];
    if (Math.hypot(points[end].x - before.x, points[end].y - before.y) < min && keep.length > 2) keep.splice(keep.length - 2, 1);
  }
  return { points: keep.map(i => points[i]), widths: widths ? keep.map(i => widths[i]) : null };
}

/** One open path through the samples, curving through their midpoints. */
export function smoothLine(points) {
  const { points: p } = thin(points, null, 0.35);
  if (p.length < 3) return 'M' + pt(p[0]) + ' L' + pt(p[p.length - 1]);
  let d = 'M' + pt(p[0]) + ' L' + pt(mid(p[0], p[1]));
  for (let i = 1; i < p.length - 1; i++) d += ' Q' + pt(p[i]) + ' ' + pt(mid(p[i], p[i + 1]));
  return d + ' L' + pt(p[p.length - 1]);
}

/** A closed outline of a stroke whose width varies; `widths` are full widths per sample. */
export function strokeOutline(points, widths) {
  const thinned = thin(points, widths, 0.35), p = thinned.points, raw = thinned.widths;
  const n = p.length;
  // Half widths, smoothed over neighbours so one jumpy pressure sample does not bulge the edge.
  const half = raw.map((_, i) => (raw[Math.max(0, i - 1)] + 2 * raw[i] + raw[Math.min(n - 1, i + 1)]) / 8);
  if (n === 1) {
    const c = p[0], r = r2(Math.max(0.25, half[0]));
    return 'M' + pt({ x: c.x - r, y: c.y }) + ' A' + r + ' ' + r + ' 0 1 0 ' + pt({ x: c.x + r, y: c.y }) + ' A' + r + ' ' + r + ' 0 1 0 ' + pt({ x: c.x - r, y: c.y }) + ' Z';
  }
  const left = [], right = [];
  for (let i = 0; i < n; i++) {
    const a = p[Math.max(0, i - 1)], b = p[Math.min(n - 1, i + 1)];
    let tx = b.x - a.x, ty = b.y - a.y;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len; ty /= len;
    const r = half[i], nx = -ty * r, ny = tx * r;
    left.push({ x: p[i].x + nx, y: p[i].y + ny });
    right.push({ x: p[i].x - nx, y: p[i].y - ny });
  }
  const side = edge => {
    let d = '';
    if (edge.length < 3) return ' L' + pt(edge[edge.length - 1]);
    d += ' L' + pt(mid(edge[0], edge[1]));
    for (let i = 1; i < edge.length - 1; i++) d += ' Q' + pt(edge[i]) + ' ' + pt(mid(edge[i], edge[i + 1]));
    return d + ' L' + pt(edge[edge.length - 1]);
  };
  const endR = r2(Math.max(0.1, half[n - 1])), startR = r2(Math.max(0.1, half[0]));
  right.reverse();
  return 'M' + pt(left[0]) + side(left) +
    ' A' + endR + ' ' + endR + ' 0 0 0 ' + pt(right[0]) + side(right) +
    ' A' + startR + ' ' + startR + ' 0 0 0 ' + pt(left[0]) + ' Z';
}
