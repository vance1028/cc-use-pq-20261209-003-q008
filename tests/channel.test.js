import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { trainingCapture } from '../capture/controller.js';
import { analyzeCapture } from '../screening/analyze.js';
import { assessChannel } from '../screening/channel.js';
import { CoverageIndex } from '../screening/coverage.js';

const symbols = await readFile(new URL('../fixtures/symbols-assist.json', import.meta.url));
const schedule = await readFile(new URL('../fixtures/schedule-assist.json', import.meta.url));

function slot(overrides = {}) {
  return {
    id: 'matinee', venue: 'Hall', device: 1, assistDevice: 3,
    opensMs: 100, closesMs: 300, pictureDueMs: 150, assistDueMs: 200,
    assistRequired: true, ...overrides
  };
}

function event(cue, wallMs, role, device, other = {}) {
  return {
    kind: 'sample', symbol: { status: 'resolved', cue, loadOffset: 40 },
    wallMs, role, device, epoch: 1, run: 0, seq: other.seq ?? 1,
    offset: other.offset ?? 40, bootOffset: 0, clockOffsets: [80],
    pc: 100, value: other.value ?? 0, tick: wallMs, ...other
  };
}

function span(device, startMs = 90, endMs = 310) {
  return { device, epoch: 1, run: 0, bootOffset: 0, startMs, endMs,
    startOffset: 40, endOffset: 800 };
}

function assess(events, slotOverrides = {}) {
  const window = slot(slotOverrides);
  const devices = new Set(events.map(e => e.device));
  const coverage = new CoverageIndex([...devices].map(d => span(d)));
  return assessChannel(window, events, coverage);
}

test('identical confirmation testimony collapses to a single effective proof', () => {
  // At this layer physical re-deliveries have already been folded by epoch
  // partitioning; the channel still must not let repeated confirmations of one
  // token create more than one effective matching.
  const events = [
    event('assist-request', 120, 'play', 1, { value: 501, seq: 2 }),
    event('assist-request', 130, 'play', 1, { value: 501, seq: 3 }),
    event('assist-confirm', 160, 'assist', 3, { value: 501, seq: 4 })
  ];
  const result = assess(events);
  assert.equal(result.state, 'on-time');
  assert.equal(result.token, 501);
  assert.equal(result.readyMs, 160);
  assert.equal(result.distinctTokens, 1);
  assert.equal(result.retransmits, 1);
  assert.equal(result.confirmationEvidence.length, 1);
  assert.equal(result.evidence.length, 2);
});

test('a late confirmation is still a single on-time-or-late verdict against its deadline', () => {
  const events = [
    event('assist-request', 120, 'play', 1, { value: 9 }),
    event('assist-confirm', 240, 'assist', 3, { value: 9 })
  ];
  const result = assess(events);
  assert.equal(result.state, 'late');
  assert.equal(result.readyMs, 240);
});

test('a confirmation carrying a different token cannot prove the current request', () => {
  const events = [
    event('assist-request', 120, 'play', 1, { value: 712 }),
    event('assist-confirm', 150, 'assist', 3, { value: 501 })
  ];
  const result = assess(events);
  assert.equal(result.state, 'pending');
  assert.equal(result.token, 712);
  assert.ok(result.notices.some(n => n.code === 'stale-assist-confirm'));
});

test('fully covered absence of any confirmation leaves the channel pending', () => {
  const events = [
    event('assist-request', 120, 'play', 1, { value: 31 }),
    event('assist-request', 140, 'play', 1, { value: 31, seq: 2 }),
    // Assist device has a resolved heartbeat proving continuous coverage but
    // never emits a confirmation.
    event('assist-confirm', 160, 'assist', 3, { value: 0, symbol: {
      status: 'resolved', cue: 'heartbeat', loadOffset: 40
    } })
  ];
  const result = assess(events);
  assert.equal(result.state, 'pending');
  assert.equal(result.token, 31);
  assert.equal(result.retransmits, 1);
});

test('two distinct request tokens in one window cannot yield a ready verdict', () => {
  const events = [
    event('assist-request', 120, 'play', 1, { value: 1, seq: 2 }),
    event('assist-request', 130, 'play', 1, { value: 2, seq: 3 }),
    event('assist-confirm', 150, 'assist', 3, { value: 1, seq: 4 })
  ];
  const result = assess(events);
  assert.equal(result.state, 'undetermined');
  assert.ok(result.notices.some(n => n.code === 'multiple-assist-tokens'));
});

test('a reboot supersedes confirmations produced by the earlier assist boot', () => {
  const events = [
    event('assist-request', 120, 'play', 1, { value: 7, seq: 2 }),
    event('assist-confirm', 150, 'assist', 3,
      { value: 7, run: 0, bootOffset: 0, seq: 5, offset: 200 }),
    event('assist-confirm', 170, 'assist', 3,
      { value: 7, run: 1, bootOffset: 500, seq: 2, offset: 600 })
  ];
  const coverage = new CoverageIndex([
    span(1),
    { ...span(3), run: 0, startMs: 90, endMs: 160 },
    { ...span(3), run: 1, bootOffset: 500, startMs: 161, endMs: 310 }
  ]);
  const result = assessChannel(slot(), events, coverage);
  assert.equal(result.rebooted, true);
  assert.ok(result.notices.some(n => n.code === 'assist-confirm-superseded-by-reboot'));
  // The older boot's confirmation can never establish the current listening
  // path; only the post-reboot confirmation remains effective.
  assert.equal(result.confirmationEvidence.length, 1);
  assert.equal(result.confirmationEvidence[0].run, 1);
  assert.equal(result.token, 7);
});

test('end-to-end training capture keeps verdicts stable across delivery reordering', async () => {
  const frames = await trainingCapture('assist');
  const baseline = await analyzeCapture(frames, symbols, schedule);
  const verdict = report => JSON.stringify(report.screenings.map(s => [
    s.id, s.disposition, s.assist.state, s.assist.readyMs, s.assist.token,
    s.assistChannel?.state
  ]));
  const permutations = [
    [...frames].reverse(),
    frames.filter((_, i) => i % 2 === 0).concat(frames.filter((_, i) => i % 2 === 1)),
    [...frames].sort((a, b) =>
      b.readUInt32LE(12) - a.readUInt32LE(12) || a.readUInt32LE(8) - b.readUInt32LE(8))
  ];
  for (const reordered of permutations) {
    const report = await analyzeCapture(reordered, symbols, schedule);
    assert.equal(verdict(report), verdict(baseline));
  }
  const byId = Object.fromEntries(baseline.screenings.map(s => [s.id, s]));
  assert.equal(byId['city-matinee'].assistChannel.state, 'on-time');
  assert.equal(byId['city-evening'].assistChannel.state, 'pending');
  assert.equal(byId['hill-matinee'].assistChannel, undefined);
});
