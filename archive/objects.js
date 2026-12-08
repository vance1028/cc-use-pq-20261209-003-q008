import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';

const DIGEST = /^[0-9a-f]{64}$/;
export const CAPTURE_LIMIT = 64 * 1024 * 1024;
export const REPORT_LIMIT = 128 * 1024 * 1024;

export function requireDigest(value) {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new TypeError('expected SHA-256 identifier');
  return value;
}

function hasher(maxBytes) {
  const hash = createHash('sha256');
  let length = 0;
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      length += chunk.length;
      if (length > maxBytes) {
        done(new RangeError(`object exceeds ${maxBytes} bytes`));
      } else {
        hash.update(chunk);
        done(null, chunk);
      }
    }
  });
  return { stream, descriptor: () => ({ sha256: hash.digest('hex'), bytes: length }) };
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function mkdirDurable(path) {
  const firstCreated = await mkdir(path, { recursive: true });
  if (firstCreated) {
    let current = path;
    for (;;) {
      await syncDirectory(dirname(current));
      if (current === firstCreated) break;
      current = dirname(current);
    }
  }
}

async function removeTemporary(path) {
  await unlink(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

function same(actual, expected) {
  return actual.sha256 === expected.sha256 && actual.bytes === expected.bytes;
}

export class ObjectStore {
  #root;

  constructor(root) {
    this.#root = resolve(root);
  }

  #folder(kind) {
    if (kind !== 'objects' && kind !== 'receipts') throw new TypeError('unknown archive namespace');
    return join(this.#root, kind);
  }

  #path(kind, digest) {
    return join(this.#folder(kind), requireDigest(digest));
  }

  async put(kind, chunks, maxBytes) {
    const folder = this.#folder(kind);
    await mkdirDurable(folder);
    const scratch = join(folder, `.stage-${randomUUID()}`);
    const hash = createHash('sha256');
    let length = 0;
    try {
      const handle = await open(scratch, 'wx', 0o600);
      try {
        for await (const chunk of chunks) {
          length += chunk.length;
          if (length > maxBytes) throw new RangeError(`object exceeds ${maxBytes} bytes`);
          hash.update(chunk);
          let written = 0;
          while (written < chunk.length) {
            const result = await handle.write(chunk, written, chunk.length - written);
            if (!result.bytesWritten) throw new Error('archive write made no progress');
            written += result.bytesWritten;
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const descriptor = { sha256: hash.digest('hex'), bytes: length };
      const target = this.#path(kind, descriptor.sha256);
      try {
        await link(scratch, target);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await this.verify(kind, descriptor, maxBytes);
      }
      await syncDirectory(folder);
      return descriptor;
    } finally {
      await removeTemporary(scratch);
    }
  }

  #measured(kind, digest, maxBytes) {
    const source = createReadStream(this.#path(kind, digest));
    return { source, ...hasher(maxBytes) };
  }

  async verify(kind, expected, maxBytes) {
    const measured = this.#measured(kind, expected.sha256, maxBytes);
    await pipeline(measured.source, measured.stream, new Writable({
      write(_chunk, _encoding, done) { done(); }
    }));
    if (!same(measured.descriptor(), expected)) throw new Error(`object integrity mismatch: ${expected.sha256}`);
  }

  async read(kind, digest, maxBytes, expected) {
    const measured = this.#measured(kind, digest, maxBytes);
    const pieces = [];
    await pipeline(measured.source, measured.stream, new Writable({
      write(chunk, _encoding, done) {
        pieces.push(chunk);
        done();
      }
    }));
    const actual = measured.descriptor();
    if (actual.sha256 !== digest || (expected && !same(actual, expected))) {
      throw new Error(`object integrity mismatch: ${digest}`);
    }
    return Buffer.concat(pieces, actual.bytes);
  }

  async *streamObject(expected, maxBytes) {
    const measured = this.#measured('objects', expected.sha256, maxBytes);
    const completion = pipeline(measured.source, measured.stream);
    completion.catch(() => {});
    try {
      for await (const chunk of measured.stream) yield chunk;
      await completion;
      if (!same(measured.descriptor(), expected)) throw new Error(`object integrity mismatch: ${expected.sha256}`);
    } finally {
      measured.stream.destroy();
      await completion.catch(() => {});
    }
  }
}
