import palette from '../../palette/palette.json' with { type: 'json' };
import { NIGHT_INK } from './palette.mjs';
import { DEFAULT_GRID } from './grid.mjs';

export const TONES = Object.freeze({
	ivory: { background: palette.roles.background.light, line: '#c5c6bc', dot: '#a1a49a', marker: '#71879a' },
	parchment: { background: '#f1e9d8', line: '#b9ae98', dot: '#9f947d', marker: '#8a7e69' },
	white: { background: '#ffffff', line: '#c4cdd5', dot: '#9da9b2', marker: '#71879a' },
	night: { background: palette.roles.background.dark, line: '#47637b', dot: '#6787a3', marker: '#a5c4df' },
});

const LEGACY_INK = { '#243746': palette.ink.black.dark, '#242a35': palette.ink.black.dark };

export function paperTone(settings) {
	return settings.mode === 'grid' ? settings.grid?.paperTone ?? DEFAULT_GRID.paperTone : settings.paperTone;
}

export function inkOnPaper(color, tone) {
	return tone === 'night' ? NIGHT_INK[color.toLowerCase()] || LEGACY_INK[color.toLowerCase()] || color : color;
}
