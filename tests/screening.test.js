import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { trainingCapture } from '../capture/controller.js';
import { analyzeCapture, parseDocument } from '../screening/analyze.js';
import { readSchedule, assignEvents } from '../screening/schedule.js';
import { assessScreenings } from '../screening/assessment.js';
import { CoverageIndex } from '../screening/coverage.js';
import { triage } from '../screening/triage.js';

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const plan = await readFile(new URL('../fixtures/schedule.json', import.meta.url));

function slot(other = {}) {
  return { id: 'matinee', venue: 'Training Hill Hall', device: 2, opensMs: 100,
    closesMs: 200, pictureDueMs: 135, assistDueMs: 155, assistRequired: true, ...other };
}

function schedule(...screenings) {
  return readSchedule({ version: 1, screenings }).byDevice;
}

function cue(cueName, wallMs, seq, other = {}) {
  return { symbol: { status: 'resolved', cue: cueName, loadOffset: 80 },
    wallMs, epoch: 1, run: 0, seq, offset: 40 * seq, bootOffset: 0,
    clockOffsets: [40, 800], device: 2, value: 0, ...other };
}

function span(other = {}) {
  return { device: 2, epoch: 1, run: 0, bootOffset: 0,
    startMs: 100, endMs: 200, startOffset: 40, endOffset: 800, ...other };
}

const assess = (events = [], coverage = [span()], window = slot()) =>
  assessScreenings({ byDevice: schedule(window), assistBindings: new Map() },
    { events, coverage }).screenings[0];

test('relocated cues across clocks become distinct, auditable screening outcomes', async () => {
  const report = await analyzeCapture(await trainingCapture('incident'), symbols, plan);
  const city = report.screenings.find(row => row.id === 'city-matinee');
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  assert.deepEqual(report.totals, { review: 1, clear: 1, insufficient: 0 });
  assert.equal(city.coverage, 'complete');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(hill.picture.state, 'on-time');
  assert.equal(city.assist.state, 'on-time');
  assert.equal(city.interruptions[0].state, 'restored');
  assert.equal(city.interruptions[0].reasonCode, 7);
  assert.equal(city.interruptions[0].durationMs, 22);
  assert.notEqual(city.request.evidence[0].loadOffset, hill.request.evidence[0].loadOffset);
  assert.equal(city.picture.evidence[0].clockOffsets.length, 2);
  const diagnostic = triage(report, city.id);
  assert.equal(diagnostic.diagnostics.length, 0);
  assert.ok(diagnostic.evidence.some(entry => entry.purposes.includes('coverage-start')));
  assert.ok(diagnostic.checks.some(entry => entry.kind === 'signal-interruption'));
});

test('a lost record in one device does not taint another device or create an absence', async () => {
  const report = await analyzeCapture(await trainingCapture('incomplete'), symbols, plan);
  const city = report.screenings.find(row => row.id === 'city-matinee');
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  assert.equal(city.assist.state, 'undetermined');
  assert.equal(city.picture.state, 'undetermined');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(hill.disposition, 'clear');
  assert.equal(report.reconstruction.gaps, 1);
  const detail = triage(report, city.id);
  assert.equal(detail.checks[0].kind, 'coverage-unconfirmed');
  assert.ok(detail.diagnostics.some(issue => issue.code === 'sequence-gap'));
  assert.ok(!triage(report, hill.id).diagnostics.length);
});

test('absence requires an uninterrupted covering run and a prior request where applicable', () => {
  const missingRequest = assess();
  assert.equal(missingRequest.request.state, 'missing');
  assert.equal(missingRequest.picture.state, 'undetermined');
  const request = cue('request', 110, 3);
  const blocked = assess([request], [span({ endMs: 165 }), span({ startMs: 166, run: 1 })]);
  assert.equal(blocked.coverage, 'partial');
  assert.equal(blocked.assist.state, 'undetermined');
  const absent = assess([request]);
  assert.equal(absent.picture.state, 'missing');
  assert.equal(absent.assist.state, 'missing');
  assert.equal(absent.disposition, 'review');
});

test('windows are half open, adjacent slots can share a boundary, and untimed cues stay unassigned', () => {
  const matrix = schedule(slot(), slot({ id: 'evening', opensMs: 200, closesMs: 300,
    pictureDueMs: 235, assistDueMs: 255 }));
  const first = cue('request', 100, 3);
  const second = cue('request', 200, 4);
  const failedBoundary = cue('stop', 300, 5);
  const other = cue('stop', 175, 6, { device: 4 });
  const noClock = cue('assist', null, 7);
  const assignment = assignEvents({ byDevice: matrix, assistBindings: new Map() },
    [first, second, failedBoundary, other, noClock]);
  assert.deepEqual(assignment.byScreening.get('matinee'),
    [{ ...first, role: 'play' }]);
  assert.deepEqual(assignment.byScreening.get('evening'),
    [{ ...second, role: 'play' }]);
  assert.deepEqual(assignment.unattached, { unplannedDevice: 1, outsideWindow: 1, unknownTime: 1 });
  assert.throws(() => schedule(slot(), slot({ id: 'second', opensMs: 125 })), /overlapping/);
});

test('ambiguous cues block an absence claim without hiding an observed deadline violation', () => {
  const report = assess([
    cue('request', 120, 3), cue('picture', 140, 4),
    cue('assist', 150, 5, { symbol: { status: 'unknown-image' } }), cue('stop', 180, 6)
  ]);
  assert.equal(report.picture.state, 'late');
  assert.equal(report.picture.delayMs, 5);
  assert.equal(report.assist.state, 'undetermined');
  assert.equal(report.notices[0].code, 'unresolved-cue');
  assert.equal(report.disposition, 'review');
});

test('a reboot cannot silently complete a prior request', () => {
  const later = { bootOffset: 180, epoch: 2 };
  const report = assess([
    cue('request', 110, 3),
    cue('picture', 128, 7, later), cue('stop', 160, 8, later)
  ], [span(), span({ startMs: 125, ...later })]);
  assert.equal(report.request.state, 'observed');
  assert.equal(report.picture.state, 'undetermined');
  assert.equal(report.stop.state, 'undetermined');
  assert.equal(report.coverage, 'partial');
  assert.deepEqual(report.notices.map(item => item.code), ['cue-outside-request-run', 'cue-outside-request-run']);
});

test('stop closes an open interruption without manufacturing a restore', () => {
  const base = [cue('request', 102, 3), cue('picture', 125, 4), cue('underrun', 149, 5, { value: 17 })];
  const ended = assess([...base, cue('stop', 180, 6), cue('restore', 185, 7)]);
  const open = assess(base, [span({ endMs: 170 })]);
  assert.equal(ended.interruptions[0].state, 'stopped-before-restore');
  assert.equal(ended.interruptions[0].durationMs, 31);
  assert.equal(ended.interruptions[0].reasonCode, 17);
  assert.equal(ended.notices[0].code, 'cue-after-stop');
  assert.equal(open.interruptions[0].state, 'end-undetermined');
  assert.equal(open.interruptions[0].durationMs, null);
});

test('optional auxiliary audio does not change an otherwise satisfied screening', () => {
  const cues = [cue('request', 103, 3), cue('picture', 135, 4), cue('stop', 193, 5)];
  const optional = assess(cues, [span()], slot({ assistRequired: false }));
  assert.equal(optional.picture.state, 'on-time');
  assert.equal(optional.assist.state, 'not-required');
  assert.equal(optional.disposition, 'clear');
  assert.equal(assess(cues).assist.state, 'missing');
});

test('an interval starting at close or ending at open cannot taint a fully covered slot', () => {
  const index = new CoverageIndex([span({ run: 4, startMs: 200, endMs: 203 }),
    span(), span({ run: 3, startMs: 90, endMs: 100 }), span({ startMs: 50, endMs: 900, device: 3 })]);
  const result = index.inspect(slot());
  assert.ok(result.complete);
  assert.equal(result.distinctRuns, 1);
  assert.equal(result.spans.length, 1);
  assert.equal(index.inspect(slot({ opensMs: 201, closesMs: 204 })).complete, false);
});

test('assist device bindings are validated and cannot overlap a controller role', () => {
  assert.throws(() => schedule(slot({ assistDevice: 2 })), /invalid assist device binding/);
  assert.throws(() => schedule(slot({ assistDevice: 0 })), /invalid assist device binding/);
  assert.throws(() => schedule(slot({ assistDevice: 9, assistRequired: false })),
    /assist device binding requires/);
  const bound = schedule(slot({ assistDevice: 3 }));
  assert.equal(bound.get(2)[0].assistDevice, 3);
  // Device 3 cannot simultaneously be a play controller.
  assert.throws(() => schedule(slot({ assistDevice: 3 }),
    slot({ id: 'other', device: 3, opensMs: 300, closesMs: 400, pictureDueMs: 335, assistDueMs: 355 })),
    /both a play controller and an assist device/);
});

test('malformed public inputs are distinguished from unconfirmed evidence', async () => {
  assert.throws(() => parseDocument(Buffer.from([0xff]), 'schedule'), /invalid schedule JSON/);
  assert.throws(() => schedule(slot({ assistDueMs: 130 })), /invalid screening window/);
  assert.throws(() => schedule(slot({ venue: 'unsafe\nname' })), /invalid or duplicate screening/);
  await assert.rejects(() => analyzeCapture([], symbols, Buffer.from('{}')), /schedule must contain/);
  const empty = await analyzeCapture([], symbols, plan);
  assert.deepEqual(empty.totals, { review: 0, clear: 0, insufficient: 2 });
  assert.equal(empty.capture.frames, 0);
});
