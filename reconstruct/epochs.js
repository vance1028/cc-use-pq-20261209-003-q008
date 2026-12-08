import { UINT32 } from '../capture/frame.js';

const MAX_FORWARD = 0x7fffffff;

function sameRecord(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => key === 'offset' || Object.is(left[key], right[key]));
}

export function partitionEpochs(records) {
  const devices = new Map();
  const issues = [];
  const epochs = [];
  const stats = { duplicates: 0, ignored: 0, gaps: 0 };
  for (const record of records) {
    let state = devices.get(record.device);
    if (!state) {
      state = { last: null, epoch: null, seen: new Map(), segment: null, bootIds: new Set() };
      devices.set(record.device, state);
    }
    if (record.kind === 'boot' && record.seq !== 0) {
      issues.push({ code: 'invalid-boot-sequence', device: record.device, seq: record.seq, offset: record.offset });
      stats.ignored++;
      if (state.epoch) state.epoch.conflicted = true;
      continue;
    }
    if (record.kind === 'boot' && state.bootIds.has(record.epoch) && record.epoch !== state.epoch?.id) {
      issues.push({ code: 'old-boot', device: record.device, seq: record.seq, offset: record.offset });
      stats.ignored++;
      continue;
    }
    const previous = state.last;
    if (record.kind === 'boot' && previous && record.seq === 0 &&
        record.epoch !== state.epoch?.id) {
      state.seen.clear();
      state.last = null;
    }
    const known = state.seen.get(record.seq);
    if (known) {
      if (sameRecord(known, record)) {
        stats.duplicates++;
      } else {
        issues.push({ code: 'sequence-conflict', device: record.device, seq: record.seq,
          offset: record.offset, earlierOffset: known.offset });
        if (state.epoch) state.epoch.conflicted = true;
      }
      continue;
    }
    if (state.last && record.seq <= state.last.seq) {
      issues.push({ code: 'late-record', device: record.device, seq: record.seq, offset: record.offset });
      stats.ignored++;
      if (state.epoch) state.epoch.conflicted = true;
      continue;
    }
    const gap = state.last && record.seq !== state.last.seq + 1;
    state.seen.set(record.seq, record);
    if (gap) {
      stats.gaps++;
      issues.push({
        code: 'sequence-gap', device: record.device,
        first: state.last.seq + 1, last: record.seq - 1, offset: record.offset
      });
    }

    if (record.kind === 'boot') {
      const epoch = { device: record.device, id: record.epoch, offset: record.offset,
        runs: [], conflicted: false };
      epochs.push(epoch);
      state.bootIds.add(record.epoch);
      state.epoch = epoch;
      state.segment = { rows: [], reason: 'boot' };
      epoch.runs.push(state.segment);
      state.segment.rows.push({ ...record, elapsed: 0 });
    } else if (!state.epoch) {
      issues.push({ code: 'before-boot', device: record.device, seq: record.seq, offset: record.offset });
      stats.ignored++;
    } else {
      const delta = (record.tick - state.last.tick + UINT32 + 1) % (UINT32 + 1);
      const regress = delta > MAX_FORWARD;
      if (regress) issues.push({ code: 'tick-discontinuity', device: record.device,
        seq: record.seq, offset: record.offset });
      if (gap || regress) {
        state.segment = { rows: [], reason: gap ? 'sequence-gap' : 'tick-discontinuity' };
        state.epoch.runs.push(state.segment);
      }
      const prior = state.segment.rows.at(-1);
      state.segment.rows.push({ ...record, elapsed: prior ? prior.elapsed + delta : 0 });
    }
    state.last = record;
  }
  return { epochs, issues, stats };
}
