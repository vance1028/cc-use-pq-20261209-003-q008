import { assignEvents } from './schedule.js';
import { CoverageIndex, lane } from './coverage.js';

function evidence(event) {
  return {
    wallMs: event.wallMs, seq: event.seq, offset: event.offset, device: event.device,
    epoch: event.epoch, bootOffset: event.bootOffset, run: event.run, pc: event.pc,
    loadOffset: event.symbol.loadOffset,
    clockOffsets: event.clockOffsets
  };
}

function result(state, entries = [], details = {}) {
  return { state, evidence: entries.map(evidence), ...details };
}

function milestone(event, deadline, complete, blocked) {
  if (event) return result(event.wallMs <= deadline ? 'on-time' : 'late', [event],
    { delayMs: Math.max(0, event.wallMs - deadline) });
  return result(complete && !blocked ? 'missing' : 'undetermined');
}

class CueFlow {
  request;
  picture;
  assist;
  stop;
  unsettled = false;
  notices = [];
  interruptions = [];
  #pending;

  observe(event) {
    const { symbol } = event;
    if (symbol.status !== 'resolved') {
      this.unsettled = true;
      this.#notice('unresolved-cue', event);
      return;
    }
    const kind = symbol.cue;
    if (kind === 'request') {
      if (this.request) {
        this.#notice('repeated-request', event);
        this.unsettled = true;
      } else {
        this.request = event;
      }
      return;
    }
    if (!this.request) {
      this.#notice('cue-before-request', event);
      return;
    }
    if (lane(this.request) !== lane(event)) {
      this.#notice('cue-outside-request-run', event);
      this.unsettled = true;
      return;
    }
    if (this.stop) {
      this.#notice('cue-after-stop', event);
      return;
    }
    switch (kind) {
      case 'picture':
        this.#milestone('picture', event);
        break;
      case 'assist':
        this.#milestone('assist', event);
        break;
      case 'underrun':
        if (!this.picture) {
          this.#notice('underrun-before-picture', event);
        } else if (this.#pending) {
          this.#notice('repeated-underrun', event);
        } else {
          this.#pending = event;
        }
        break;
      case 'restore':
        if (this.#pending) this.#interruptEnd('restored', event);
        else this.#notice('restore-without-underrun', event);
        break;
      case 'stop':
        this.stop = event;
        if (this.#pending) this.#interruptEnd('stopped-before-restore', event);
        break;
    }
  }

  #milestone(key, event) {
    if (!this[key]) this[key] = event;
    else this.#notice(`repeated-${key}`, event);
  }

  #notice(code, event) {
    this.notices.push({ code, ...evidence(event) });
  }

  #interruptEnd(state, event) {
    this.interruptions.push(result(state, [this.#pending, event], {
      durationMs: event.wallMs - this.#pending.wallMs,
      reasonCode: this.#pending.value
    }));
    this.#pending = null;
  }

  finish(complete) {
    if (this.#pending) {
      this.interruptions.push(result(complete && !this.unsettled ? 'unrestored' : 'end-undetermined',
        [this.#pending], { durationMs: null, reasonCode: this.#pending.value }));
      this.#pending = null;
    }
  }
}

function assessSlot(slot, events, coverage) {
  const { complete, distinctRuns, spans } = coverage.inspect(slot);
  const flow = new CueFlow();
  if (distinctRuns > 1 || new Set(events.map(lane)).size > 1) flow.unsettled = true;
  for (const event of events) flow.observe(event);
  flow.finish(complete);
  const reliableAbsence = complete && !flow.unsettled;
  const request = flow.request ? result('observed', [flow.request]) :
    result(reliableAbsence ? 'missing' : 'undetermined');
  const picture = milestone(flow.picture, slot.pictureDueMs, reliableAbsence, !flow.request);
  const assist = slot.assistRequired ?
    milestone(flow.assist, slot.assistDueMs, reliableAbsence, !flow.request) :
    result('not-required', flow.assist ? [flow.assist] : []);
  const stop = flow.stop ? result('observed', [flow.stop]) :
    result(reliableAbsence && flow.request ? 'missing' : 'undetermined');
  const states = [request.state, picture.state, assist.state, stop.state];
  let disposition;
  if (states.some(state => state === 'late' || state === 'missing') || flow.interruptions.length) {
    disposition = 'review';
  } else if (!reliableAbsence || states.includes('undetermined')) {
    disposition = 'insufficient';
  } else {
    disposition = 'clear';
  }
  return {
    id: slot.id, venue: slot.venue, device: slot.device,
    window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
    coverage: complete ? 'complete' : spans.length ? 'partial' : 'unconfirmed',
    request, picture, assist, stop,
    disposition, interruptions: flow.interruptions, notices: flow.notices
  };
}

export function assessScreenings(schedule, timeline) {
  const { byScreening, unattached } = assignEvents(schedule, timeline.events);
  const coverage = new CoverageIndex(timeline.coverage);
  const screenings = [];
  for (const slots of schedule.values()) {
    for (const slot of slots) {
      screenings.push(assessSlot(slot, byScreening.get(slot.id) ?? [], coverage));
    }
  }
  screenings.sort((a, b) => a.window.opensMs - b.window.opensMs || a.id.localeCompare(b.id, 'en'));
  const totals = { clear: 0, review: 0, insufficient: 0 };
  for (const screening of screenings) totals[screening.disposition]++;
  return { screenings, totals, unattached };
}
