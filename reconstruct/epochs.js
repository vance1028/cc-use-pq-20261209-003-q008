import { UINT32 } from '../capture/frame.js';

const MAX_FORWARD = 0x7fffffff;

function sameRecord(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => key === 'offset' || Object.is(left[key], right[key]));
}

/**
 * Restore one device's logical run stream independently of the physical order
 * in which its frames were captured or interleaved.
 *
 * Byte offsets are assigned at decode time from stream position, so they move
 * when delivery is reordered and cannot identify runs. The order-independent
 * identity is the boot frame's non-zero epoch: every boot starts a fresh run
 * with its own sequence space beginning at zero. Records are grouped by the run
 * they belong to using sequence continuity against each run's anchor, then
 * sorted by sequence within the run. Every byte copy is retained — identical
 * re-deliveries and conflicting copies are adjudicated by the state machine —
 * so the result depends only on frame contents, never on arrival order.
 */
function normalizeDevice(stream) {
  const boots = stream.filter(record => record.kind === 'boot' && record.seq === 0);
  if (!boots.length) {
    return [...stream].sort((a, b) => a.seq - b.seq);
  }
  // Runs are anchored by boots and ordered purely by their starting tick, which
  // is frame content and therefore invariant under re-delivery or interleaving.
  // One run per distinct boot epoch: a duplicate boot carrying an anchored epoch
  // is a stale re-delivery that joins its epoch's group for the state machine.
  const anchorByEpoch = new Map();
  for (const boot of boots) {
    if (!anchorByEpoch.has(boot.epoch)) {
      anchorByEpoch.set(boot.epoch, { epoch: boot.epoch, tick: boot.tick });
    }
  }
  const anchors = [...anchorByEpoch.values()]
    .sort((a, b) => a.tick - b.tick || a.epoch - b.epoch);
  const groupIndexByEpoch = new Map(anchors.map((anchor, index) => [anchor.epoch, index]));
  // For each reboot boundary tick, find the contiguous low-sequence prefix that
  // the restarted run owns: every sequence from zero up to the first gap. The
  // old run's high tail sequence sits beyond that gap and stays behind.
  const newRunSeqsAt = new Map();
  for (const anchor of anchors.slice(1)) {
    const seqs = [...new Set(stream
      .filter(record => record.tick === anchor.tick)
      .map(record => record.seq))].sort((a, b) => a - b);
    const owned = new Set([0]);
    for (let i = 1; i < seqs.length && seqs[i] === seqs[i - 1] + 1; i++) {
      owned.add(seqs[i]);
    }
    newRunSeqsAt.set(anchor.tick, owned);
  }
  const groups = anchors.map(() => []);
  for (const boot of boots) groups[groupIndexByEpoch.get(boot.epoch)].push(boot);
  // A boot frame whose tick differs from its epoch's anchor tick is a stale
  // re-delivery of an earlier run after a newer run has started. Emit it after
  // all anchored runs so the state machine records it as an old boot. The
  // decision uses only frame contents (epoch and tick), never delivery order.
  const anchorTickByEpoch = new Map(anchors.map(anchor => [anchor.epoch, anchor.tick]));
  const staleBoots = boots.filter(boot => boot.tick !== anchorTickByEpoch.get(boot.epoch));

  const runIndexAt = (tick, seq, kind) => {
    let index = 0;
    while (index + 1 < anchors.length && anchors[index + 1].tick <= tick) index++;
    if (kind !== 'boot') {
      const boundary = anchors[index];
      const owned = boundary && newRunSeqsAt.get(boundary.tick);
      if (owned && boundary.tick === tick && owned.has(seq)) return index;
      if (owned && boundary.tick === tick) return index - 1;
    }
    return index;
  };
  for (const record of stream) {
    if (record.kind === 'boot' && record.seq === 0) continue;
    groups[runIndexAt(record.tick, record.seq, record.kind)].push(record);
  }
  // Sequence number is authoritative within a run; duplicate copies stay
  // adjacent so the state machine treats them as one logical record. Stale
  // boots (an earlier epoch re-delivered after a newer run began) are emitted
  // last so the state machine classifies them as old boots.
  const staleSet = new Set(staleBoots);
  const ordered = [];
  for (const group of groups) {
    group.sort((a, b) => a.seq - b.seq);
    for (const record of group) {
      if (!staleSet.has(record)) ordered.push(record);
    }
  }
  ordered.push(...staleBoots);
  return ordered;
}

export function partitionEpochs(records) {
  const byDevice = new Map();
  for (const record of records) {
    let stream = byDevice.get(record.device);
    if (!stream) {
      stream = [];
      byDevice.set(record.device, stream);
    }
    stream.push(record);
  }
  const ordered = [];
  for (const stream of byDevice.values()) ordered.push(...normalizeDevice(stream));

  const devices = new Map();
  const issues = [];
  const epochs = [];
  const stats = { duplicates: 0, ignored: 0, gaps: 0 };
  for (const record of ordered) {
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
