'use strict';
// GPU MEMORY GUARD FOR THE EMBEDDING MODEL (owner, 2026-11-23: "make Total Recall read GPU memory
// FIRST and if it is more than 80% full have it auto deviate to the CPU").
//
// Why: a long local model run (qwen3:14b at several slots) fills most of a 16 GB card. Loading the
// embedding model beside it pushed part of the big model into system RAM, and that run slowed 4 to
// 5 times for the minutes the embedding model stayed loaded. So before every embedding request this
// reads the card's memory; above the limit the request asks Ollama for a CPU-only copy
// (`options.num_gpu: 0`), which uses no GPU memory at all.
//
// The limit is `embed.gpuMaxFraction` in the config (default 0.8). The reading is cached for a few
// seconds so a batch of requests does not start nvidia-smi for each one. No NVIDIA card or no
// nvidia-smi means nothing to protect: the request goes as before.

const { execFileSync } = require('node:child_process');

const DEFAULT_LIMIT = 0.8;
const CACHE_MS = 10000;
let cache = null; // { at, reading }

// The fullest card, as { used, total, fraction } in MiB, or null when it cannot be read.
function readGpuMemory(run = execFileSync) {
  try {
    const out = run('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let best = null;
    for (const line of String(out).split(/\r?\n/)) {
      const [used, total] = line.split(',').map((s) => Number(s.trim()));
      if (!(used >= 0) || !(total > 0)) continue;
      const r = { used, total, fraction: used / total };
      if (!best || r.fraction > best.fraction) best = r;
    }
    return best;
  } catch { return null; }
}

// Ollama `options` for an embedding request, and why. `opts.read` replaces the reader (tests).
function embedPlacement(cfg = {}, opts = {}) {
  const limit = Number.isFinite(cfg.embed?.gpuMaxFraction) ? cfg.embed.gpuMaxFraction : DEFAULT_LIMIT;
  const now = Date.now();
  let reading;
  if (opts.read) reading = opts.read();
  else if (cache && now - cache.at < CACHE_MS) reading = cache.reading;
  else { reading = readGpuMemory(); cache = { at: now, reading }; }
  if (!reading) return { device: 'default', options: undefined, reading: null, limit };
  if (reading.fraction > limit) return { device: 'cpu', options: { num_gpu: 0 }, reading, limit };
  return { device: 'gpu', options: undefined, reading, limit };
}

function clearCache() { cache = null; }

module.exports = { readGpuMemory, embedPlacement, clearCache, DEFAULT_LIMIT };
