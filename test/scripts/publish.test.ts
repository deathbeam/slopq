import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { home } from '../support/home.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));

interface RegistryEntry {
  versions: Record<string, boolean>;
  tags: Record<string, string>;
}

type RegistryState = Record<string, RegistryEntry>;

interface FakeConfig {
  failOn?: string;
  cannotPublishOver?: string[];
}

interface LogEntry {
  cmd: 'build' | 'publish' | 'whoami';
  args?: string[];
  path?: string;
  name?: string;
  version?: string;
  access?: string;
  tag?: string;
  authrc?: string;
}

const packageNames = [
  '@slopq/cli',
  ...readdirSync(join(repo, 'packages/extensions'))
    .sort()
    .map((name) => `@slopq/${name}`),
];

const packageVersions = Object.fromEntries(
  packageNames.map((name) => {
    const shortName = name.split('/').at(-1);
    const source = shortName === 'cli' ? 'packages/cli' : `packages/extensions/${shortName}`;
    const manifest = JSON.parse(readFileSync(join(repo, source, 'package.json'), 'utf8')) as {
      version: string;
    };
    return [name, manifest.version];
  }),
);

const fakeNpmSource = `
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(process.env.FAKE_NPM_STATE, 'utf8'));
const log = (entry) => appendFileSync(config.log, JSON.stringify(entry) + '\\n');

function workspaceDirs() {
  const root = JSON.parse(readFileSync('package.json', 'utf8'));
  const dirs = [];
  for (const pattern of root.workspaces ?? []) {
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2);
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(join(parent, entry.name));
      }
    } else {
      dirs.push(pattern);
    }
  }
  return dirs;
}

if (args[0] === 'pkg' && args[1] === 'get') {
  const packages = {};
  for (const dir of workspaceDirs()) {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    packages[manifest.name] = {
      name: manifest.name,
      version: manifest.version,
      ...(manifest.private === undefined ? {} : { private: manifest.private }),
    };
  }
  console.log(JSON.stringify(packages, null, 2));
  process.exit(0);
}
if (args[0] === 'whoami') {
  const index = args.indexOf('--userconfig');
  const authrc = index < 0 ? undefined : readFileSync(args[index + 1], 'utf8').trim();
  log({ cmd: 'whoami', args, authrc });
  console.log('fake-user');
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'build') {
  log({ cmd: 'build' });
  rmSync('dist', { recursive: true, force: true });
  for (const dir of workspaceDirs()) {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const name = manifest.name.split('/').at(-1);
    mkdirSync(join('dist', name), { recursive: true });
    copyFileSync(join(dir, 'package.json'), join('dist', name, 'package.json'));
  }
  process.exit(0);
}
if (args[0] === 'publish') {
  readFileSync(0, 'utf8');
  const path = args[1];
  const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  const tagIndex = args.indexOf('--tag');
  const tag = tagIndex < 0 ? undefined : args[tagIndex + 1];
  log({
    cmd: 'publish',
    args,
    path,
    name: manifest.name,
    version: manifest.version,
    access: manifest.publishConfig?.access,
    tag,
  });
  if (config.failOn === manifest.name) {
    console.error('npm error code E403');
    console.error('npm error 403 ' + manifest.name + '@' + manifest.version + ' forbidden');
    process.exit(1);
  }
  if (config.cannotPublishOver?.includes(manifest.name)) {
    console.error(
      'npm error You cannot publish over the previously published versions: ' + manifest.version + '.',
    );
    process.exit(1);
  }
  const state = existsSync(config.registry)
    ? JSON.parse(readFileSync(config.registry, 'utf8'))
    : {};
  const entry = (state[manifest.name] ??= { versions: {}, tags: {} });
  entry.versions[manifest.version] = true;
  entry.tags[tag ?? 'latest'] = manifest.version;
  writeFileSync(config.registry, JSON.stringify(state));
  console.log('+ ' + manifest.name + '@' + manifest.version);
  process.exit(0);
}
console.error('fake npm: unexpected command ' + args.join(' '));
process.exit(1);
`;

function published(names: string[]): RegistryState {
  return Object.fromEntries(
    names.map((name) => {
      const version = packageVersions[name];
      return [name, { versions: { [version]: true }, tags: { latest: version } }];
    }),
  );
}

function setVersion(cwd: string, source: string, version: string) {
  const path = join(cwd, source, 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { version: string };
  manifest.version = version;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function fixture(
  t: TestContext,
  options: { registry?: RegistryState; config?: FakeConfig } = {},
) {
  const h = home(t, { packages: false });
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd, { recursive: true });
  copyFileSync(join(repo, 'publish.sh'), join(cwd, 'publish.sh'));
  chmodSync(join(cwd, 'publish.sh'), 0o755);
  copyFileSync(join(repo, 'package.json'), join(cwd, 'package.json'));
  function copyManifest(source: string) {
    const destination = join(cwd, source, 'package.json');
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(repo, source, 'package.json'), destination);
  }
  copyManifest('packages/cli');
  for (const entry of readdirSync(join(repo, 'packages/extensions'))) {
    copyManifest(`packages/extensions/${entry}`);
  }

  const registryFile = join(h.env.HOME, 'registry.json');
  writeFileSync(registryFile, JSON.stringify(options.registry ?? {}));
  const logFile = join(h.env.HOME, 'npm.log');
  const configFile = join(h.env.HOME, 'fake-npm.json');
  function writeConfig(config: FakeConfig) {
    writeFileSync(configFile, JSON.stringify({ registry: registryFile, log: logFile, ...config }));
  }
  writeConfig(options.config ?? {});

  const fakeDir = join(h.env.HOME, 'fake-npm');
  mkdirSync(fakeDir, { recursive: true });
  const fakeScript = join(h.env.HOME, 'fake-npm.mjs');
  writeFileSync(fakeScript, fakeNpmSource);
  writeFileSync(
    join(fakeDir, 'npm'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`,
    { mode: 0o755 },
  );

  const server = createServer((request, response) => {
    const state = JSON.parse(readFileSync(registryFile, 'utf8')) as RegistryState;
    const [name, version] = (request.url ?? '').split('/').filter(Boolean).map(decodeURIComponent);
    const entry = name === undefined ? undefined : state[name];
    if (version !== undefined) {
      response.writeHead(entry?.versions?.[version] ? 200 : 404, {
        'content-type': 'application/json',
      });
      response.end('{}');
      return;
    }
    if (entry === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        name,
        versions: Object.fromEntries(Object.keys(entry.versions).map((item) => [item, {}])),
        'dist-tags': entry.tags,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const env: NodeJS.ProcessEnv = {
    ...h.env,
    PATH: `${fakeDir}:${h.env.PATH}`,
    NPM_CONFIG_REGISTRY: `http://127.0.0.1:${port}`,
    FAKE_NPM_STATE: configFile,
    NODE_AUTH_TOKEN: 'test-token',
  };

  function run(args: string[], overrides: NodeJS.ProcessEnv = {}, runCwd = cwd) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const childEnv: NodeJS.ProcessEnv = { ...env, ...overrides };
      for (const key of Object.keys(overrides)) {
        if (overrides[key] === undefined) delete childEnv[key];
      }
      const child = spawn(join(cwd, 'publish.sh'), args, {
        cwd: runCwd,
        env: childEnv,
        timeout: 20000,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  }

  function log() {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry);
  }

  function registry() {
    return JSON.parse(readFileSync(registryFile, 'utf8')) as RegistryState;
  }

  return { cwd, run, log, registry, writeConfig };
}

test(`--status lists all ${packageNames.length} packages and changes nothing`, async (t) => {
  const f = await fixture(t);
  const result = await f.run(['--status']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, packageNames.length);
  for (const name of packageNames) {
    assert.ok(
      lines.includes(`${name}@${packageVersions[name]}  unpublished (no package on npm)`),
      `Missing ${name} status`,
    );
  }
  assert.deepEqual(f.log(), []);
  assert.deepEqual(f.registry(), {});
  assert.equal(existsSync(join(f.cwd, 'dist')), false);
});

test('publishes only unpublished packages as public and skips published versions', async (t) => {
  const f = await fixture(t, { registry: published(['@slopq/cli', '@slopq/web']) });
  const result = await f.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stderr.includes(
      `Skipping @slopq/cli@${packageVersions['@slopq/cli']}: already published`,
    ),
  );
  assert.ok(
    result.stderr.includes(
      `Skipping @slopq/web@${packageVersions['@slopq/web']}: already published`,
    ),
  );

  const entries = f.log();
  assert.equal(entries.filter((entry) => entry.cmd === 'build').length, 1);
  const whoami = entries.find((entry) => entry.cmd === 'whoami');
  assert.ok(whoami);
  assert.equal(whoami.authrc, '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}');

  const publishes = entries.filter((entry) => entry.cmd === 'publish');
  assert.equal(publishes.length, packageNames.length - 2);
  const names = publishes.map((entry) => entry.name).sort();
  const expected = packageNames
    .filter((name) => name !== '@slopq/cli' && name !== '@slopq/web')
    .sort();
  assert.deepEqual(names, expected);
  for (const entry of publishes) {
    const dir = entry.name!.split('/').at(-1);
    assert.equal(entry.path, `./dist/${dir}`);
    assert.equal(entry.access, 'public');
    assert.deepEqual(entry.args?.slice(1, 4), ['./dist/' + dir, '--access', 'public']);
  }
  assert.deepEqual(Object.keys(f.registry()).sort(), [...packageNames].sort());
});

test('stops on a real failure and a rerun continues where it stopped', async (t) => {
  const f = await fixture(t, { config: { failOn: '@slopq/combo' } });
  let result = await f.run([]);
  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      `npm error 403 @slopq/combo@${packageVersions['@slopq/combo']} forbidden`,
    ),
  );
  let publishes = f.log().filter((entry) => entry.cmd === 'publish');
  assert.equal(publishes.at(-1)?.name, '@slopq/combo');
  assert.equal(f.registry()['@slopq/combo'], undefined);
  assert.ok(f.registry()['@slopq/cli']);
  assert.ok(publishes.length > 1 && publishes.length < packageNames.length);

  const firstCount = f.log().length;
  f.writeConfig({});
  result = await f.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stderr.includes(
      `Skipping @slopq/cli@${packageVersions['@slopq/cli']}: already published`,
    ),
  );
  const secondEntries = f.log().slice(firstCount);
  assert.equal(secondEntries.filter((entry) => entry.cmd === 'build').length, 1);
  publishes = secondEntries.filter((entry) => entry.cmd === 'publish');
  assert.ok(!publishes.some((entry) => entry.name === '@slopq/cli'));
  assert.ok(publishes.some((entry) => entry.name === '@slopq/combo'));
  assert.deepEqual(Object.keys(f.registry()).sort(), [...packageNames].sort());
  assert.equal(
    f
      .log()
      .filter((entry) => entry.cmd === 'publish')
      .filter((entry) => entry.name === '@slopq/combo').length,
    2,
  );
});

test('treats cannot publish over as a skip and keeps going', async (t) => {
  const f = await fixture(t, { config: { cannotPublishOver: ['@slopq/web'] } });
  const result = await f.run(['@slopq/web', '@slopq/bash']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(
      `Skipping @slopq/web@${packageVersions['@slopq/web']}: already published`,
    ),
  );
  assert.deepEqual(
    f
      .log()
      .filter((entry) => entry.cmd === 'publish')
      .map((entry) => entry.name),
    ['@slopq/web', '@slopq/bash'],
  );
  assert.ok(f.registry()['@slopq/bash']);
  assert.equal(f.registry()['@slopq/web'], undefined);
});

test('named packages publish only themselves', async (t) => {
  const f = await fixture(t);
  const result = await f.run(['@slopq/web', '@slopq/bash']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    f
      .log()
      .filter((entry) => entry.cmd === 'publish')
      .map((entry) => [entry.name, entry.path]),
    [
      ['@slopq/web', './dist/web'],
      ['@slopq/bash', './dist/bash'],
    ],
  );
  assert.deepEqual(Object.keys(f.registry()).sort(), ['@slopq/bash', '@slopq/web']);
});

test('unknown package or option fails without publishing', async (t) => {
  const f = await fixture(t);
  for (const [args, message] of [
    [['@slopq/nope'], /Unknown package: @slopq\/nope/],
    [['--bogus'], /Unknown option: --bogus/],
    [['--status', '@slopq/web'], /usage: \.\/publish\.sh/],
  ] as const) {
    const result = await f.run([...args]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(f.log(), []);
  assert.deepEqual(f.registry(), {});
});

test('prerelease versions publish with the next tag', async (t) => {
  const f = await fixture(t);
  setVersion(f.cwd, 'packages/extensions/web', '0.2.0-beta.1');
  const result = await f.run(['@slopq/web', '@slopq/bash']);
  assert.equal(result.status, 0, result.stderr);
  const publishes = f.log().filter((entry) => entry.cmd === 'publish');
  const web = publishes.find((entry) => entry.name === '@slopq/web');
  const bash = publishes.find((entry) => entry.name === '@slopq/bash');
  assert.ok(web);
  assert.ok(bash);
  assert.equal(web.tag, 'next');
  assert.ok(web.args?.includes('--tag'));
  assert.equal(bash.tag, undefined);
  assert.ok(!bash.args?.includes('--tag'));
});

test('trusted publishing in CI skips whoami and the token userconfig', async (t) => {
  const f = await fixture(t);
  const result = await f.run(['@slopq/cli'], {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token',
    NODE_AUTH_TOKEN: undefined,
  });
  assert.equal(result.status, 0, result.stderr);
  const entries = f.log();
  assert.equal(
    entries.some((entry) => entry.cmd === 'whoami'),
    false,
  );
  const publish = entries.find((entry) => entry.cmd === 'publish');
  assert.ok(publish);
  assert.ok(!publish.args?.includes('--userconfig'));
  assert.ok(f.registry()['@slopq/cli']);
});

test('runs from its own directory when called from another workspace', async (t) => {
  const f = await fixture(t);
  const other = join(dirname(f.cwd), 'other');
  mkdirSync(join(other, 'packages', 'other'), { recursive: true });
  writeFileSync(
    join(other, 'package.json'),
    JSON.stringify({ name: 'other-workspace', private: true, workspaces: ['packages/*'] }),
  );
  writeFileSync(
    join(other, 'packages', 'other', 'package.json'),
    JSON.stringify({ name: 'other-pkg', version: '9.9.9' }),
  );

  let result = await f.run(['--status'], {}, other);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, packageNames.length);
  assert.ok(
    lines.includes(`@slopq/web@${packageVersions['@slopq/web']}  unpublished (no package on npm)`),
  );
  assert.ok(!result.stdout.includes('other-pkg'));

  result = await f.run(['@slopq/cli'], {}, other);
  assert.equal(result.status, 0, result.stderr);
  const publish = f.log().find((entry) => entry.cmd === 'publish');
  assert.ok(publish);
  assert.equal(publish.name, '@slopq/cli');
  assert.equal(publish.path, './dist/cli');
});
