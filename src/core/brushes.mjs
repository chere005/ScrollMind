import { FILL_TYPE } from './fill.mjs';

export const PEN_TYPES = Object.freeze(['pen', 'pencil', 'fountain', 'marker', 'highlighter']);
/** Pens a person can choose. A stroke can also be a fill, which the Fill tool makes and no pen setting names. */
export const isPenType = (value) => PEN_TYPES.includes(value);

function type(value) {
  if (value !== undefined && value !== FILL_TYPE && !PEN_TYPES.includes(value)) throw new TypeError('Unknown pen type.');
  return value;
}

function baseWidth(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < .01 || value > 1000) {
    throw new TypeError('Brush width must be a finite number between 0.01 and 1000.');
  }
  return value;
}

/** Fountain nib settings. The defaults are the fountain pen's original look; a stroke stores a nib only when it differs. */
export const DEFAULT_NIB = Object.freeze({ angle: 45, aspect: .35, contrast: .82, curve: 1.1, taperStart: 0, taperEnd: 0, flow: 0 });
export const NIB_LIMITS = Object.freeze({
  angle: [0, 180], aspect: [.05, 1], contrast: [0, .95], curve: [.4, 3], taperStart: [0, 1], taperEnd: [0, 1], flow: [0, 1],
});

/** A complete, valid nib from a partial one, or a TypeError. */
export function normalizeNib(value) {
  if (value === undefined || value === null) return DEFAULT_NIB;
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('A nib must be an object.');
  const nib = {};
  for (const [name, [low, high]] of Object.entries(NIB_LIMITS)) {
    const given = value[name] ?? DEFAULT_NIB[name];
    if (typeof given !== 'number' || !Number.isFinite(given) || given < low || given > high) throw new TypeError(`Nib ${name} must be between ${low} and ${high}.`);
    nib[name] = given;
  }
  return Object.freeze(nib);
}

/** The nib to store: undefined when it draws exactly like the default. */
export function storedNib(value) {
  const nib = normalizeNib(value);
  return Object.keys(DEFAULT_NIB).every(name => nib[name] === DEFAULT_NIB[name]) ? undefined : nib;
}

/** Undefined type preserves the pressure curve of ink created before pen styles existed. */
export function brushWidth(width, pressure, penType = undefined, angle = 0, nib = DEFAULT_NIB) {
  baseWidth(width); type(penType);
  if (typeof pressure !== 'number' || !Number.isFinite(pressure) || pressure < 0 || pressure > 1) {
    throw new TypeError('Brush pressure must be a finite number between 0 and 1.');
  }
  if (typeof angle !== 'number' || !Number.isFinite(angle)) throw new TypeError('Brush angle must be finite.');
  if (penType === undefined) return Math.max(.35, width * (.3 + pressure * 1.25));
  if (penType === 'pen') return Math.max(.35, width * (.10 + 1.90 * pressure ** 1.45));
  if (penType === 'pencil') return Math.max(.25, width * (.08 + 1.12 * pressure ** 1.35));
  if (penType === 'fountain') {
    const floor = Number((1 - nib.contrast).toFixed(6)), across = nib.aspect + (1 - nib.aspect) * Math.abs(Math.sin(angle - nib.angle * Math.PI / 180));
    return Math.max(.35, width * (floor + (2 - floor) * pressure ** nib.curve) * across * (1 + .12 * nib.flow));
  }
  if (penType === 'highlighter') return Math.max(1, width * (1.7 + .1 * pressure));
  return Math.max(.5, width * (.85 + .35 * pressure));
}

/** Maximum diameter over every pressure and direction, before cap geometry. */
export function maxBrushWidth(width, penType = undefined, nib = DEFAULT_NIB) {
  baseWidth(width); type(penType);
  if (penType === 'fountain') return Math.max(.35, width * 2 * (1 + .12 * nib.flow));
  if (penType === undefined) return Math.max(.35, width * 1.55);
  if (penType === 'pencil') return Math.max(.25, width * (.08 + 1.12));
  if (penType === 'marker') return Math.max(.5, width * (.85 + .35));
  if (penType === 'highlighter') return Math.max(1, width * 1.8);
  return Math.max(.35, width * 2);
}

export function brushCap(penType = undefined) {
  type(penType);
  return penType === 'marker' || penType === 'highlighter' ? 'square' : 'round';
}

export function brushOpacity(penType = undefined) {
  type(penType);
  return penType === 'highlighter' ? .26 : 1;
}
