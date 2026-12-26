import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import pkg from '../package.json' with { type: 'json' };

process.chdir(join(import.meta.dirname, '..'));

if (existsSync('dist') && readdirSync('dist').length) {
  const previous = JSON.parse(readFileSync('dist/package.json', 'utf8'));
  if (previous.name !== pkg.name) throw new Error('Not a slopq build: dist');
}

rmSync('dist', { recursive: true, force: true });
execFileSync('tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });

const {
  name,
  version,
  description,
  license,
  repository,
  keywords,
  type,
  engines,
  os,
  dependencies,
} = pkg;

const manifest = {
  name,
  version,
  description,
  license,
  repository,
  keywords,
  type,
  exports: pkg.exports.replace(/\.ts$/, '.js'),
  types: pkg.exports.replace(/\.ts$/, '.d.ts'),
  bin: { slopq: pkg.bin.slopq.replace(/\.ts$/, '.js') },
  engines,
  os,
  dependencies,
};

chmodSync(join('dist', manifest.bin.slopq), 0o755);

for (const file of ['agents', 'LICENSE', 'README.md']) {
  cpSync(file, join('dist', file), { recursive: true });
}

writeFileSync('dist/package.json', `${JSON.stringify(manifest, null, 2)}\n`);
