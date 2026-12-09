const MARKERS = ['picture', 'assist'];

function byId(rows) {
  return new Map(rows.map(row => [row.id, row]));
}

function sameAssignment(left, right) {
  return left.device === right.device && left.venue === right.venue &&
    left.window.opensMs === right.window.opensMs &&
    left.window.closesMs === right.window.closesMs;
}

function markers(before, after) {
  const changes = [];
  for (const marker of MARKERS) {
    const previous = before[marker];
    const current = after[marker];
    if (previous.state !== current.state || previous.delayMs !== current.delayMs) {
      changes.push({
        marker, before: previous.state, after: current.state,
        beforeDelayMs: previous.delayMs ?? null, afterDelayMs: current.delayMs ?? null,
        beforeOffsets: previous.evidence.map(row => row.offset),
        afterOffsets: current.evidence.map(row => row.offset)
      });
    }
  }
  const beforeChannel = before.assistChannel;
  const afterChannel = after.assistChannel;
  if (beforeChannel || afterChannel) {
    const state = channel => channel ? channel.state : 'unbound';
    const ready = channel => channel?.readyMs ?? null;
    if (state(beforeChannel) !== state(afterChannel) || ready(beforeChannel) !== ready(afterChannel)) {
      changes.push({
        marker: 'assist-channel',
        before: state(beforeChannel), after: state(afterChannel),
        beforeDelayMs: ready(beforeChannel), afterDelayMs: ready(afterChannel),
        beforeOffsets: beforeChannel?.confirmationEvidence.map(row => row.offset) ?? [],
        afterOffsets: afterChannel?.confirmationEvidence.map(row => row.offset) ?? []
      });
    }
  }
  return changes;
}

function interruptions(row) {
  return row.interruptions.map(entry => ({
    ending: entry.state,
    durationMs: entry.durationMs,
    reasonCode: entry.reasonCode,
    offsets: entry.evidence.map(cue => cue.offset)
  }));
}

function matchesInterruption(before, after) {
  return before.ending === after.ending && before.durationMs === after.durationMs &&
    before.reasonCode === after.reasonCode;
}

function interruptionDifference(before, after) {
  const previous = interruptions(before);
  const current = interruptions(after);
  const changed = previous.length !== current.length ||
    previous.some((entry, index) => !matchesInterruption(entry, current[index]));
  return changed ? { before: previous, after: current } : null;
}

function comparable(before, after) {
  return before.coverage === 'complete' && after.coverage === 'complete' &&
    [before, after].every(row => row.disposition !== 'insufficient' &&
      [row.request, row.picture, row.assist, row.stop].every(subject => subject.state !== 'undetermined'));
}

export function compareReports(before, after) {
  const previous = byId(before.screenings);
  const current = byId(after.screenings);
  const ids = [...new Set([...previous.keys(), ...current.keys()])].sort();
  const screenings = [];
  const totals = { changed: 0, stable: 0, inconclusive: 0, unmatched: 0 };
  for (const id of ids) {
    const left = previous.get(id);
    const right = current.get(id);
    if (!left || !right || !sameAssignment(left, right)) {
      screenings.push({ id, status: 'unmatched', reason: !left ? 'new' : !right ? 'removed' : 'assignment-changed' });
      totals.unmatched++;
      continue;
    }
    const milestones = markers(left, right);
    const signal = interruptionDifference(left, right);
    let status;
    if (!comparable(left, right)) {
      status = 'inconclusive';
    } else {
      status = milestones.length || signal || left.disposition !== right.disposition ||
        left.stop.state !== right.stop.state || left.request.state !== right.request.state ? 'changed' : 'stable';
    }
    screenings.push({
      id, status,
      before: { disposition: left.disposition, coverage: left.coverage, stop: left.stop.state, request: left.request.state },
      after: { disposition: right.disposition, coverage: right.coverage, stop: right.stop.state, request: right.request.state },
      milestones, interruptions: signal
    });
    totals[status]++;
  }
  return { screenings, totals };
}
