import { lane } from './coverage.js';

function note(code, event, extra = {}) {
  return { code, device: event.device, seq: event.seq, offset: event.offset,
    wallMs: event.wallMs, token: event.value, ...extra };
}

function resolved(events, cue) {
  return events.filter(event => event.symbol.status === 'resolved' && event.symbol.cue === cue);
}

/**
 * Correlate assist-channel requests (play controller) with listening-path
 * confirmations (independent assist device) inside one screening window.
 *
 * Both sides start and timestamp independently; the correlation key is the
 * non-zero request token echoed by the assist device. Judgements depend only on
 * token identity, run membership and boot identity — never on physical arrival
 * order inside the capture.
 */
export function assessChannel(slot, events, coverage) {
  const notices = [];
  const playEvents = events.filter(event => event.role === 'play');
  const assistEvents = events.filter(event => event.role === 'assist');
  for (const event of events) {
    if (event.symbol.status !== 'resolved') {
      notices.push(note('unresolved-assist-cue', event, { reason: event.symbol.status }));
    }
  }
  const requests = resolved(playEvents, 'assist-request');
  const confirms = resolved(assistEvents, 'assist-confirm');
  const play = coverage.inspect({ ...slot, device: slot.device });
  const assist = coverage.inspect({ ...slot, device: slot.assistDevice });

  // The assist request belongs to the screening only when it sits in one
  // contiguous play-controller run spanning the window.
  const requestLanes = new Set(requests.map(lane));
  if (requestLanes.size > 1) {
    for (const event of requests) {
      if (!play.complete || lane(event) !== lane(requests[0])) {
        notices.push(note('assist-request-outside-run', event));
      }
    }
  }
  const inRun = play.complete && play.distinctRuns === 1 ? requests :
    requests.filter(event => requestLanes.size === 1);

  // Retransmits repeat the original token: collapse identical testimonies to one.
  const tokens = new Map();
  for (const event of inRun) {
    const entry = tokens.get(event.value);
    if (entry) entry.retransmits.push(event);
    else tokens.set(event.value, { token: event.value, first: event, retransmits: [] });
  }
  if (tokens.size > 1) {
    for (const entry of tokens.values()) {
      notices.push(note('multiple-assist-tokens', entry.first, { tokenCount: tokens.size }));
    }
  }

  // A reboot of the assist device inside this window supersedes every
  // confirmation produced by an earlier boot: a fresh listening path has to
  // be re-established. The active lane is the latest one by wall time, which is
  // content-derived and stable regardless of physical delivery order.
  const assistLanes = new Set(assistEvents.map(lane));
  const chronological = [...assistEvents]
    .sort((a, b) => (a.wallMs ?? Infinity) - (b.wallMs ?? Infinity) || a.offset - b.offset);
  const activeLane = chronological.length ? lane(chronological.at(-1)) : null;
  const rebooted = assistLanes.size > 1;
  const superseded = new WeakSet();
  for (const event of confirms) {
    if (rebooted && lane(event) !== activeLane) {
      superseded.add(event);
      notices.push(note('assist-confirm-superseded-by-reboot', event));
    }
  }

  const matchings = [];
  for (const event of confirms) {
    if (!tokens.has(event.value)) {
      notices.push(note('stale-assist-confirm', event));
      continue;
    }
    if (superseded.has(event)) continue;
    matchings.push(event);
  }
  matchings.sort((a, b) => (a.wallMs ?? Infinity) - (b.wallMs ?? Infinity) || a.offset - b.offset);

  const requestEntries = [...tokens.values()].sort((a, b) =>
    (a.first.wallMs ?? Infinity) - (b.first.wallMs ?? Infinity) || a.first.offset - b.first.offset);
  const blockingNotices = notices.filter(item => item.code !== 'stale-assist-confirm' &&
    item.code !== 'assist-confirm-superseded-by-reboot');
  const reliableAbsence = assist.complete && assist.distinctRuns === 1 &&
    play.complete && play.distinctRuns === 1 &&
    events.every(event => event.symbol.status === 'resolved') &&
    blockingNotices.length === 0;

  let state = 'undetermined';
  let readyAt = null;
  let bound = null;
  let token = null;
  const request = requestEntries[0] ?? null;
  if (tokens.size > 1) {
    state = 'undetermined';
  } else if (matchings.length) {
    bound = matchings[0];
    token = bound.value;
    readyAt = bound.wallMs;
    state = readyAt <= slot.assistDueMs ? 'on-time' : 'late';
  } else if (reliableAbsence && request) {
    state = 'pending';
    token = request.token;
  }

  const requestEvidence = requestEntries.map(entry => entry.first);
  const retransmitEvidence = requestEntries.flatMap(entry => entry.retransmits);
  const confirmationEvidence = [...matchings];
  const effectiveEvidence = bound ? [request.first, bound] : requestEvidence;
  return {
    state,
    readyMs: readyAt,
    token,
    assistDevice: slot.assistDevice,
    requestCount: inRun.length,
    distinctTokens: tokens.size,
    retransmits: retransmitEvidence.length,
    rebooted,
    coverage: assist.complete && assist.distinctRuns === 1 ? 'complete' :
      assist.spans.length ? 'partial' : 'unconfirmed',
    evidence: effectiveEvidence,
    requestEvidence,
    retransmitEvidence,
    confirmationEvidence,
    notices
  };
}
