import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/projection.js', import.meta.url));
const symbols = fileURLToPath(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = fileURLToPath(new URL('../fixtures/schedule.json', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'projection-accept-'));
const archive = join(directory, 'archive');
const input = profile => join(directory, profile + '.lux');
const common = profile => ['--capture', input(profile), '--symbols', symbols, '--schedule', schedule];

async function command(...args) {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true });
  return JSON.parse(stdout);
}

const start = performance.now();
try {
  await mkdir(archive);
  for (const profile of ['incident', 'clear', 'incomplete']) {
    await command('capture', '--out', input(profile), '--profile', profile);
    assert.ok((await readFile(input(profile))).length > 100);
  }
  const healthy = await command('analyze', ...common('clear'));
  assert.equal(healthy.screenings.find(slot => slot.id === 'hill-matinee').disposition, 'clear');
  const damaged = await command('analyze', ...common('incomplete'));
  const city = damaged.screenings.find(slot => slot.id === 'city-matinee');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(city.picture.state, 'undetermined');
  assert.ok(damaged.capture.issues.some(issue => issue.code === 'bad-crc'));
  const saved = await command('ingest', '--archive', archive, ...common('incident'));
  const repeated = await command('ingest', '--archive', archive, ...common('incident'));
  assert.equal(repeated.id, saved.id);
  const checked = await command('replay', '--archive', archive, '--id', saved.id);
  assert.deepEqual(checked.report.totals, { clear: 1, review: 1, insufficient: 0 });
  const detail = await command('investigate', '--archive', archive, '--id', saved.id,
    '--screening', 'city-matinee');
  assert.ok(detail.checks.some(item => item.kind === 'deadline-observed' && item.detail.delayMs === 5));
  const interruption = detail.checks.find(item => item.kind === 'signal-interruption');
  assert.equal(interruption.detail.durationMs, 22);
  assert.ok(detail.frames.some(frame => frame.record.kind === 'load'));
  assert.ok(detail.frames.every(frame => frame.status === 'verified-frame'));
  const elapsedMs = Math.round(performance.now() - start);
  assert.ok(elapsedMs < 25_000);
  console.log(JSON.stringify({
    profiles: ['incident', 'clear', 'incomplete'],
    totals: checked.report.totals,
    corroboratingFrames: detail.frames.length,
    elapsedMs
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
