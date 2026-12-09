import { isWord } from '../capture/frame.js';

function text(value, maximum) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= maximum && !/[\u0000-\u001f]/u.test(value);
}

function time(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function key(row) {
  return typeof row.id === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(row.id);
}

export function readSchedule(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.screenings) ||
      !document.screenings.length || document.screenings.length > 10_000) {
    throw new TypeError('schedule must contain version 1 and 1–10000 screenings');
  }
  const ids = new Set();
  const byDevice = new Map();
  const assistBindings = new Map();
  for (const raw of document.screenings) {
    if (!raw || !key(raw) || ids.has(raw.id) || !text(raw.venue, 100) ||
        !isWord(raw.device) || !raw.device || typeof raw.assistRequired !== 'boolean') {
      throw new TypeError('invalid or duplicate screening');
    }
    if (raw.assistDevice !== undefined &&
        (!isWord(raw.assistDevice) || !raw.assistDevice || raw.assistDevice === raw.device)) {
      throw new TypeError(`invalid assist device binding for ${raw.id}`);
    }
    if (raw.assistDevice !== undefined && !raw.assistRequired) {
      throw new TypeError(`assist device binding requires an assist deadline for ${raw.id}`);
    }
    const { id, venue, device, opensMs, closesMs, pictureDueMs, assistDueMs, assistRequired,
      assistDevice = null } = raw;
    if (![opensMs, closesMs, pictureDueMs, assistDueMs].every(time) ||
        opensMs >= closesMs || pictureDueMs < opensMs || pictureDueMs >= closesMs ||
        assistDueMs < pictureDueMs || assistDueMs >= closesMs) {
      throw new TypeError(`invalid screening window for ${id}`);
    }
    ids.add(id);
    const window = { id, venue, device, opensMs, closesMs, pictureDueMs, assistDueMs,
      assistRequired, assistDevice };
    const slots = byDevice.get(device) ?? [];
    slots.push(window);
    byDevice.set(device, slots);
    if (assistDevice !== null) {
      const bound = assistBindings.get(assistDevice) ?? [];
      bound.push(window);
      assistBindings.set(assistDevice, bound);
    }
  }
  for (const device of assistBindings.keys()) {
    if (byDevice.has(device)) {
      throw new TypeError(`device ${device} is bound as both a play controller and an assist device`);
    }
  }
  const overlapCheck = (slots, label) => {
    slots.sort((a, b) => a.opensMs - b.opensMs);
    for (let i = 1; i < slots.length; i++) {
      if (slots[i - 1].closesMs > slots[i].opensMs) {
        throw new TypeError(`overlapping windows for ${label} ${slots[i].device}`);
      }
    }
  };
  for (const slots of byDevice.values()) overlapCheck(slots, 'device');
  for (const slots of assistBindings.values()) overlapCheck(slots, 'assist device');
  return { byDevice, assistBindings };
}

function slotAt(slots, timeMs) {
  let low = 0;
  let high = slots.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (slots[mid].closesMs <= timeMs) low = mid + 1;
    else high = mid;
  }
  const slot = slots[low];
  return slot && timeMs >= slot.opensMs ? slot : null;
}

export function assignEvents(schedule, events) {
  const { byDevice, assistBindings } = schedule;
  const byScreening = new Map();
  const unattached = { unplannedDevice: 0, outsideWindow: 0, unknownTime: 0 };
  for (const event of events) {
    const primary = byDevice.get(event.device);
    const bindings = assistBindings.get(event.device);
    if (!primary && !bindings) {
      unattached.unplannedDevice++;
      continue;
    }
    if (event.wallMs === null) {
      unattached.unknownTime++;
      continue;
    }
    const role = primary ? 'play' : 'assist';
    const slot = slotAt(primary ?? bindings, event.wallMs);
    if (!slot) {
      unattached.outsideWindow++;
      continue;
    }
    const bucket = byScreening.get(slot.id) ?? [];
    bucket.push({ ...event, role });
    byScreening.set(slot.id, bucket);
  }
  return { byScreening, unattached };
}
