import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PALETTE } from '../src/core/palette.mjs';
import { inkOnPaper } from '../src/core/paper.mjs';

test('saved swatch order and night ink survive the move to the shared palette', () => {
  assert.deepEqual(DEFAULT_PALETTE.map(s => s.name), ['Black','Yellow','Blue','Green','Red','Orange','Purple','White']);
  const authored = DEFAULT_PALETTE.map(s => s.color);
  assert.deepEqual(authored, ['#171717','#e2b52b','#215b9c','#397762','#b94d49','#d67b2a','#8055a5','#ffffff']);
  assert.deepEqual(authored.map(color => inkOnPaper(color, 'night')),
    ['#e5eaf1','#e2b52b','#7db3ee','#8bc7a9','#ed9690','#d67b2a','#be9bdf','#ffffff']);
  for (const color of authored) assert.equal(inkOnPaper(color, 'ivory'), color);
  assert.equal(inkOnPaper('#242a35', 'night'), '#e5eaf1');
  assert.equal(inkOnPaper('#428572', 'night'), '#428572');
});
