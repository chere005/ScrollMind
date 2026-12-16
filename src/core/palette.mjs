import palette from '../../palette/palette.json' with { type: 'json' };

// Store the original ink in the document. Night paper changes only its display.
export const DEFAULT_PALETTE = Object.freeze(Object.entries(palette.ink).map(([key, ink]) =>
	Object.freeze({ name: key[0].toUpperCase() + key.slice(1), color: ink.light })));
export const NIGHT_INK = Object.freeze(Object.fromEntries(
	Object.values(palette.ink).map(({ light, dark }) => [light, dark])));

export function normalizePalette(palette) {
	if (!Array.isArray(palette) || palette.length !== DEFAULT_PALETTE.length) {
		throw new TypeError('A custom palette needs eight swatches.');
	}
	return Array.from(palette, swatch => {
		if (typeof swatch?.name !== 'string' || !swatch.name.trim() || swatch.name.length > 32) {
			throw new TypeError('Each swatch needs a name of up to 32 characters.');
		}
		if (typeof swatch.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(swatch.color)) {
			throw new TypeError('Each swatch needs a six-digit hex color.');
		}
		return { name: swatch.name.trim(), color: swatch.color.toLowerCase() };
	});
}
