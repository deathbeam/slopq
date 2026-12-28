import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  type ApiKeyAuth,
  type Credential,
  createModels,
  type OAuthAuth,
} from '@earendil-works/pi-ai';

import { stateDir } from '../packages/slopq/src/config.ts';
import { withFileLock } from '../packages/slopq/src/lock.ts';
import { createRegistry, FileCredentialStore } from '../packages/slopq/src/models.ts';
import { authPath, fakeProvider, writeAuth } from './support/auth-fixture.ts';
import {
  barrierScript,
  home,
  localHome,
  runChild,
  until,
  withEnv,
  wrapFlock,
} from './support/home.ts';

const pi = import.meta.resolve('@earendil-works/pi-ai');
const authUrl = new URL('../packages/slopq/src/models.ts', import.meta.url).href;

function lockPath(env: NodeJS.ProcessEnv) {
  return `${authPath(env)}.lock`;
}

function openFds(path: string) {
  const target = realpathSync(path);
  return readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === target;
    } catch {
      return false;
    }
  }).length;
}

function aborted(error: unknown) {
  return (error as { name?: string }).name === 'AbortError' || /abort/i.test(String(error));
}

function asOAuth(credential: Credential | undefined) {
  assert.ok(credential && credential.type === 'oauth');
  return credential;
}

function armFlockProbe(h: ReturnType<typeof home>, name: string) {
  const arm = join(h.env.HOME, `${name}-arm`);
  const ready = join(h.env.HOME, `${name}-ready`);
  wrapFlock(
    h,
    `${name}-probe`,
    `if test -e ${JSON.stringify(arm)} && test "$1" = "-x"; then : > ${JSON.stringify(ready)}; fi`,
  );
  writeFileSync(arm, '');
  return ready;
}

async function rotatingModels(onRefresh: () => void | Promise<void>) {
  const store = new FileCredentialStore();
  await store.modify('fake', async () => ({
    type: 'oauth',
    access: 'old',
    refresh: 'old-refresh',
    expires: Date.now() - 1000,
  }));
  const oauth: OAuthAuth = {
    name: 'Fake OAuth',
    login: async () => {
      throw new Error('unused');
    },
    refresh: async (credential) => {
      await onRefresh();
      return {
        ...credential,
        access: 'rotated',
        refresh: 'rotated-refresh',
        expires: Date.now() + 3600000,
      };
    },
    toAuth: async (credential) => ({
      headers: { Authorization: `Bearer ${credential.access}` },
    }),
  };
  const models = createModels({ credentials: store });
  models.setProvider(fakeProvider('fake', { oauth }));
  return { store, models, oauth };
}

test('a partial OAuth refresh cannot overwrite the saved refresh token', async (t) => {
  localHome(t);
  const { store, models, oauth } = await rotatingModels(() => {});
  const before = await store.read('fake');
  t.mock.method(oauth, 'refresh', async () => ({
    type: 'oauth',
    access: 'new-access',
    expires: Date.now() + 3600000,
  }));

  await assert.rejects(models.getAuth('fake'), /Invalid OAuth credential/);
  assert.deepEqual(await store.read('fake'), before);
});

test('concurrent processes refresh one fake expiring credential exactly once', async (t) => {
  const h = home(t);
  const { env } = h;
  withEnv(t, env);
  const store = new FileCredentialStore();
  await store.modify('fake', async () => ({
    type: 'oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: Date.now() - 1000,
  }));
  const counter = join(env.HOME, 'refresh-count');
  const ready = join(env.HOME, 'refresh-ready');
  function script(index: number) {
    return `
    import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { createModels, createProvider } from ${JSON.stringify(pi)};
    import { FileCredentialStore } from ${JSON.stringify(authUrl)};
    const provider = createProvider({
      id: 'fake',
      name: 'Fake',
      auth: {
        oauth: {
          name: 'Fake OAuth',
          login: async () => { throw new Error('unused'); },
          refresh: async (credential) => {
            appendFileSync(${JSON.stringify(counter)}, process.pid + '\\n');
            // Keep the refresh in flight so the other processes contend for the lock.
            await sleep(250);
            return {
              ...credential,
              access: 'new-access',
              refresh: 'new-refresh',
              expires: Date.now() + 3600000,
            };
          },
          toAuth: async (credential) => ({ headers: { Authorization: 'Bearer ' + credential.access } }),
        },
      },
      models: [],
      api: {
        stream: () => { throw new Error('unused'); },
        streamSimple: () => { throw new Error('unused'); },
      },
    });
    const models = createModels({ credentials: new FileCredentialStore() });
    models.setProvider(provider);
${barrierScript(index, 4, ready)}
    const result = await models.getAuth('fake');
    process.stdout.write(result?.auth.headers?.Authorization ?? '');
  `;
  }
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, index) => runChild(env, script(index))),
  );
  assert.deepEqual(results, Array(4).fill('Bearer new-access'));
  assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);
  const stored = asOAuth(await store.read('fake'));
  assert.equal(stored.access, 'new-access');
  assert.equal(stored.refresh, 'new-refresh');
  assert.ok(stored.expires > Date.now());
  assert.deepEqual(readdirSync(stateDir()).sort(), ['auth.json', 'auth.json.lock']);
});

test('parallel different-provider writes preserve every entry', async (t) => {
  const h = home(t);
  const { env } = h;
  const ids = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const ready = join(env.HOME, 'write-ready');
  function script(id: string, index: number) {
    return `
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { FileCredentialStore } from ${JSON.stringify(authUrl)};
    const store = new FileCredentialStore();
${barrierScript(index, ids.length, ready)}
    for (let round = 0; round < 3; round++) {
      await store.modify(${JSON.stringify(id)}, async (current) => {
        // Keep the write open so the other processes contend for the lock.
        await sleep(10);
        if (current && current.type !== 'api_key') throw new Error('wrong type');
        return { type: 'api_key', key: ${JSON.stringify(id)} + '-' + round };
      });
    }
  `;
  }
  await Promise.all(ids.map((id, index) => runChild(env, script(id, index))));
  const parsed = JSON.parse(readFileSync(authPath(env), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), [...ids].sort());
  for (const id of ids) assert.deepEqual(parsed[id], { type: 'api_key', key: `${id}-2` });
  assert.equal(statSync(authPath(env)).mode & 0o777, 0o600);
});

test('login and logout serialize without losing or resurrecting credentials', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();

  let loginStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    loginStarted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const login = store.modify('race', async () => {
    loginStarted();
    await gate;
    return { type: 'api_key', key: 'logged-in' };
  });
  await started;
  const ready = armFlockProbe(h, 'logout');
  let logoutDone = false;
  const logout = store.delete('race').then(() => {
    logoutDone = true;
  });
  // Logout must wait while the login write holds the lock.
  await until(() => existsSync(ready));
  assert.equal(logoutDone, false);
  release();
  await login;
  await logout;
  assert.equal(await store.read('race'), undefined);

  let loginFlowEntered!: () => void;
  const loginFlow = new Promise<void>((resolve) => {
    loginFlowEntered = resolve;
  });
  let releaseLogin!: () => void;
  const loginGate = new Promise<void>((resolve) => {
    releaseLogin = resolve;
  });
  const apiKey: ApiKeyAuth = {
    name: 'Race key',
    login: async () => {
      loginFlowEntered();
      await loginGate;
      return { type: 'api_key', key: 'new-key' };
    },
    resolve: async ({ credential }) =>
      credential ? { auth: { apiKey: credential.key ?? '' } } : undefined,
  };
  const models = createModels({ credentials: store });
  models.setProvider(fakeProvider('race', { apiKey }));
  const pendingLogin = models.login('race', 'api_key', {
    prompt: async () => '',
    notify: () => {},
  });
  await loginFlow;
  await models.logout('race');
  releaseLogin();
  await pendingLogin;
  assert.deepEqual(await store.read('race'), { type: 'api_key', key: 'new-key' });
});

test('timers fire while waiting for a contended credential lock', async (t) => {
  localHome(t);
  const store = new FileCredentialStore();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = store.modify('a', async () => {
    entered();
    await gate;
    return { type: 'api_key', key: 'a' };
  });
  await started;
  let secondStarted = false;
  const second = store.modify('b', async () => {
    secondStarted = true;
    return { type: 'api_key', key: 'b' };
  });
  let timerFired = false;
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      timerFired = true;
      resolve();
    }, 60);
  });
  try {
    assert.equal(timerFired, true);
    assert.equal(secondStarted, false);
  } finally {
    release();
  }
  await Promise.all([first, second]);
  assert.equal(secondStarted, true);
  assert.deepEqual((await store.list()).map((entry) => entry.providerId).sort(), ['a', 'b']);
});

test('cancellation stops a waiting lock but keeps a rotation that already started', async (t) => {
  const h = localHome(t);
  let refreshCalls = 0;
  let onRefresh: (() => void) | undefined;
  let refreshWait: Promise<void> | undefined;
  const { store, models } = await rotatingModels(() => {
    refreshCalls++;
    onRefresh?.();
    return refreshWait;
  });

  let releaseLock!: () => void;
  const lockHold = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let locked!: () => void;
  const lockStarted = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = withFileLock(lockPath(h.env), async () => {
    locked();
    await lockHold;
  });
  await lockStarted;
  const ready = armFlockProbe(h, 'cancel');
  const waitingController = new AbortController();
  const waiting = models.getAuth('fake', { signal: waitingController.signal });
  // Let getAuth reach the lock wait before aborting.
  await until(() => existsSync(ready));
  waitingController.abort();
  try {
    await assert.rejects(waiting, aborted);
    assert.equal(refreshCalls, 0);
    assert.equal(asOAuth(await store.read('fake')).access, 'old');
  } finally {
    releaseLock();
    await holder;
  }

  let refreshStarted!: () => void;
  const refreshStartedPromise = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  let releaseRefresh!: () => void;
  const refreshHold = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  onRefresh = () => refreshStarted();
  refreshWait = refreshHold;
  const refreshController = new AbortController();
  const pending = models.getAuth('fake', { signal: refreshController.signal });
  await refreshStartedPromise;
  refreshController.abort();
  releaseRefresh();
  await assert.rejects(pending, aborted);
  let stored = await store.read('fake');
  for (let i = 0; i < 200 && !(stored?.type === 'oauth' && stored.access === 'rotated'); i++) {
    await sleep(10);
    stored = await store.read('fake');
  }
  assert.equal(asOAuth(stored).access, 'rotated');
  assert.equal(asOAuth(stored).refresh, 'rotated-refresh');
  assert.equal(refreshCalls, 1);

  const directController = new AbortController();
  let writeStarted!: () => void;
  const writeStartedPromise = new Promise<void>((resolve) => {
    writeStarted = resolve;
  });
  let releaseWrite!: () => void;
  const writeHold = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const writing = store.modify(
    'direct',
    async () => {
      writeStarted();
      await writeHold;
      return { type: 'api_key', key: 'durable' };
    },
    { signal: directController.signal },
  );
  await writeStartedPromise;
  directController.abort();
  releaseWrite();
  assert.deepEqual(await writing, { type: 'api_key', key: 'durable' });
  assert.deepEqual(await store.read('direct'), { type: 'api_key', key: 'durable' });
});

test('logout waits for an active OAuth refresh and removes the rotated credential', async (t) => {
  const h = localHome(t);
  let refreshCalls = 0;
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  let releaseRefresh!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const { store, models } = await rotatingModels(() => {
    refreshCalls++;
    refreshStarted();
    return hold;
  });
  const refresh = models.getAuth('fake');
  await started;
  const ready = armFlockProbe(h, 'logout-refresh');
  let logoutDone = false;
  const logout = models.logout('fake').then(() => {
    logoutDone = true;
  });
  // Logout must wait for the active refresh.
  await until(() => existsSync(ready));
  try {
    assert.equal(logoutDone, false);
  } finally {
    releaseRefresh();
  }
  const result = await refresh;
  assert.equal(result?.auth.headers?.Authorization, 'Bearer rotated');
  await logout;
  assert.equal(refreshCalls, 1);
  assert.equal(await store.read('fake'), undefined);
  assert.deepEqual(await store.list(), []);
});

test('logout first makes an in-flight OAuth refresh write nothing', async (t) => {
  const h = localHome(t);
  let refreshCalls = 0;
  const { store, models } = await rotatingModels(() => {
    refreshCalls++;
  });

  const rename = fsp.rename;
  let logoutWriting!: () => void;
  const writing = new Promise<void>((resolve) => {
    logoutWriting = resolve;
  });
  let releaseLogout!: () => void;
  const logoutHold = new Promise<void>((resolve) => {
    releaseLogout = resolve;
  });
  t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    logoutWriting();
    await logoutHold;
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    const logout = models.logout('fake');
    await writing;
    const ready = armFlockProbe(h, 'logout-write');
    const refresh = models.getAuth('fake');
    // Let the refresh run while logout holds the write.
    await until(() => existsSync(ready));
    releaseLogout();
    await logout;
    const result = await refresh;
    assert.equal(result, undefined);
    assert.equal(refreshCalls, 0);
    assert.equal(await store.read('fake'), undefined);
    assert.deepEqual(await store.list(), []);
  } finally {
    releaseLogout();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('failed flock helpers and aborted waits clean up descriptors', async (t) => {
  const h = localHome(t);
  const lock = join(h.env.HOME, 'failed.lock');
  const savedPath = process.env.PATH;
  let ran = false;
  try {
    process.env.PATH = '';
    await assert.rejects(
      withFileLock(lock, () => {
        ran = true;
      }),
      /^Error: flock -x: spawn flock ENOENT$/,
    );
    assert.equal(ran, false);
    assert.equal(openFds(lock), 0);

    const bin = join(h.env.HOME, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 2\n');
    chmodSync(join(bin, 'flock'), 0o755);
    process.env.PATH = bin;
    await assert.rejects(
      withFileLock(lock, () => {
        ran = true;
      }),
      /^Error: flock: 2$/,
    );
    assert.equal(ran, false);
    assert.equal(openFds(lock), 0);
  } finally {
    process.env.PATH = savedPath;
  }
  await withFileLock(lock, () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.equal(openFds(lock), 0);

  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withFileLock(lock, async () => {
    entered();
    await hold;
  });
  await started;
  const ready = armFlockProbe(h, 'abort');
  const controller = new AbortController();
  const waiting = withFileLock(
    lock,
    () => {
      throw new Error('aborted callback ran');
    },
    { signal: controller.signal },
  );
  // Let the waiting lock request block before aborting.
  await until(() => existsSync(ready));
  controller.abort();
  await assert.rejects(waiting, aborted);
  assert.equal(openFds(lock), 1);
  release();
  await holder;
  assert.equal(openFds(lock), 0);
});

test('stored credentials override environment keys and env returns after logout', async (t) => {
  const h = home(t);
  withEnv(t, { ...h.env, OPENAI_API_KEY: 'env-key' });
  const store = new FileCredentialStore();
  await store.modify('openai', async () => ({ type: 'api_key', key: 'stored-key' }));
  const models = createRegistry();
  const stored = await models.getAuth('openai');
  assert.equal(stored?.auth.apiKey, 'stored-key');
  assert.equal(stored?.source, 'stored credential');
  await store.delete('openai');
  const ambient = await models.getAuth('openai');
  assert.equal(ambient?.auth.apiKey, 'env-key');
  assert.equal(ambient?.source, 'OPENAI_API_KEY');
});

test('logout removes one provider, keeps others and leaves an empty store', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  await store.modify('one', async () => ({ type: 'api_key', key: 'one' }));
  await store.modify('two', async () => ({ type: 'api_key', key: 'two' }));
  await store.delete('one');
  assert.equal(await store.read('one'), undefined);
  assert.deepEqual(await store.read('two'), { type: 'api_key', key: 'two' });
  assert.deepEqual(await store.list(), [{ providerId: 'two', type: 'api_key' }]);
  const before = readFileSync(authPath(h.env), 'utf8');
  await store.delete('missing');
  assert.equal(readFileSync(authPath(h.env), 'utf8'), before);
  await store.delete('two');
  assert.equal(await store.read('two'), undefined);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(JSON.parse(readFileSync(authPath(h.env), 'utf8')), {});
});

test('malformed stores are rejected without exposing or changing the file', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  const secret = 'SENTINEL-SECRET-VALUE';
  const malformed = [
    `{"openai":{"type":"api_key","key":"${secret}"`,
    'null',
    JSON.stringify([{ type: 'api_key', key: secret }]),
  ];
  for (const content of malformed) {
    const path = writeAuth(h.env, content, 0o600);
    const before = readFileSync(path, 'utf8');
    for (const operation of [
      () => store.read('openai'),
      () => store.list(),
      () => store.modify('openai', async () => ({ type: 'api_key', key: 'new' })),
      () => store.delete('openai'),
    ]) {
      await assert.rejects(operation(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, new RegExp(secret));
        assert.doesNotMatch(String(error.stack), new RegExp(secret));
        return true;
      });
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
  }
  writeAuth(h.env, JSON.stringify({ openai: { type: 'api_key', key: 'stored' } }), 0o600);
  assert.equal(await store.read('toString'), undefined);
  assert.equal(await store.read('__proto__'), undefined);
  assert.equal(await store.read('constructor'), undefined);
  assert.deepEqual(await store.list(), [{ providerId: 'openai', type: 'api_key' }]);
});

test('credential directories, files and lock files have private permissions', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  await store.modify('openai', async () => ({ type: 'api_key', key: 'stored' }));
  assert.equal(statSync(stateDir()).mode & 0o777, 0o700);
  chmodSync(stateDir(), 0o755);
  await store.modify('openai', async () => ({ type: 'api_key', key: 'stored' }));
  assert.equal(statSync(stateDir()).mode & 0o777, 0o755, 'an existing directory keeps its mode');
  assert.equal(statSync(authPath(h.env)).mode & 0o777, 0o600);
  assert.equal(statSync(lockPath(h.env)).mode & 0o777, 0o600);

  const path = writeAuth(
    h.env,
    JSON.stringify({ openai: { type: 'api_key', key: 'stored' } }),
    0o644,
  );
  const before = readFileSync(path, 'utf8');
  for (const operation of [
    () => store.read('openai'),
    () => store.list(),
    () => store.modify('openai', async () => ({ type: 'api_key', key: 'new' })),
    () => store.delete('openai'),
  ]) {
    await assert.rejects(operation(), /permissions must be 0600/);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.equal(statSync(path).mode & 0o777, 0o644);
  }
  chmodSync(path, 0o400);
  assert.deepEqual(await store.read('openai'), { type: 'api_key', key: 'stored' });

  const target = join(h.env.HOME, 'target.json');
  writeFileSync(target, before, { mode: 0o600 });
  rmSync(path);
  symlinkSync(target, path);
  await assert.rejects(store.read('openai'), /not a regular file/);
  await assert.rejects(
    store.modify('openai', async () => ({ type: 'api_key', key: 'new' })),
    /not a regular file/,
  );
  assert.equal(readFileSync(target, 'utf8'), before);

  rmSync(path);
  const realDir = join(h.env.HOME, 'real-slopq');
  mkdirSync(realDir, { mode: 0o755 });
  chmodSync(realDir, 0o755);
  rmSync(stateDir(), { recursive: true, force: true });
  symlinkSync(realDir, stateDir());
  await store.modify('linked', async () => ({ type: 'api_key', key: 'linked' }));
  assert.equal(lstatSync(stateDir()).isSymbolicLink(), true);
  assert.equal(statSync(realDir).mode & 0o777, 0o755);
  assert.equal(statSync(join(realDir, 'auth.json')).mode & 0o777, 0o600);
  assert.deepEqual(await store.read('linked'), { type: 'api_key', key: 'linked' });
  await store.delete('linked');
  assert.equal(await store.read('linked'), undefined);
  assert.equal(lstatSync(stateDir()).isSymbolicLink(), true);

  unlinkSync(stateDir());
  writeFileSync(stateDir(), 'not a directory');
  for (const operation of [
    () => store.read('linked'),
    () => store.modify('linked', async () => ({ type: 'api_key', key: 'linked' })),
    () => store.delete('linked'),
  ]) {
    await assert.rejects(operation(), /EEXIST|ENOTDIR|not a directory|file already exists/i);
  }
});

test('failed atomic writes keep the old store and temporary files private', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  await store.modify('a', async () => ({ type: 'api_key', key: 'old' }));
  const path = authPath(h.env);
  const before = readFileSync(path, 'utf8');
  t.mock.method(fsp, 'rename', async () => {
    throw new Error('rename failed');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      store.modify('a', async () => ({ type: 'api_key', key: 'new-secret' })),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /rename failed/);
        assert.doesNotMatch(error.message, /new-secret/);
        return true;
      },
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.deepEqual(await store.read('a'), { type: 'api_key', key: 'old' });
  for (const file of readdirSync(stateDir()))
    assert.equal(statSync(join(stateDir(), file)).mode & 0o777, 0o600);
  assert.equal(openFds(path), 0);
  assert.equal(openFds(lockPath(h.env)), 0);
  await store.modify('a', async () => ({ type: 'api_key', key: 'new' }));
  assert.deepEqual(await store.read('a'), { type: 'api_key', key: 'new' });
});

test('read-only lookups create nothing and leave an existing store untouched', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  rmSync(stateDir(), { recursive: true, force: true });
  assert.equal(await store.read('openai'), undefined);
  assert.deepEqual(await store.list(), []);
  assert.equal(existsSync(stateDir()), false);
  assert.equal(existsSync(authPath(h.env)), false);
  assert.equal(existsSync(lockPath(h.env)), false);

  const path = writeAuth(
    h.env,
    JSON.stringify({ openai: { type: 'api_key', key: 'stored' } }),
    0o600,
  );
  const before = readFileSync(path, 'utf8');
  const mode = statSync(path).mode;
  const mtime = statSync(path).mtimeMs;
  assert.deepEqual(await store.read('openai'), { type: 'api_key', key: 'stored' });
  assert.deepEqual(await store.list(), [{ providerId: 'openai', type: 'api_key' }]);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(statSync(path).mode, mode);
  assert.equal(statSync(path).mtimeMs, mtime);
  assert.deepEqual(readdirSync(stateDir()), ['auth.json']);

  const apiKey: ApiKeyAuth = {
    name: 'Fake',
    resolve: async ({ credential }) =>
      credential ? { auth: { apiKey: credential.key ?? '' } } : undefined,
  };
  const models = createModels({ credentials: store });
  models.setProvider(fakeProvider('fake', { apiKey }));
  await store.modify('fake', async () => ({ type: 'api_key', key: 'lookup' }));
  const lookupBytes = readFileSync(path, 'utf8');
  const lookupMode = statSync(path).mode;
  const auth = await models.getAuth('fake');
  assert.equal(auth?.auth.apiKey, 'lookup');
  assert.equal(readFileSync(path, 'utf8'), lookupBytes);
  assert.equal(statSync(path).mode, lookupMode);
});

test('modify passes current credentials and lists metadata only', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  assert.equal(await store.read('missing'), undefined);
  assert.deepEqual(await store.list(), []);
  assert.equal(existsSync(authPath(h.env)), false);
  assert.equal(existsSync(lockPath(h.env)), false);

  let seen: Credential | undefined = { type: 'api_key', key: 'not-called' };
  const created = await store.modify('p', async (current) => {
    seen = current;
    return { type: 'api_key', key: 'key', env: { ACCOUNT_ID: 'acct' } };
  });
  assert.equal(seen, undefined);
  assert.deepEqual(created, {
    type: 'api_key',
    key: 'key',
    env: { ACCOUNT_ID: 'acct' },
  });
  assert.deepEqual(await store.list(), [{ providerId: 'p', type: 'api_key' }]);
  const before = readFileSync(authPath(h.env), 'utf8');
  const kept = await store.modify('p', async (current) => {
    assert.deepEqual(current, created);
    return undefined;
  });
  assert.deepEqual(kept, created);
  assert.equal(readFileSync(authPath(h.env), 'utf8'), before);
  await assert.rejects(
    store.modify('p', async () => {
      throw new Error('callback failed');
    }),
    /callback failed/,
  );
  assert.equal(readFileSync(authPath(h.env), 'utf8'), before);
});

test('blank or non-string API keys are rejected on write only and keyless credentials are kept', async (t) => {
  const h = localHome(t);
  const store = new FileCredentialStore();
  const path = writeAuth(h.env, JSON.stringify({ openai: { type: 'api_key', key: '' } }));

  assert.deepEqual(await store.read('openai'), { type: 'api_key', key: '' });
  assert.deepEqual(await store.list(), [{ providerId: 'openai', type: 'api_key' }]);
  await store.delete('openai');
  assert.equal(await store.read('openai'), undefined);

  await store.modify('openai', async () => ({ type: 'api_key', key: 'saved' }));
  const before = readFileSync(path, 'utf8');
  for (const key of ['', ' \t\n', null, 42, {}]) {
    await assert.rejects(
      store.modify('openai', async () => ({ type: 'api_key', key }) as unknown as Credential),
      /API key must not be empty/,
    );
    assert.equal(readFileSync(path, 'utf8'), before);
  }

  const environmentOnly: Credential = {
    type: 'api_key',
    env: { ACCOUNT_ID: 'acct' },
  };
  assert.deepEqual(await store.modify('openai', async () => environmentOnly), environmentOnly);
  assert.deepEqual(await store.read('openai'), environmentOnly);
});
