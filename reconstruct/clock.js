const RATE_LIMIT_PPM = 20_000;

function acceptable(ticks, ms) {
  return ticks > 0 && ms > 0 &&
    Math.abs(ms - ticks) * 1_000_000 <= ticks * RATE_LIMIT_PPM;
}

export function calibrateRun(rows) {
  const pairs = [];
  const coverage = [];
  const issues = [];
  const exact = new Map();
  const explicit = new Map();
  let prior;
  let reversed = false;
  for (const row of rows) {
    if (row.kind !== 'clock') continue;
    const key = row.elapsed;
    if (exact.has(key) && exact.get(key) !== row.wallMs) {
      exact.set(key, null);
    } else if (!exact.has(key)) {
      exact.set(key, row.wallMs);
      explicit.set(key, row.offset);
    }
    if (prior && (row.elapsed !== prior.elapsed || row.wallMs !== prior.wallMs)) {
      const ticks = row.elapsed - prior.elapsed;
      const ms = row.wallMs - prior.wallMs;
      if (ms < 0) reversed = true;
      const valid = acceptable(ticks, ms);
      if (!valid) {
        issues.push({ code: 'inconsistent-clock', device: row.device,
          seq: row.seq, offset: row.offset, earlierOffset: prior.offset });
      }
      pairs.push({ start: prior.elapsed, end: row.elapsed, wall: prior.wallMs,
        wallEnd: row.wallMs, valid, offsets: [prior.offset, row.offset] });
    }
    prior = row;
  }
  if (reversed) return { wallAt: () => null, witnessAt: () => [], coverage, issues };
  const validPairs = [];
  for (const pair of pairs) {
    if (!pair.valid || exact.get(pair.start) === null || exact.get(pair.end) === null) continue;
    validPairs.push(pair);
    const last = coverage.at(-1);
    if (last?.endMs === pair.wall) {
      last.endMs = pair.wallEnd;
      last.endOffset = pair.offsets[1];
    } else {
      coverage.push({ startMs: pair.wall, endMs: pair.wallEnd,
        startOffset: pair.offsets[0], endOffset: pair.offsets[1] });
    }
  }
  const pairAt = elapsed => {
    let left = 0;
    let right = validPairs.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (validPairs[middle].end <= elapsed) left = middle + 1;
      else right = middle;
    }
    const pair = validPairs[left];
    return pair && elapsed >= pair.start ? pair : null;
  };
  const wallAt = elapsed => {
    if (exact.has(elapsed)) return exact.get(elapsed);
    const pair = pairAt(elapsed);
    if (!pair) return null;
    return pair.wall + Math.round((elapsed - pair.start) *
      (pair.wallEnd - pair.wall) / (pair.end - pair.start));
  };
  const witnessAt = elapsed => {
    if (exact.has(elapsed)) return exact.get(elapsed) === null ? [] : [explicit.get(elapsed)];
    return pairAt(elapsed)?.offsets ?? [];
  };
  return { wallAt, witnessAt, coverage, issues };
}
