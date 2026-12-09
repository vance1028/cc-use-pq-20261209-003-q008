import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { encodeFrame, UINT32 } from './frame.js';

const WINDOW_ORIGIN = 1_795_000_000_000;
const image = 1;
const layout = Object.freeze({
  request: 0x14,
  picture: 0x34,
  assist: 0x78,
  underrun: 0xa8,
  restore: 0xd0,
  stop: 0xf4,
  'assist-request': 0x110,
  'assist-confirm': 0x128
});

class Controller {
  #device;
  #seq = 0;
  #tick;
  #base;
  #frames = [];
  #wallMs = WINDOW_ORIGIN;
  #loaded = false;
  #running = false;
  #image;
  #generation = 0;
  #span;

  constructor(device, tick, base, loadedImage = image, span = 0x100) {
    this.#device = device;
    this.#tick = tick;
    this.#base = base;
    this.#image = loadedImage;
    this.#span = span;
  }

  get device() {
    return this.#device;
  }

  #record(kind, payload = {}) {
    this.#frames.push(encodeFrame({
      kind, device: this.#device, seq: this.#seq++, tick: this.#tick, ...payload
    }));
  }

  #clock() {
    this.#record('clock', { wallMs: this.#wallMs });
  }

  boot(epoch = 1) {
    this.#seq = 0;
    this.#generation += 1;
    this.#record('boot', { epoch });
    this.#clock();
    this.#record('load', { image: this.#image, base: this.#base, span: this.#span,
      generation: this.#generation });
    this.#loaded = true;
  }

  markClock() {
    this.#clock();
  }

  async advance(duration) {
    await setImmediate();
    this.#wallMs += duration;
    this.#tick = (this.#tick + duration) % (UINT32 + 1);
    this.#record('heartbeat');
  }

  get wallMs() {
    return this.#wallMs;
  }

  get frameCount() {
    return this.#frames.length;
  }

  signal(label, value = 0) {
    if (!this.#loaded || !Object.hasOwn(layout, label)) throw new Error('controller has no such cue');
    const sideChannel = label === 'assist-request' || label === 'assist-confirm';
    if (label === 'request') {
      if (this.#running) throw new Error('screening already running');
      this.#running = true;
    } else if (!sideChannel && !this.#running) {
      throw new Error('screening has no active request');
    }
    this.#record('sample', { pc: this.#base + layout[label], value });
    if (label === 'stop') this.#running = false;
  }

  end() {
    if (this.#running) throw new Error('controller must stop before unloading');
    this.#record('unload', { generation: this.#generation });
    this.#loaded = false;
    this.#clock();
    return this.#frames;
  }
}

export const DEMO_ORIGIN = WINDOW_ORIGIN;

export async function trainingCapture(profile = 'incident') {
  if (!['incident', 'clear', 'incomplete', 'assist'].includes(profile)) {
    throw new Error('unknown capture profile');
  }
  if (profile === 'assist') return assistCapture();
  const city = new Controller(1, UINT32 - 22, 0x101000);
  const hill = new Controller(2, 912, 0x241000);
  city.boot();
  hill.boot();
  await city.advance(30);
  city.signal('request');
  await city.advance(25);
  city.signal('picture');
  await city.advance(9);
  if (profile !== 'incomplete') city.signal('assist');
  if (profile === 'incident') {
    await city.advance(12);
    city.signal('underrun', 7);
    await city.advance(22);
    city.signal('restore');
  }
  await city.advance(profile === 'incident' ? 32 : 66);
  city.signal('stop');
  await hill.advance(25);
  hill.signal('request');
  await hill.advance(13);
  hill.signal('picture');
  await hill.advance(15);
  hill.signal('assist');
  await hill.advance(77);
  hill.signal('stop');
  await city.advance(10);
  await hill.advance(10);
  const lanes = [city.end(), hill.end()];
  const merged = [];
  for (let i = 0; i < Math.max(...lanes.map(lane => lane.length)); i++) {
    for (const lane of lanes) if (lane[i]) merged.push(lane[i]);
  }
  if (profile === 'incomplete') {
    const frame = merged.find(bytes => bytes.readUInt32LE(12) === 1 && bytes.readUInt32LE(8) === 6);
    frame[21] ^= 0x10;
  }
  return merged;
}

// Independent assist device (device 3) runs its own clock and sequence space.
async function assistCapture() {
  const city = new Controller(1, 4_000, 0x101000, image, 0x140);
  const hill = new Controller(2, 912, 0x241000, image, 0x140);
  const helper = new Controller(3, 77_000, 0x301000, image, 0x140);
  city.boot();
  hill.boot();
  helper.boot(1);

  // ---- city matinee (window T+10 .. T+135), assist bound to device 3 ----
  await city.advance(30);
  city.signal('request');
  await city.advance(25);
  city.signal('picture');
  await city.advance(8);
  city.signal('assist-request', 501);
  await city.advance(20);
  // No confirmation yet: the cinema retransmits the original request token.
  city.signal('assist-request', 501);
  await helper.advance(78);
  const confirmationIndex = helper.frameCount;
  helper.signal('assist-confirm', 501);
  helper.markClock();
  await helper.advance(12);
  helper.markClock();
  await helper.advance(25);
  helper.markClock();
  await helper.advance(20);
  helper.markClock();
  await city.advance(4);
  city.signal('stop');

  // ---- assist device reboot before the evening screening ----
  await helper.advance(3);
  helper.boot(2);
  await helper.advance(10);

  // ---- city evening (window T+150 .. T+220): request stays pending ----
  await city.advance(56);
  city.signal('request');
  await city.advance(20);
  city.signal('picture');
  await city.advance(12);
  city.signal('assist-request', 712);
  await city.advance(18);
  city.signal('assist-request', 712);
  // A confirmation carrying the matinee token lands inside the evening window.
  await helper.advance(14);
  helper.signal('assist-confirm', 501);
  helper.markClock();
  await city.advance(40);
  city.signal('stop');

  // ---- hill legacy single-controller screening (no assist binding) ----
  await hill.advance(25);
  hill.signal('request');
  await hill.advance(13);
  hill.signal('picture');
  await hill.advance(15);
  hill.signal('assist');
  await hill.advance(60);
  hill.signal('stop');
  await hill.advance(22);
  hill.markClock();

  await city.advance(10);
  await helper.advance(73);
  helper.markClock();

  const lanes = [city.end(), hill.end(), helper.end()];
  const helperConfirmation = lanes[2][confirmationIndex];
  const merged = [];
  for (let i = 0; i < Math.max(...lanes.map(lane => lane.length)); i++) {
    for (const lane of lanes) {
      if (!lane[i]) continue;
      merged.push(lane[i]);
      // Physical re-delivery of the matinee confirmation: identical bytes.
      if (lane === lanes[2] && lane[i] === helperConfirmation) {
        merged.push(lane[i]);
      }
    }
  }
  return merged;
}

export async function writeTrainingCapture(path, profile) {
  const frames = await trainingCapture(profile);
  const output = createWriteStream(path, { flags: 'wx' });
  const finished = once(output, 'close');
  try {
    for (const frame of frames) {
      if (!output.write(frame)) await once(output, 'drain');
    }
    output.end();
    await finished;
  } catch (error) {
    output.destroy();
    await finished.catch(() => {});
    throw error;
  }
}
