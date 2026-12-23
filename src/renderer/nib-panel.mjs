import { DEFAULT_NIB, NIB_LIMITS, normalizeNib, storedNib } from '../core/brushes.mjs';
import { strokeDisplay } from '../core/stroke-geometry.mjs';

/** Fountain nib controls: each slider maps to one nib setting. Labels stay short; the tooltips explain. */
const FIELDS = [
  { name: 'angle', label: 'Angle', title: 'Nib angle · the direction that draws the thinnest line', step: 1, scale: 1, unit: '°' },
  { name: 'aspect', label: 'Edge', title: 'Nib edge · how thin the line along the nib’s edge is, against its full width', step: .01, scale: 100, unit: '%' },
  { name: 'contrast', label: 'Contrast', title: 'Thin-to-thick contrast between a light touch and a full press', step: .01, scale: 100, unit: '%' },
  { name: 'curve', label: 'Pressure', title: 'Pressure response · lower is soft and swells early, higher needs a firmer press', step: .05, scale: 1, unit: '' },
  { name: 'taperStart', label: 'Entry', title: 'Taper at the start of each stroke', step: .01, scale: 100, unit: '%' },
  { name: 'taperEnd', label: 'Exit', title: 'Taper at the end of each stroke', step: .01, scale: 100, unit: '%' },
  { name: 'flow', label: 'Flow', title: 'Ink flow · wetter ink swells slightly and blends width changes', step: .01, scale: 100, unit: '%' },
];

/** Three looped letters (a prolate trochoid, like a cursive "lll") with rising, then falling, pressure. */
function sample(width, height) {
  const points = [], turns = 6 * Math.PI, roll = (width - 44) / turns, reach = Math.min(17, height * .28);
  for (let i = 0; i <= 180; i++) {
    const t = Math.PI + i / 180 * turns, share = i / 180;
    points.push({ x: 22 + roll * (t - Math.PI) - reach * Math.sin(t), y: height / 2 - reach * Math.cos(t), p: .12 + Math.sin(share * Math.PI) * .88 });
  }
  return points;
}

export function createNibPanel({ onChange, inkColor, paperColor }) {
  const panel = document.querySelector('#nib-panel');
  const preview = panel.querySelector('#nib-preview');
  const rows = panel.querySelector('.nib-fields');
  const reset = panel.querySelector('#nib-reset');
  let nib = DEFAULT_NIB, width = 3;
  const inputs = new Map();
  for (const field of FIELDS) {
    const [low, high] = NIB_LIMITS[field.name];
    const id = `nib-${field.name}`;
    const row = document.createElement('div'); row.className = 'nib-row'; row.title = field.title;
    row.innerHTML = `<label for="${id}">${field.label}</label><input id="${id}" type="range" min="${low}" max="${high}" step="${field.step}"><output for="${id}"></output>`;
    rows.append(row);
    const input = row.querySelector('input'), output = row.querySelector('output');
    input.addEventListener('input', () => { commit({ ...nib, [field.name]: Number(input.value) }); });
    inputs.set(field.name, { input, output, field });
  }
  reset.addEventListener('click', () => commit(DEFAULT_NIB));

  function commit(next) {
    nib = normalizeNib(next);
    show();
    onChange(storedNib(nib));
  }
  function show() {
    for (const [name, { input, output, field }] of inputs) {
      input.value = String(nib[name]);
      output.textContent = field.scale === 1 && field.unit === '' ? nib[name].toFixed(2) : `${Math.round(nib[name] * field.scale)}${field.unit}`;
    }
    reset.disabled = !storedNib(nib);
    draw();
  }
  function draw() {
    if (panel.hidden) return;
    const ratio = devicePixelRatio || 1, w = preview.clientWidth || 222, h = preview.clientHeight || 64;  // inside the outline
    const across = Math.round(w * ratio), down = Math.round(h * ratio);
    if (preview.width !== across || preview.height !== down) { preview.width = across; preview.height = down; }
    const paint = preview.getContext('2d');
    paint.setTransform(ratio, 0, 0, ratio, 0, 0);
    paint.fillStyle = paperColor(); paint.fillRect(0, 0, w, h);
    // The preview uses the chosen pen size, capped so a broad nib still fits.
    const display = strokeDisplay({ points: sample(w, h), color: '#000000', width: Math.min(width, 5), penType: 'fountain', nib });
    const color = inkColor();
    paint.fillStyle = color; paint.strokeStyle = color;
    if (display.fill) paint.fill(new Path2D(display.fill));
    if (display.line) { paint.lineWidth = display.lineWidth; paint.lineCap = 'round'; paint.lineJoin = 'round'; paint.stroke(new Path2D(display.line)); }
  }
  window.addEventListener('resize', draw);  // also when the window moves to a screen of another scale
  return {
    refresh(value, penWidth) { nib = normalizeNib(value); width = penWidth; show(); },
    draw,
  };
}
