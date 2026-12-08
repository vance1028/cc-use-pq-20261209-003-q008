function lowerBound(spans, closesMs) {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (spans[middle].startMs < closesMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function lane(row) {
  return `${row.bootOffset}/${row.run}`;
}

export class CoverageIndex {
  #devices = new Map();

  constructor(spans) {
    for (const span of spans) {
      let records = this.#devices.get(span.device);
      if (!records) {
        records = { spans: [], maxEnd: [] };
        this.#devices.set(span.device, records);
      }
      records.spans.push(span);
    }
    for (const { spans, maxEnd } of this.#devices.values()) {
      spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      let ceiling = 0;
      for (const span of spans) {
        ceiling = Math.max(ceiling, span.endMs);
        maxEnd.push(ceiling);
      }
    }
  }

  inspect(slot) {
    const records = this.#devices.get(slot.device);
    if (!records) return { distinctRuns: 0, spans: [], complete: false };
    const { spans, maxEnd } = records;
    const intersecting = [];
    for (let i = lowerBound(spans, slot.closesMs) - 1; i >= 0 && maxEnd[i] > slot.opensMs; i--) {
      if (spans[i].endMs > slot.opensMs) intersecting.push(spans[i]);
    }
    intersecting.reverse();
    const distinctRuns = new Set(intersecting.map(lane)).size;
    const complete = distinctRuns === 1 && intersecting.some(span =>
      span.startMs <= slot.opensMs && span.endMs >= slot.closesMs);
    return { distinctRuns, spans: intersecting, complete };
  }
}
