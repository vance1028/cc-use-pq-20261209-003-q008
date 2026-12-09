import { AddressSpace } from './symbols.js';
import { partitionEpochs } from './epochs.js';
import { calibrateRun } from './clock.js';

function normalizeEpoch(epoch, images) {
  const issues = [];
  const events = [];
  const coverage = [];
  const addressSpace = new AddressSpace(images);
  for (const [runIndex, run] of epoch.runs.entries()) {
    if (runIndex > 0) addressSpace.loseCoverage();
    const clock = calibrateRun(run.rows);
    issues.push(...clock.issues);
    const identity = { device: epoch.device, epoch: epoch.id, bootOffset: epoch.offset, run: runIndex };
    if (!epoch.conflicted) {
      for (const span of clock.coverage) coverage.push({ ...identity, ...span });
    }
    for (const row of run.rows) {
      let problem;
      if (row.kind === 'load') problem = addressSpace.load(row);
      if (row.kind === 'unload') problem = addressSpace.unload(row);
      if (problem) {
        issues.push({ code: problem, device: row.device, seq: row.seq, offset: row.offset });
      }
      if (row.kind !== 'sample') continue;
      const symbol = addressSpace.lookup(row.pc);
      const wallMs = epoch.conflicted ? null : clock.wallAt(row.elapsed);
      const clockOffsets = wallMs === null ? [] : clock.witnessAt(row.elapsed);
      const event = { ...identity, kind: row.kind, seq: row.seq, offset: row.offset, tick: row.tick,
        elapsed: row.elapsed, wallMs, clockOffsets, pc: row.pc, value: row.value, symbol };
      if (wallMs === null) {
        issues.push({ code: 'time-unresolved', device: row.device, seq: row.seq, offset: row.offset });
      }
      if (symbol.status !== 'resolved') {
        issues.push({ code: symbol.status, device: row.device, seq: row.seq, offset: row.offset });
      }
      events.push(event);
    }
  }
  return { issues, coverage, events };
}

function eventOrder(a, b) {
  return (a.wallMs ?? Infinity) - (b.wallMs ?? Infinity) || a.offset - b.offset;
}

export function reconstruct(decoded, images) {
  const parts = partitionEpochs(decoded.records);
  const issues = [...parts.issues];
  const events = [];
  const coverage = [];
  for (const epoch of parts.epochs) {
    const normalized = normalizeEpoch(epoch, images);
    for (const issue of normalized.issues) issues.push(issue);
    for (const event of normalized.events) events.push(event);
    for (const span of normalized.coverage) coverage.push(span);
  }
  events.sort(eventOrder);
  coverage.sort((a, b) => a.device - b.device || a.startMs - b.startMs || a.bootOffset - b.bootOffset);
  issues.sort((a, b) => a.offset - b.offset || a.code.localeCompare(b.code, 'en'));
  return {
    coverage, events, issues,
    stats: { ...parts.stats, epochs: parts.epochs.length, events: events.length,
      unresolved: events.filter(event => event.wallMs === null || event.symbol.status !== 'resolved').length }
  };
}
