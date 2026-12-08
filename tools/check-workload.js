import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { encodeFrame } from '../capture/frame.js';
import { analyzeCapture } from '../screening/analyze.js';
import { DEMO_ORIGIN, trainingCapture } from '../capture/controller.js';

const frameCount = 100_000;
const framesPerChunk = 1024;
const device = 71;
const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = await readFile(new URL('../fixtures/schedule.json', import.meta.url));

async function* trace() {
  for (const frame of await trainingCapture('incident')) yield frame;
  yield encodeFrame({ kind: 'boot', device, seq: 0, tick: 0, epoch: 1 });
  yield encodeFrame({ kind: 'clock', device, seq: 1, tick: 0, wallMs: DEMO_ORIGIN });
  for (let seq = 2; seq < frameCount; ) {
    const frames = [];
    for (let i = 0; i < framesPerChunk && seq < frameCount; i++, seq++) {
      frames.push(encodeFrame({ kind: 'heartbeat', device, seq, tick: seq }));
    }
    yield Buffer.concat(frames);
  }
  yield encodeFrame({ kind: 'clock', device, seq: frameCount, tick: frameCount,
    wallMs: DEMO_ORIGIN + frameCount });
}

const started = performance.now();
const report = await analyzeCapture(trace(), symbols, schedule);
const elapsedMs = Math.round(performance.now() - started);
const peakRssMiB = Math.ceil(process.resourceUsage().maxRSS / 1024);
assert.equal(report.capture.issueCount, 0);
assert.ok(report.capture.frames > frameCount);
assert.equal(report.reconstruction.epochs, 3);
assert.deepEqual(report.totals, { clear: 1, review: 1, insufficient: 0 });
assert.equal(report.screenings.find(row => row.id === 'city-matinee').interruptions[0].durationMs, 22);
assert.ok(elapsedMs < 15_000, `workload took ${elapsedMs} ms`);
assert.ok(peakRssMiB < 512, `workload used ${peakRssMiB} MiB peak RSS`);
console.log(JSON.stringify({ frames: report.capture.frames, elapsedMs, peakRssMiB }));
