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
  stop: 0xf4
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

  constructor(device, tick, base) {
    this.#device = device;
    this.#tick = tick;
    this.#base = base;
  }

  #record(kind, payload = {}) {
    this.#frames.push(encodeFrame({
      kind, device: this.#device, seq: this.#seq++, tick: this.#tick, ...payload
    }));
  }

  #clock() {
    this.#record('clock', { wallMs: this.#wallMs });
  }

  boot() {
    this.#record('boot', { epoch: 1 });
    this.#clock();
    this.#record('load', { image, base: this.#base, span: 0x100, generation: 1 });
    this.#loaded = true;
  }

  async advance(duration) {
    await setImmediate();
    this.#wallMs += duration;
    this.#tick = (this.#tick + duration) % (UINT32 + 1);
    this.#record('heartbeat');
  }

  signal(label, value = 0) {
    if (!this.#loaded || !Object.hasOwn(layout, label)) throw new Error('controller has no such cue');
    if (label === 'request') {
      if (this.#running) throw new Error('screening already running');
      this.#running = true;
    } else if (!this.#running) {
      throw new Error('screening has no active request');
    }
    this.#record('sample', { pc: this.#base + layout[label], value });
    if (label === 'stop') this.#running = false;
  }

  end() {
    if (this.#running) throw new Error('controller must stop before unloading');
    this.#record('unload', { generation: 1 });
    this.#loaded = false;
    this.#clock();
    return this.#frames;
  }
}

export const DEMO_ORIGIN = WINDOW_ORIGIN;

export async function trainingCapture(profile = 'incident') {
  if (!['incident', 'clear', 'incomplete'].includes(profile)) throw new Error('unknown capture profile');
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
