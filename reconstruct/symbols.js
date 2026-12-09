import { isWord, UINT32 } from '../capture/frame.js';

export const CUES = Object.freeze([
  'request', 'picture', 'assist', 'underrun', 'restore', 'stop',
  'assist-request', 'assist-confirm'
]);
const cueSet = new Set(CUES);

export function readSymbols(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.images) ||
      document.images.length === 0 || document.images.length > 256) {
    throw new TypeError('symbols must contain version 1 and 1–256 images');
  }
  const images = new Map();
  for (const image of document.images) {
    if (!image || !isWord(image.id) || image.id === 0 || images.has(image.id) ||
        typeof image.name !== 'string' || image.name.length < 1 || image.name.length > 100 ||
        !Array.isArray(image.ranges) || !image.ranges.length || image.ranges.length > 4096) {
      throw new TypeError('invalid or duplicate symbol image');
    }
    const ranges = [];
    for (const range of image.ranges) {
      if (!range || !isWord(range.start) || !isWord(range.span) || !range.span ||
          range.start + range.span > UINT32 + 1 || !cueSet.has(range.cue)) {
        throw new TypeError('invalid symbol range');
      }
      ranges.push({ start: range.start, end: range.start + range.span, cue: range.cue });
    }
    ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i - 1].end > ranges[i].start) throw new TypeError('overlapping symbol ranges');
    }
    images.set(image.id, { name: image.name, ranges });
  }
  return images;
}

function resolveRange(ranges, address) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle].end <= address) low = middle + 1;
    else high = middle;
  }
  const range = ranges[low];
  return range && address >= range.start ? range : null;
}

export class AddressSpace {
  #loads = new Map();
  #retired = new Set();
  #tainted = false;
  #images;

  constructor(images) {
    this.#images = images;
  }

  loseCoverage() {
    this.#loads.clear();
    this.#retired.clear();
    this.#tainted = true;
  }

  load(row) {
    if (this.#loads.has(row.generation) || this.#retired.has(row.generation)) {
      this.#loads.delete(row.generation);
      this.#retired.add(row.generation);
      return 'generation-reused';
    }
    if (this.#loads.size >= 256) {
      this.loseCoverage();
      return 'mapping-limit';
    }
    this.#loads.set(row.generation, {
      image: row.image, base: row.base, end: row.base + row.span,
      generation: row.generation, loadOffset: row.offset
    });
    return null;
  }

  unload(row) {
    const found = this.#loads.delete(row.generation);
    this.#retired.add(row.generation);
    return found ? null : 'unmatched-unload';
  }

  lookup(pc) {
    let active;
    for (const mapping of this.#loads.values()) {
      if (pc < mapping.base || pc >= mapping.end) continue;
      if (active) return { status: 'overlapping-maps' };
      active = mapping;
    }
    if (!active) return { status: this.#tainted ? 'map-coverage-lost' : 'unmapped' };
    const image = this.#images.get(active.image);
    if (!image) return { status: 'unknown-image', ...active };
    const displacement = pc - active.base;
    const range = resolveRange(image.ranges, displacement);
    if (!range) return { status: 'unknown-offset', displacement, ...active };
    return { status: 'resolved', cue: range.cue, imageName: image.name, displacement, ...active };
  }
}
