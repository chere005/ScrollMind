import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { output, paletteModule } from '../tools/build-palette.mjs';

test('src/core/palette-data.mjs is what tools/build-palette.mjs writes from palette/palette.json', async () => {
  assert.equal(await readFile(output, 'utf8'), paletteModule(), 'Run node tools/build-palette.mjs');
});
