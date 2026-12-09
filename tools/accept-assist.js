import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { trainingCapture } from '../capture/controller.js';
import { analyzeCapture } from '../screening/analyze.js';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const symbolsPath = fileURLToPath(new URL('../fixtures/symbols-assist.json', import.meta.url));
const schedulePath = fileURLToPath(new URL('../fixtures/schedule-assist.json', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'projection-assist-'));
const archive = join(directory, 'archive');

async function command(...args) {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { maxBuffer: 8 * 1024 * 1024, timeout: 15_000, windowsHide: true });
  return JSON.parse(stdout);
}

const start = performance.now();
try {
  await mkdir(archive);
  const capturePath = join(directory, 'assist.lux');
  await command('capture', '--out', capturePath, '--profile', 'assist');

  // 1. Offline intake of the two-device training capture.
  const symbols = await readFile(symbolsPath);
  const schedule = await readFile(schedulePath);
  const baseline = await analyzeCapture(
    (await import('node:fs')).createReadStream(capturePath), symbols, schedule);

  const matinee = baseline.screenings.find(s => s.id === 'city-matinee');
  const evening = baseline.screenings.find(s => s.id === 'city-evening');
  const hill = baseline.screenings.find(s => s.id === 'hill-matinee');

  // Ready: the assist channel confirms on time, bound to the original token,
  // with one retransmit collapsed and one physical duplicate counted once.
  assert.equal(matinee.disposition, 'clear');
  assert.equal(matinee.assist.state, 'on-time');
  assert.equal(matinee.assist.token, 501);
  assert.equal(matinee.assist.readyMs, 1795000000078);
  assert.equal(matinee.assistChannel.requestCount, 2);
  assert.equal(matinee.assistChannel.distinctTokens, 1);
  assert.equal(matinee.assistChannel.retransmits, 1);
  assert.equal(baseline.reconstruction.duplicates, 1);

  // Pending: a later request never gets a valid confirmation; the matinee token
  // arriving inside this window is stale and cannot prove the current promise.
  assert.equal(evening.disposition, 'review');
  assert.equal(evening.assist.state, 'pending');
  assert.equal(evening.assist.token, 712);
  assert.ok(evening.assistChannel.notices.some(n => n.code === 'stale-assist-confirm'));

  // The legacy single-controller screening keeps its original evidence rules.
  assert.equal(hill.disposition, 'clear');
  assert.equal(hill.assist.state, 'on-time');
  assert.equal(hill.assistChannel, undefined);

  // 2. Delivery-order changes must not change any fact-determined verdict.
  const frames = await trainingCapture('assist');
  const verdict = report => JSON.stringify(report.screenings.map(s => [
    s.id, s.disposition, s.assist.state, s.assist.readyMs, s.assist.token,
    s.assistChannel?.state, (s.assistChannel?.notices ?? []).map(n => n.code).sort()
  ]));
  const permutations = [
    [...frames].reverse(),
    frames.filter((_, i) => i % 2 === 0).concat(frames.filter((_, i) => i % 2 === 1)),
    [...frames].sort((a, b) =>
      b.readUInt32LE(12) - a.readUInt32LE(12) || a.readUInt32LE(8) - b.readUInt32LE(8))
  ];
  for (const reordered of permutations) {
    const report = await analyzeCapture(reordered, symbols, schedule);
    assert.equal(verdict(report), verdict(baseline), 'verdict changed under reordering');
    assert.equal(report.reconstruction.duplicates, baseline.reconstruction.duplicates);
  }

  // 3. Archive intake, idempotent re-ingest, replay and frame-level traceback.
  const saved = await command('ingest', '--archive', archive,
    '--capture', capturePath, '--symbols', symbolsPath, '--schedule', schedulePath);
  const again = await command('ingest', '--archive', archive,
    '--capture', capturePath, '--symbols', symbolsPath, '--schedule', schedulePath);
  assert.equal(again.id, saved.id);
  const replayed = await command('replay', '--archive', archive, '--id', saved.id);
  assert.equal(replayed.report.totals.clear, 2);
  assert.equal(replayed.report.totals.review, 1);
  const detail = await command('investigate', '--archive', archive,
    '--id', saved.id, '--screening', 'city-matinee');
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));
  const devices = new Set(detail.frames.map(frame => frame.record.device));
  assert.ok(devices.has(1) && devices.has(3), 'traceback covers both sides');

  // 4. Reordered bytes are a different object, yet replay yields the same verdicts.
  const reorderedPath = join(directory, 'assist-reordered.lux');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(reorderedPath, Buffer.concat(permutations[0]));
  const savedReordered = await command('ingest', '--archive', archive,
    '--capture', reorderedPath, '--symbols', symbolsPath, '--schedule', schedulePath);
  const replayReordered = await command('replay', '--archive', archive, '--id', savedReordered.id);
  assert.equal(verdict(replayReordered.report), verdict(baseline));

  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(elapsedMs < 25_000);
  console.log(JSON.stringify({
    profile: 'assist',
    ready: { screening: 'city-matinee', token: matinee.assist.token, readyMs: matinee.assist.readyMs },
    pending: { screening: 'city-evening', token: evening.assist.token },
    retransmits: matinee.assistChannel.retransmits,
    orderPermutations: permutations.length,
    receipt: saved.id.slice(0, 12),
    elapsedMs
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
