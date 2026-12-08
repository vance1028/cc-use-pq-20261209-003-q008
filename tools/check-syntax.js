import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

async function sources(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sources(path));
    if (entry.isFile() && entry.name.endsWith('.js')) files.push(path);
  }
  return files.sort();
}

let count = 0;
for (const directory of ['archive', 'bin', 'capture', 'reconstruct', 'screening', 'tests', 'tools']) {
  for (const file of await sources(directory)) {
    const checked = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (checked.error) throw checked.error;
    if (checked.status !== 0) throw new Error(`syntax check failed: ${file}`);
    count++;
  }
}
console.log(`Checked ${count} JavaScript files`);
