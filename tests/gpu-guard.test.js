'use strict';
// GPU memory guard for the embedding model (owner 2026-11-23): read GPU memory first; above 80%
// the embedding request asks Ollama for a CPU-only copy.
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../lib/gpu-guard');

test('reads the fullest card from nvidia-smi output', () => {
  const run = () => '1727, 16303\n15000, 16303\n';
  const r = guard.readGpuMemory(run);
  assert.equal(r.used, 15000);
  assert.ok(Math.abs(r.fraction - 15000 / 16303) < 1e-9);
});

test('no nvidia-smi, or output it cannot read, is null (nothing to protect)', () => {
  assert.equal(guard.readGpuMemory(() => { throw new Error('ENOENT'); }), null);
  assert.equal(guard.readGpuMemory(() => 'garbage\n'), null);
});

test('above 80% the request goes to the CPU; at or below it stays on the GPU', () => {
  const at = (used) => guard.embedPlacement({}, { read: () => ({ used, total: 100, fraction: used / 100 }) });
  assert.deepEqual(at(81).options, { num_gpu: 0 });
  assert.equal(at(81).device, 'cpu');
  assert.equal(at(80).options, undefined, 'exactly 80% is not "more than 80%"');
  assert.equal(at(10).device, 'gpu');
});

test('the limit comes from embed.gpuMaxFraction when set', () => {
  const r = guard.embedPlacement({ embed: { gpuMaxFraction: 0.5 } }, { read: () => ({ used: 60, total: 100, fraction: 0.6 }) });
  assert.equal(r.device, 'cpu');
  assert.equal(r.limit, 0.5);
});

test('an unreadable card leaves the request unchanged', () => {
  const r = guard.embedPlacement({}, { read: () => null });
  assert.equal(r.device, 'default');
  assert.equal(r.options, undefined);
});
