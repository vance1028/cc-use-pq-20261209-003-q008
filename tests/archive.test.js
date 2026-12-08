import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeTrainingCapture } from '../capture/controller.js';
import { ingestCase, inspectCase, replayCase } from '../archive/case.js';
import { investigateCase } from '../archive/investigate.js';
import { compareCases } from '../archive/compare.js';
import { ObjectStore } from '../archive/objects.js';

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const schedule = await readFile(new URL('../fixtures/schedule.json', import.meta.url));

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'projection-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = {
    capture: join(directory, 'dynamic.lux'),
    schedule: join(directory, 'schedule.json'),
    symbols: join(directory, 'symbols.json')
  };
  await writeTrainingCapture(paths.capture, 'incident');
  await writeFile(paths.schedule, schedule);
  await writeFile(paths.symbols, symbols);
  return { paths, root: join(directory, 'store') };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('concurrent intake commits one immutable receipt and exactly one set of byte objects', async t => {
  const { root, paths } = await setup(t);
  const [first, second, third] = await Promise.all([
    ingestCase(root, paths), ingestCase(root, paths), ingestCase(root, paths)
  ]);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.deepEqual(await readdir(join(root, 'receipts')), [first.id]);
  assert.deepEqual((await readdir(join(root, 'objects'))).sort(),
    Object.values(first.receipt.objects).map(item => item.sha256).sort());
  for (const [role, object] of Object.entries(first.receipt.objects)) {
    const stored = await readFile(join(root, 'objects', object.sha256));
    assert.equal(object.bytes, stored.length);
    assert.equal(object.sha256, digest(stored));
    if (role !== 'report') assert.deepEqual(stored, await readFile(paths[role]));
  }
  const loaded = await inspectCase(root, first.id);
  assert.deepEqual(loaded.report.totals, first.totals);
  assert.deepEqual(await replayCase(root, first.id), loaded);
});

test('malformed intake can retry with corrected bytes without inventing a receipt', async t => {
  const { root, paths } = await setup(t);
  await writeFile(paths.schedule, Buffer.from('invalid'));
  await assert.rejects(() => ingestCase(root, paths), /invalid schedule JSON/);
  await assert.rejects(() => readdir(join(root, 'receipts')), error => error.code === 'ENOENT');
  const staged = await readdir(join(root, 'objects'));
  assert.equal(staged.length, 3);
  assert.ok(staged.every(file => /^[\da-f]{64}$/.test(file)));
  await writeFile(paths.schedule, schedule);
  const saved = await ingestCase(root, paths);
  assert.equal(saved.totals.review, 1);
  assert.equal((await readdir(join(root, 'receipts'))).length, 1);
  assert.equal((await replayCase(root, saved.id)).id, saved.id);
});

test('same-length tampering is detected during replay even if the cached report is intact', async t => {
  const { root, paths } = await setup(t);
  const saved = await ingestCase(root, paths);
  const path = join(root, 'objects', saved.receipt.objects.capture.sha256);
  const original = await readFile(path);
  const tampered = Buffer.from(original);
  tampered[31] ^= 1;
  await writeFile(path, tampered);
  assert.equal((await inspectCase(root, saved.id)).report.totals.review, 1);
  await assert.rejects(() => replayCase(root, saved.id), /object integrity mismatch/);
  await assert.rejects(() => investigateCase(root, saved.id, 'city-matinee'), /object integrity mismatch/);
  await assert.rejects(() => ingestCase(root, paths), /object integrity mismatch/);
  await writeFile(path, original);
  assert.equal((await replayCase(root, saved.id)).report.totals.clear, 1);
});

test('receipt with an altered stored report and mismatched analysis fails replay', async t => {
  const { root, paths } = await setup(t);
  const valid = await ingestCase(root, paths);
  const store = new ObjectStore(root);
  const original = (await inspectCase(root, valid.id)).report;
  const altered = Buffer.from(JSON.stringify({ ...original, totals: { clear: 2, review: 0, insufficient: 0 } }) + '\n');
  const report = await store.put('objects', [altered], 1024 * 1024);
  const receipt = Buffer.from(JSON.stringify({
    ...valid.receipt, objects: { ...valid.receipt.objects, report }
  }) + '\n');
  const forged = await store.put('receipts', [receipt], 16384);
  assert.equal((await inspectCase(root, forged.sha256)).report.totals.clear, 2);
  await assert.rejects(() => replayCase(root, forged.sha256), /differs from replay/);
});

test('verified investigation exposes samples and their physical dependencies', async t => {
  const { root, paths } = await setup(t);
  const saved = await ingestCase(root, paths);
  const details = await investigateCase(root, saved.id, 'city-matinee');
  assert.equal(details.disposition, 'review');
  const pictureFrame = details.frames.find(frame => frame.purposes.includes('picture'));
  assert.equal(pictureFrame.record.pc, 0x101034);
  assert.ok(details.frames.some(frame => frame.record.kind === 'boot'));
  assert.ok(details.frames.some(frame => frame.record.kind === 'clock'));
  assert.ok(details.frames.some(frame => frame.record.kind === 'load'));
  assert.ok(details.frames.every(frame => frame.record.device === 1));
  assert.equal(new Set(details.frames.map(frame => frame.offset)).size, details.frames.length);
  assert.equal(pictureFrame.hex.length, 80);
  await assert.rejects(() => investigateCase(root, saved.id, 'missing'), /unknown screening/);
});

test('orphan scratch files and interruptions do not make a receipt unreadable', async t => {
  const { root, paths } = await setup(t);
  await mkdir(join(root, 'receipts'), { recursive: true });
  await writeFile(join(root, 'receipts', '.stage-partial'), Buffer.from('incomplete'));
  const saved = await ingestCase(root, paths);
  const path = join(root, 'objects', saved.receipt.objects.report.sha256);
  const parked = join(root, 'objects', '.stage-before-rename');
  await rename(path, parked);
  await assert.rejects(() => inspectCase(root, saved.id), error => error.code === 'ENOENT');
  await rename(parked, path);
  assert.equal((await replayCase(root, saved.id)).report.version, 1);
  assert.equal((await readFile(join(root, 'receipts', '.stage-partial'))).toString(), 'incomplete');
});

test('archive namespaces and identifier checks reject path-shaped input', async t => {
  const { root } = await setup(t);
  await assert.rejects(() => inspectCase(root, '../objects/abc'), /expected SHA-256/);
  const store = new ObjectStore(root);
  await assert.rejects(() => store.put('../escape', [Buffer.from('abc')], 3), /unknown archive namespace/);
  await assert.rejects(() => store.put('objects', [Buffer.from('ab'), Buffer.from('cd')], 3), /exceeds/);
  assert.deepEqual(await readdir(join(root, 'objects')), []);
});

test('compare verifies both captures and distinguishes missing evidence from change', async t => {
  const { root, paths } = await setup(t);
  const before = await ingestCase(root, paths);
  const incomplete = join(root, 'incomplete.lux');
  const clear = join(root, 'clear.lux');
  await writeTrainingCapture(incomplete, 'incomplete');
  await writeTrainingCapture(clear, 'clear');
  const damaged = await ingestCase(root, { ...paths, capture: incomplete });
  const clean = await ingestCase(root, { ...paths, capture: clear });
  const comparison = await compareCases(root, before.id, damaged.id);
  assert.equal(comparison.screenings.find(row => row.id === 'city-matinee').status, 'inconclusive');
  assert.equal(comparison.screenings.find(row => row.id === 'hill-matinee').status, 'stable');
  const observed = await compareCases(root, before.id, clean.id);
  const city = observed.screenings.find(row => row.id === 'city-matinee');
  assert.equal(city.status, 'changed');
  assert.equal(city.interruptions.before.length, 1);
  assert.equal(city.interruptions.after.length, 0);
  await writeFile(paths.schedule, Buffer.concat([schedule, Buffer.from('\n')]));
  const differentBasis = await ingestCase(root, paths);
  await assert.rejects(() => compareCases(root, before.id, differentBasis.id), /different archived schedule/);
});
