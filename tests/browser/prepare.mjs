import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const dataDirectory = path.resolve('data');
mkdirSync(dataDirectory, { recursive: true });

for (const suffix of ['', '-journal', '-shm', '-wal']) {
  rmSync(path.join(dataDirectory, `browser-smoke.db${suffix}`), { force: true });
}
