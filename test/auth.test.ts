import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type {
  ApiKeyAuth,
  AuthEvent,
  AuthInteraction,
  OAuthAuth,
  Provider,
} from '@earendil-works/pi-ai';
import { slopq } from '@slopq/cli';

import { login as authLogin, type LoginOptions } from '../packages/cli/src/auth.ts';
import { createRuntime } from '../packages/cli/src/extensions.ts';
import { builtins } from '../packages/cli/src/models.ts';
import {
  apiKeyAuth,
  authPath,
  fakeProvider,
  oauthAuth,
  readAuth,
  runAuth,
  scriptedInteraction,
  writeAuth,
} from './support/auth-fixture.ts';
import { bin, home, localHome, runChild, until } from './support/home.ts';

const modelsUrl = new URL('../packages/cli/src/models.ts', import.meta.url).href;

async function freshLogin(
  provider: string,
  interaction: AuthInteraction,
  options: LoginOptions = {},
) {
  const { registry } = await createRuntime(() => {});
  return authLogin(registry, provider, interaction, options);
}

function deviceIdPath(env: NodeJS.ProcessEnv) {
  return join(env.XDG_STATE_HOME as string, 'slopq', 'device-id');
}

function setup(t: TestContext, providers: Provider[]) {
  const h = localHome(t);
  t.mock.method(builtins, 'providers', () => providers);
  return h;
}

function setupCli(t: TestContext, packages = true) {
  const h = home(t, packages ? {} : { packages: false });
  h.env.NODE_OPTIONS = `--import=${new URL('./support/auth-preload.ts', import.meta.url)}`;
  return h;
}

function pty(t: TestContext, env: NodeJS.ProcessEnv, command: string) {
  const child = spawn('script', ['-qec', command, '/dev/null'], {
    env: { ...env, NODE: process.execPath, BIN: bin },
    cwd: env.HOME,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  const closed = once(child, 'close').then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as NodeJS.Signals | null,
  }));
  return {
    child,
    text: () => output,
    write: (text: string) => child.stdin.write(text),
    done: closed,
  };
}

function sttyLogin(args: string) {
  return `before=$(stty -g); "$NODE" "$BIN" ${args}; code=$?; test "$(stty -g)" = "$before" || exit 99; exit $code`;
}

async function findLoginPid(root: number) {
  let loginPid: number | undefined;
  await until(() => {
    const queue = [root];
    while (queue.length > 0) {
      const pid = queue.shift() as number;
      let children: string[] = [];
      try {
        children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
          .trim()
          .split(/\s+/)
          .filter(Boolean);
      } catch {
        // Process exited while walking its children.
      }
      for (const child of children) {
        try {
          const [exe, ...args] = readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0');
          if (exe === process.execPath && args.includes('login')) loginPid = Number(child);
        } catch {
          // Process exited while reading its command line.
        }
        queue.push(Number(child));
      }
    }
    return loginPid !== undefined;
  });
  return loginPid as number;
}

test('login selects generic OAuth, API key fallback/flag, and rejects unsupported providers', async (t) => {
  const oauthCalls: string[] = [];
  const both = fakeProvider('both', { apiKey: apiKeyAuth(), oauth: oauthAuth(oauthCalls) });
  const apiOnly = fakeProvider('api-only', { apiKey: apiKeyAuth() });
  const oauthOnly = fakeProvider('oauth-only', { oauth: oauthAuth(oauthCalls) });
  const neither = fakeProvider('neither', {
    apiKey: { name: 'Ambient', resolve: async () => undefined },
  });
  const { env } = setup(t, [both, apiOnly, oauthOnly, neither]);

  let run = scriptedInteraction(['CODE1']);
  assert.equal(await freshLogin('both', run.interaction), undefined);
  assert.equal(oauthCalls.length, 1);
  assert.equal(run.prompts[0]?.type, 'manual_code');
  assert.equal(run.events[0]?.type, 'auth_url');
  let stored = readAuth(env);
  assert.equal(stored.both.type, 'oauth');
  assert.equal(stored.both.access, 'access-CODE1');
  assert.equal(stored.both.refresh, 'refresh-CODE1');

  run = scriptedInteraction(['CODE2']);
  await freshLogin('oauth-only', run.interaction);
  assert.equal(oauthCalls.length, 2);
  assert.equal(run.prompts[0]?.type, 'manual_code');

  run = scriptedInteraction(['key-only']);
  await freshLogin('api-only', run.interaction);
  assert.equal(run.prompts[0]?.type, 'secret');
  assert.ok(!existsSync(deviceIdPath(env)));
  stored = readAuth(env);
  assert.deepEqual(stored['api-only'], { type: 'api_key', key: 'key-only' });

  run = scriptedInteraction(['key-both']);
  await freshLogin('both', run.interaction, { apiKey: true });
  assert.equal(run.prompts[0]?.type, 'secret');
  assert.equal(oauthCalls.length, 2);
  stored = readAuth(env);
  assert.deepEqual(stored.both, { type: 'api_key', key: 'key-both' });

  await slopq.logout('both');
  stored = readAuth(env);
  assert.equal(stored.both, undefined);
  assert.deepEqual(stored['api-only'], { type: 'api_key', key: 'key-only' });
  assert.equal(stored['oauth-only'].type, 'oauth');
  assert.equal(await slopq.logout('both'), undefined);
  await slopq.logout('api-only');
  await slopq.logout('oauth-only');
  assert.deepEqual(readAuth(env), {});

  await assert.rejects(
    freshLogin('oauth-only', scriptedInteraction().interaction, { apiKey: true }),
    /does not support api_key login/,
  );
  await assert.rejects(
    freshLogin('neither', scriptedInteraction().interaction),
    /does not support api_key login/,
  );
  await assert.rejects(
    freshLogin('missing', scriptedInteraction().interaction),
    /Unknown provider/,
  );
  await assert.rejects(freshLogin('', scriptedInteraction().interaction), /Unknown provider/);
});

test('login forwards catchRedirect bound to the caller and omits it when absent', async (t) => {
  const requests: { state?: string }[] = [];
  class RedirectInteraction implements AuthInteraction {
    #answer = 'code';
    async prompt() {
      return this.#answer;
    }
    notify() {}
    async catchRedirect(request: { state?: string; signal: AbortSignal }) {
      requests.push({ state: request.state });
      return {
        uri: 'http://localhost/callback',
        wait: async () => `http://localhost/callback?code=${this.#answer}&state=${request.state}`,
      };
    }
  }
  const provider = fakeProvider('redirect', {
    oauth: {
      ...oauthAuth(),
      async login(interaction) {
        const redirect = await interaction.catchRedirect?.({
          accepts: { type: 'loopback' },
          state: 'state-1',
          signal: new AbortController().signal,
        });
        assert.ok(redirect);
        const code = new URL(await redirect.wait()).searchParams.get('code');
        return {
          type: 'oauth',
          access: `access-${code}`,
          refresh: 'refresh',
          expires: Date.now() + 3_600_000,
        };
      },
    },
  });
  const { env } = setup(t, [provider]);
  await freshLogin('redirect', new RedirectInteraction());
  assert.deepEqual(requests, [{ state: 'state-1' }]);
  assert.equal(readAuth(env).redirect?.access, 'access-code');

  const seen: AuthInteraction[] = [];
  const registry = {
    getProvider: () => undefined,
    login: async (_provider: string, _type: string, interaction: AuthInteraction) => {
      seen.push(interaction);
    },
  } as unknown as Parameters<typeof authLogin>[0];
  await authLogin(registry, 'plain', {
    async prompt() {
      return '';
    },
    notify() {},
  });
  assert.equal(seen.length, 1);
  assert.equal('catchRedirect' in seen[0], false);
});

test('login redacts trimmed prompted secrets from API errors, causes and stacks', async (t) => {
  const secret = 'API-FAIL-SECRET';
  const apiKey: ApiKeyAuth = {
    name: 'Failing API key',
    async login(interaction) {
      const answer = await interaction.prompt({ type: 'secret', message: 'Enter failing API key' });
      const key = answer.trim();
      const error = new Error(`Provider rejected ${key}`, {
        cause: new Error(`Provider cause ${key}`),
      });
      error.name = 'ProviderLoginError';
      throw error;
    },
    resolve: async () => undefined,
  };
  setup(t, [fakeProvider('failing', { apiKey })]);

  await assert.rejects(
    freshLogin('failing', scriptedInteraction([`  ${secret}  `]).interaction),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'ProviderLoginError');
      assert.equal(error.message, 'Provider rejected [redacted]');
      assert.doesNotMatch(error.stack ?? '', /API-FAIL-SECRET/);
      assert.doesNotMatch(String(error.cause), /API-FAIL-SECRET/);
      return true;
    },
  );
});

test('login rethrows errors when no secret needs redaction', async (t) => {
  let failure!: Error & { code: string };
  const apiKey: ApiKeyAuth = {
    name: 'Failing API key',
    async login(interaction) {
      await interaction.prompt({ type: 'secret', message: 'Enter failing API key' });
      throw failure;
    },
    resolve: async () => undefined,
  };
  setup(t, [fakeProvider('failure', { apiKey })]);

  for (const [answer, message] of [
    ['SECRET', 'Provider failed'],
    ['   ', 'Provider failed:   '],
  ] as const) {
    const cause = new Error('cause');
    failure = Object.assign(new Error(message, { cause }), { code: 'E_PROVIDER' });
    await assert.rejects(
      freshLogin('failure', scriptedInteraction([answer]).interaction),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error, failure);
        assert.equal(error.cause, cause);
        assert.equal(error.stack, failure.stack);
        assert.equal('code' in error ? error.code : undefined, 'E_PROVIDER');
        return true;
      },
    );
  }
});

test('login rethrows the original cancellation after a secret', async (t) => {
  const controller = new AbortController();
  const cancellation = Object.assign(
    new Error('Login cancelled API-CANCEL-SECRET', { cause: new Error('cancel cause') }),
    { code: 'ABORTED' },
  );
  const apiKey: ApiKeyAuth = {
    name: 'Cancelling API key',
    async login(interaction) {
      await interaction.prompt({ type: 'secret', message: 'Enter cancelling API key' });
      controller.abort(cancellation);
      throw cancellation;
    },
    resolve: async () => undefined,
  };
  setup(t, [fakeProvider('cancel', { apiKey })]);
  const run = scriptedInteraction(['  API-CANCEL-SECRET  ']);

  await assert.rejects(
    freshLogin('cancel', { ...run.interaction, signal: controller.signal }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error, cancellation);
      assert.equal(error.message, 'Login cancelled API-CANCEL-SECRET');
      assert.equal(error.cause, cancellation.cause);
      assert.equal('code' in error ? error.code : undefined, 'ABORTED');
      return true;
    },
  );
});

test('login preserves class-based auth interactions', async (t) => {
  let seenSignal: AbortSignal | undefined;
  const apiKey: ApiKeyAuth = {
    name: 'Class API key',
    async login(interaction) {
      seenSignal = interaction.signal;
      interaction.notify({ type: 'progress', message: 'class notification' });
      const key = await interaction.prompt({ type: 'secret', message: 'Enter class API key' });
      return { type: 'api_key', key };
    },
    resolve: async () => undefined,
  };

  class Interaction implements AuthInteraction {
    events: AuthEvent[] = [];
    controller = new AbortController();

    get signal() {
      return this.controller.signal;
    }

    async prompt() {
      return 'class-key';
    }

    notify(event: AuthEvent) {
      this.events.push(event);
    }
  }

  const { env } = setup(t, [fakeProvider('class', { apiKey })]);
  const interaction = new Interaction();
  await freshLogin('class', interaction);

  assert.equal(seenSignal, interaction.signal);
  assert.deepEqual(interaction.events, [{ type: 'progress', message: 'class notification' }]);
  assert.deepEqual(readAuth(env), {
    class: { type: 'api_key', key: 'class-key' },
  });
});

test('login rejects blank API keys without replacing the saved credential', async (t) => {
  const { env } = setup(t, [fakeProvider('api-only', { apiKey: apiKeyAuth() })]);
  await freshLogin('api-only', scriptedInteraction(['saved-key']).interaction);
  const before = readFileSync(authPath(env), 'utf8');

  for (const key of ['', ' \t\n']) {
    await assert.rejects(
      freshLogin('api-only', scriptedInteraction([key]).interaction),
      /API key must not be empty/,
    );
    assert.equal(readFileSync(authPath(env), 'utf8'), before);
  }
});

test('PTY login drives all OAuth prompts/events and masks manual codes', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login both'));
  await until(() => screen.text().includes('Select 1-2: '));
  screen.write('1\r');
  await until(() => screen.text().includes('Account label: '));
  screen.write('wor😀d\x7fx\r');
  await until(() => screen.text().includes('Paste authorization code'));
  screen.write('MANUAL-SECRET-CODE\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  const output = screen.text();
  assert.doesNotMatch(output, /MANUAL-SECRET-CODE/);
  assert.match(output, /Fake info/);
  assert.ok(output.includes('Docs: https://example.invalid/docs?x=1&y=2'));
  assert.ok(output.includes('https://example.invalid/auth?keep=1&x=2'));
  assert.match(output, /Finish sign-in\./);
  assert.ok(!output.includes('\x1b[31m'));
  assert.ok(!output.includes('\x1b[39m'));
  assert.match(output, /https:\/\/example\.invalid\/device and enter code: ABCD-1234/);
  assert.match(output, /Exchanging code\.\.\./);
  assert.ok(output.includes('\x1b[0JAccount label: wor😀\x1b[21Gx'));
  assert.match(output, /Logged in to both/);
  const path = authPath(env);
  const stored = readAuth(env);
  assert.equal(stored.both?.type, 'oauth');
  assert.equal(stored.both?.access, 'access-wor😀x-MANUAL-SECRET-CODE');
  assert.equal(stored.both?.refresh, 'refresh-MANUAL-SECRET-CODE');
  assert.ok((stored.both?.expires ?? 0) > Date.now());
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('PTY login works without the tui package', async (t) => {
  const { env } = setupCli(t, false);
  const screen = pty(t, env, sttyLogin('login both --api-key'));
  await until(() => screen.text().includes('Enter fake API key: '));
  screen.write('without-tui-secret\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.match(screen.text(), /Logged in to both/);
  assert.deepEqual(readAuth(env), {
    both: { type: 'api_key', key: 'without-tui-secret' },
  });
});

test('PTY API-key login masks input and login/logout work across processes', async (t) => {
  const h = setupCli(t);
  const secret = 'api-SECRET-123';
  const pasted = 'api-SECOND-LINE';
  const screen = pty(t, h.env, sttyLogin('login both --api-key'));
  await until(() => screen.text().includes('Enter fake API key: '));
  screen.write(`${secret}\n${pasted}\n`);
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.doesNotMatch(screen.text(), new RegExp(secret));
  assert.ok(!screen.text().includes(pasted));
  assert.match(screen.text(), /Logged in to both/);
  assert.deepEqual(readAuth(h.env), {
    both: { type: 'api_key', key: secret },
  });

  const key = await runChild(
    h.env,
    `import { createRegistry } from ${JSON.stringify(modelsUrl)};
       const auth = await createRegistry().getAuth('both');
       process.stdout.write(auth?.auth.apiKey ?? '');`,
  );
  assert.equal(key, secret);

  const out = h.cli(['logout', 'both']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /Logged out of both/);
  assert.doesNotMatch(out.stdout, new RegExp(secret));
  assert.deepEqual(readAuth(h.env), {});
  const again = h.cli(['logout', 'both']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Logged out of both/);
});

test('standalone login redacts a secret echoed by the provider', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login api-only'));
  await until(() => screen.text().includes('Enter fake API key: '));
  screen.write('  FAIL-CLI-SECRET  \r');
  const result = await screen.done;
  assert.equal(result.code, 1, screen.text());
  assert.match(screen.text(), /Fake login rejected \[redacted\]/);
  assert.doesNotMatch(screen.text(), /FAIL-CLI-SECRET/);
  assert.ok(!existsSync(authPath(env)));
});

test('standalone cancellation after a secret keeps the cancellation text', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login delayed'));
  await until(() => screen.text().includes('First secret: '));
  screen.write('  CANCEL-CLI-SECRET  \r');
  await until(() => screen.text().includes('Waiting between prompts'));
  screen.write('\x03');
  const result = await screen.done;
  assert.equal(result.code, 1, screen.text());
  assert.match(screen.text(), /Login cancelled/);
  assert.doesNotMatch(screen.text(), /CANCEL-CLI-SECRET/);
  assert.ok(!existsSync(authPath(env)));
});

test('PTY OAuth callback cancels the manual prompt and leaves the next prompt working', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login callback'));
  await until(() => screen.text().includes('After callback: '));
  screen.write('access\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.match(screen.text(), /https:\/\/example\.invalid\/auth/);
  assert.match(screen.text(), /Logged in to callback/);
  const stored = readAuth(env);
  assert.equal(stored.callback?.type, 'oauth');
  assert.equal(stored.callback?.access, 'callback-access');
});

test('PTY login cancellation by Ctrl+C, Ctrl+D, SIGTERM and SIGHUP restores the terminal without saving', async (t) => {
  const cancellations = [
    (screen: ReturnType<typeof pty>) => screen.write('\x03'),
    (screen: ReturnType<typeof pty>) => screen.write('\x04'),
    async (screen: ReturnType<typeof pty>) =>
      process.kill(await findLoginPid(screen.child.pid as number), 'SIGTERM'),
    async (screen: ReturnType<typeof pty>) =>
      process.kill(await findLoginPid(screen.child.pid as number), 'SIGHUP'),
  ];
  for (const cancel of cancellations) {
    const { env } = setupCli(t);
    const screen = pty(t, env, sttyLogin('login both'));
    await until(() => screen.text().includes('Select 1-2: '));
    await cancel(screen);
    const result = await screen.done;
    assert.equal(result.code, 1, screen.text());
    assert.match(screen.text(), /Login cancelled/);
    assert.ok(!existsSync(authPath(env)));
  }
});

for (const [name, key] of [
  ['Ctrl+C', '\x03'],
  ['Ctrl+D', '\x04'],
])
  test(`PTY ${name} cancels a device-code wait with no active prompt`, async (t) => {
    const { env } = setupCli(t);
    const screen = pty(t, env, sttyLogin('login waiting'));
    await until(() => screen.text().includes('WAIT-1234'));
    screen.write('WAIT-JUNK');
    await sleep(50);
    assert.ok(!screen.text().includes('WAIT-JUNK'));
    screen.write(key);
    const result = await screen.done;
    assert.equal(result.code, 1, screen.text());
    assert.match(screen.text(), /Login cancelled/);
    assert.ok(!existsSync(authPath(env)));
  });

test('PTY input between secret prompts is discarded and never echoed', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login delayed'));
  await until(() => screen.text().includes('First secret: '));
  screen.write('one-SECRET\r');
  await until(() => screen.text().includes('Waiting between prompts'));
  screen.write('BETWEEN-SECRET');
  await until(() => screen.text().includes('Second secret: '));
  screen.write('two-SECRET\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.doesNotMatch(screen.text(), /BETWEEN-SECRET|one-SECRET|two-SECRET/);
  assert.match(screen.text(), /First secret: /);
  assert.match(screen.text(), /Second secret: /);
  const stored = readAuth(env);
  assert.equal(stored.delayed?.access, 'first-one-SECRET-second-two-SECRET');
});

test('PTY split CSI, SS3 and bracketed-paste markers never enter values', async (t) => {
  const { env } = setupCli(t);
  const screen = pty(t, env, sttyLogin('login markers'));
  await until(() => screen.text().includes('Visible value: '));
  // Split escape sequences across PTY writes so the parser sees each fragment.
  screen.write('\x1b[');
  await sleep(30);
  screen.write('200~Pasted');
  await sleep(30);
  screen.write('\x1b[');
  await sleep(30);
  screen.write('201~');
  screen.write('\x1b[');
  await sleep(30);
  screen.write('C');
  screen.write('\x1bO');
  await sleep(30);
  screen.write('P!\r');
  await until(() => screen.text().includes('Hidden value: '));
  screen.write('\x1b[');
  await sleep(30);
  screen.write('200~SECRET');
  await sleep(30);
  screen.write('\x1b[');
  await sleep(30);
  screen.write('201~\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.ok(!screen.text().includes('SECRET'));
  assert.ok(!screen.text().includes('200~'));
  assert.ok(!screen.text().includes('201~'));
  const stored = readAuth(env);
  assert.equal(stored.markers?.access, 'Pasted!:SECRET');
});

test('a failed device ID write leaves the next login free to retry', async (t) => {
  const h = setupCli(t);
  const retry = { ...h.env };
  h.preload(`import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, data, options) => {
      write(path, '', options);
      throw new Error('ENOSPC');
    };
    syncBuiltinESMExports();`);
  await assert.rejects(runAuth(h.env, 'device-a'), /ENOSPC/);
  assert.ok(!existsSync(deviceIdPath(h.env)));
  assert.ok((await runAuth(retry, 'device-a')).trim());
});

test('device ID is reused across processes and survives logout', async (t) => {
  const h = setupCli(t);
  const id = (await runAuth(h.env, 'device-a')).trim();
  assert.ok(id);
  assert.equal((await runAuth(h.env, 'device-b')).trim(), id);

  const stored = readAuth(h.env);
  assert.equal(stored['device-a']?.access, `device-${id}`);
  assert.equal(stored['device-b']?.access, `device-${id}`);
  const path = deviceIdPath(h.env);
  assert.equal(readFileSync(path, 'utf8').trim(), id);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.env.XDG_STATE_HOME as string, 'slopq')).mode & 0o777, 0o700);

  const out = h.cli(['logout', 'device-a']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(path, 'utf8').trim(), id);
  assert.equal((await runAuth(h.env, 'device-a')).trim(), id);
  const next = readAuth(h.env);
  assert.equal(next['device-a']?.access, `device-${id}`);
});

test('device ID login does not wait for another browser prompt', async (t) => {
  const deviceAuth: OAuthAuth = {
    ...oauthAuth(),
    name: 'Device OAuth',
    async login(interaction, options) {
      const id = options?.getDeviceId?.();
      if (!id) throw new Error('Missing device ID');
      await interaction.prompt({ type: 'manual_code', message: 'Paste device code' });
      return {
        type: 'oauth',
        access: `device-${id}`,
        refresh: 'refresh',
        expires: Date.now() + 3_600_000,
      };
    },
  };
  const { env } = setup(t, [
    fakeProvider('device-a', { oauth: deviceAuth }),
    fakeProvider('device-b', { oauth: deviceAuth }),
  ]);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const first = freshLogin('device-a', {
    async prompt() {
      markStarted();
      await gate;
      return 'CODE';
    },
    notify() {},
  });
  await started;
  const second = freshLogin('device-b', scriptedInteraction(['CODE']).interaction);

  try {
    await Promise.race([
      second,
      sleep(500).then(() => assert.fail('second OAuth login waited for the first prompt')),
    ]);
  } finally {
    release();
    await Promise.all([first, second]);
  }

  const id = readFileSync(deviceIdPath(env), 'utf8').trim();
  assert.ok(id);
  const stored = readAuth(env);
  assert.equal(stored['device-a']?.access, `device-${id}`);
  assert.equal(stored['device-b']?.access, `device-${id}`);
});

test('device ID leaves an existing state directory mode unchanged', async (t) => {
  const h = setupCli(t);
  const dir = join(h.env.XDG_STATE_HOME as string, 'slopq');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  await runAuth(h.env, 'device-a');
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.ok(existsSync(deviceIdPath(h.env)));
});

test('device ID preserves a non-empty existing ID verbatim', async (t) => {
  const h = setupCli(t);
  const dir = join(h.env.XDG_STATE_HOME as string, 'slopq');
  const path = deviceIdPath(h.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, 'not-a-uuid\n', { mode: 0o600 });
  const modified = statSync(path).mtimeMs;

  await runAuth(h.env, 'device-a');
  assert.equal(readFileSync(path, 'utf8'), 'not-a-uuid\n');
  assert.equal(statSync(path).mtimeMs, modified);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const stored = readAuth(h.env);
  assert.equal(stored['device-a']?.access, 'device-not-a-uuid');
});

test('login requires a TTY and rejects unsupported providers without creating auth state', async (t) => {
  const h = setupCli(t);
  for (const args of [
    ['login', 'both'],
    ['login', 'both', '--api-key'],
  ]) {
    const result = h.cli(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /requires an interactive terminal/);
  }
  assert.ok(!existsSync(authPath(h.env)));
  assert.ok(!existsSync(h.env.XDG_STATE_HOME));

  for (const args of ['login neither', 'login oauth-only --api-key']) {
    const screen = pty(t, h.env, sttyLogin(args));
    const result = await screen.done;
    assert.equal(result.code, 1, args);
    assert.match(screen.text(), /does not support api_key login/);
  }
  assert.ok(!existsSync(authPath(h.env)));
});

test('PTY masked prompt kill ring does not leak into the next visible prompt', async (t) => {
  const cases = [
    { name: 'Ctrl+U', secret: 'LEAK-U-SECRET', input: 'LEAK-U-SECRET\x15mask\r' },
    { name: 'Ctrl+K', secret: 'LEAK-K-SECRET', input: 'LEAK-K-SECRET\x01\x0bmask\r' },
    { name: 'Ctrl+W', secret: 'LEAKWSECRET', input: 'LEAKWSECRET\x17mask\r' },
  ];
  for (const item of cases) {
    const { env } = setupCli(t);
    const screen = pty(t, env, sttyLogin('login carry'));
    await until(() => screen.text().includes('Carry hidden: '));
    screen.write(item.input);
    await until(() => screen.text().includes('Carry visible: '));
    screen.write('\x19\r');
    const result = await screen.done;
    assert.equal(result.code, 0, `${item.name}: ${screen.text()}`);
    const output = screen.text();
    assert.ok(!output.includes(item.secret), `${item.name} leaked: ${output}`);
    const stored = readAuth(env);
    assert.equal(stored.carry?.access, 'mask:', item.name);
  }
});

test('PTY signal-cancelled masked prompt does not leak into the next prompt via Ctrl+_', async (t) => {
  const { env } = setupCli(t);
  const secret = 'UNDO-SECRET-VALUE';
  const screen = pty(t, env, sttyLogin('login undo'));
  await until(() => screen.text().includes('Undo hidden: '));
  screen.write(secret);
  await until(() => screen.text().includes('Undo visible: '));
  screen.write('\x1fSAFE\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.ok(!screen.text().includes(secret), screen.text());
  const stored = readAuth(env);
  assert.equal(stored.undo?.access, 'SAFE');
});

test('PTY Ctrl+Z is ignored in a masked prompt and login still completes', async (t) => {
  const h = setupCli(t);
  const secret = 'Z-SECRET-VALUE';
  const screen = pty(t, h.env, sttyLogin('login both --api-key'));
  await until(() => screen.text().includes('Enter fake API key: '));
  screen.write(`${secret}\x1a\r`);
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  assert.ok(!screen.text().includes(secret), screen.text());
  assert.deepEqual(readAuth(h.env), {
    both: { type: 'api_key', key: secret },
  });
});

test('PTY C1 and bidi characters are neither echoed nor saved', async (t) => {
  const { env } = setupCli(t);
  const hidden = 'HIDDEN-C1-SECRET';
  const screen = pty(t, env, sttyLogin('login markers'));
  await until(() => screen.text().includes('Visible value: '));
  screen.write('A\u0085\u009bB\u202e\u2066C\r');
  await until(() => screen.text().includes('Hidden value: '));
  screen.write(`${hidden}\r`);
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  const output = screen.text();
  for (const character of ['\u0085', '\u009b', '\u202e', '\u2066']) {
    assert.ok(!output.includes(character), `echoed ${JSON.stringify(character)}: ${output}`);
  }
  assert.ok(!output.includes(hidden), output);
  const stored = readAuth(env);
  assert.equal(stored.markers?.access, `ABC:${hidden}`);
});

test('PTY close removes every stdin listener and restores raw mode', async (t) => {
  const h = home(t);
  const script = join(h.env.HOME, 'listeners.mjs');
  writeFileSync(
    script,
    `import { createTerminalInteraction } from ${JSON.stringify(new URL('../packages/cli/src/auth-prompt.ts', import.meta.url).href)};
const before = process.stdin.listenerCount('data');
const interaction = createTerminalInteraction();
const during = process.stdin.listenerCount('data');
const rawDuring = process.stdin.isRaw;
const pending = interaction.prompt({ type: 'secret', message: 'pending' }).then(
  () => 'resolved',
  (error) => (error instanceof Error ? error.name : String(error)),
);
interaction.close();
interaction.close();
const after = process.stdin.listenerCount('data');
const rawAfter = process.stdin.isRaw;
const error = await pending;
process.stdout.write('RESULT ' + JSON.stringify({ before, during, after, rawDuring, rawAfter, error }) + '\\n');
`,
  );
  const screen = pty(t, h.env, `"$NODE" ${JSON.stringify(script)}`);
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  const match = screen.text().match(/RESULT (\{.*\})/);
  assert.ok(match, screen.text());
  assert.deepEqual(JSON.parse(match[1]), {
    before: 0,
    during: 1,
    after: 0,
    rawDuring: true,
    rawAfter: false,
    error: 'AbortError',
  });
});

test('PTY login and logout work for an extension provider', async (t) => {
  const h = home(t);
  const screen = pty(t, h.env, sttyLogin('login inferhub --api-key'));
  await until(() => screen.text().includes('Enter InferHub API key: '));
  screen.write('fake-inferhub-key\r');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  let stored = readAuth(h.env);
  assert.deepEqual(stored.inferhub, { type: 'api_key', key: 'fake-inferhub-key' });

  const logout = pty(t, h.env, sttyLogin('logout inferhub'));
  const loggedOut = await logout.done;
  assert.equal(loggedOut.code, 0, logout.text());
  stored = readAuth(h.env);
  assert.equal(stored.inferhub, undefined);
});

test('an unrelated broken extension does not block built-in login', async (t) => {
  const h = setup(t, [fakeProvider('built-in', { apiKey: apiKeyAuth() })]);
  h.extension('broken.mjs', 'throw new Error("broken extension");');
  const run = scriptedInteraction(['built-in-key']);
  await freshLogin('built-in', run.interaction, { apiKey: true });
  const stored = readAuth(h.env);
  assert.deepEqual(stored['built-in'], { type: 'api_key', key: 'built-in-key' });
});

test('providers API and CLI list configured auth without refreshing tokens or leaking secrets', async (t) => {
  function refresh(): never {
    throw new Error('OAuth refresh must not run for provider status');
  }
  const oauth: OAuthAuth = {
    ...oauthAuth(),
    name: 'Failing refresh OAuth',
    refresh,
  };
  function envKeyAuth(envVar: string): ApiKeyAuth {
    return {
      ...apiKeyAuth(),
      resolve: async ({ ctx, credential, signal }) => {
        signal?.throwIfAborted();
        if (credential?.key)
          return { auth: { apiKey: credential.key }, source: 'stored credential' };
        const value = await ctx.env(envVar);
        return value ? { auth: { apiKey: value }, source: envVar } : undefined;
      },
    };
  }
  const providers = [
    fakeProvider('plain', { apiKey: envKeyAuth('UNSET_TEST_KEY') }),
    fakeProvider('oauth-stored', { oauth }),
    fakeProvider('api-stored', { apiKey: envKeyAuth('TEST_API_KEY') }),
    fakeProvider('api-env', { apiKey: envKeyAuth('TEST_API_KEY') }),
  ];
  const auth = JSON.stringify({
    'oauth-stored': {
      type: 'oauth',
      access: 'SECRET-OAUTH-ACCESS',
      refresh: 'SECRET-OAUTH-REFRESH',
      expires: Date.now() - 60_000,
    },
    'api-stored': { type: 'api_key', key: 'SECRET-API-KEY' },
  });
  const expected = [
    { provider: 'api-env', type: 'api_key', source: 'TEST_API_KEY' },
    { provider: 'api-stored', type: 'api_key', source: 'stored credential' },
    { provider: 'oauth-stored', type: 'oauth', source: 'OAuth' },
    { provider: 'plain' },
  ];

  const { env } = setup(t, providers);
  env.TEST_API_KEY = 'SECRET-ENV-KEY';
  writeAuth(env, auth);
  const result = await slopq.providers();
  const ids = new Set(expected.map(({ provider }) => provider));
  assert.deepEqual(
    result.map(({ provider }) => provider),
    result.map(({ provider }) => provider).toSorted(),
  );
  assert.deepEqual(
    result.filter(({ provider }) => ids.has(provider)),
    expected,
  );
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.equal(readFileSync(authPath(env), 'utf8'), auth);

  const h = home(t);
  h.env.TEST_API_KEY = 'SECRET-ENV-KEY';
  const fixture = new URL('./support/auth-fixture.ts', import.meta.url).href;
  const models = new URL('../packages/cli/src/models.ts', import.meta.url).href;
  h.preload(`import { builtins } from ${JSON.stringify(models)};
    import { fakeProvider } from ${JSON.stringify(fixture)};
    const oauth = { name: 'Failing refresh OAuth', async login() { throw new Error('unused'); },
      async refresh() { throw new Error('OAuth refresh must not run for provider status'); },
      async toAuth() { throw new Error('OAuth auth derivation must not run for provider status'); } };
    const apiKey = (envVar) => ({ name: 'Test API key', async login() { throw new Error('unused'); },
      async resolve({ ctx, credential, signal }) {
        signal?.throwIfAborted();
        if (credential?.key) return { auth: { apiKey: credential.key }, source: 'stored credential' };
        const value = await ctx.env(envVar);
        return value ? { auth: { apiKey: value }, source: envVar } : undefined;
      } });
    builtins.providers = () => [
      fakeProvider('plain', { apiKey: apiKey('UNSET_TEST_KEY') }),
      fakeProvider('oauth-stored', { oauth }),
      fakeProvider('api-stored', { apiKey: apiKey('TEST_API_KEY') }),
      fakeProvider('api-env', { apiKey: apiKey('TEST_API_KEY') }),
    ];`);
  writeAuth(h.env, auth);
  const output = h.ok(['providers']);
  const lines = output.trimEnd().split('\n');
  assert.deepEqual(
    lines.map((line) => line.split('\t')[0]),
    lines.map((line) => line.split('\t')[0]).toSorted(),
  );
  assert.deepEqual(
    lines.filter((line) => ids.has(line.split('\t')[0])),
    [
      'api-env\tapi_key\tTEST_API_KEY',
      'api-stored\tapi_key\tstored credential',
      'oauth-stored\toauth\tOAuth',
      'plain\tnot configured',
    ],
  );
  assert.doesNotMatch(output, /SECRET/);
  assert.equal(readFileSync(authPath(h.env), 'utf8'), auth);
});

test('providers CLI aligns columns in a PTY without tabs or secrets', async (t) => {
  const h = setupCli(t);
  const fixture = new URL('./support/auth-fixture.ts', import.meta.url).href;
  const models = new URL('../packages/cli/src/models.ts', import.meta.url).href;
  h.preload(`import { builtins } from ${JSON.stringify(models)};
    import { fakeProvider } from ${JSON.stringify(fixture)};
    const oauth = { name: 'TTY OAuth', async login() { throw new Error('unused'); },
      async refresh() { throw new Error('unused'); },
      async toAuth() { return { apiKey: 'token' }; } };
    const apiKey = { name: 'TTY API key', async login() { throw new Error('unused'); },
      async resolve({ credential }) {
        return credential?.key
          ? { auth: { apiKey: credential.key }, source: 'stored credential' }
          : undefined;
      } };
    const none = { name: 'None', async login() { throw new Error('unused'); },
      async resolve() { return undefined; } };
    builtins.providers = () => [
      fakeProvider('tty-configured-key', { apiKey }),
      fakeProvider('tty-configured-oauth', { oauth }),
      fakeProvider('tty-unconfigured', { apiKey: none }),
    ];`);
  writeAuth(
    h.env,
    JSON.stringify({
      'tty-configured-key': { type: 'api_key', key: 'SECRET-API-KEY' },
      'tty-configured-oauth': {
        type: 'oauth',
        access: 'SECRET-OAUTH-ACCESS',
        refresh: 'SECRET-OAUTH-REFRESH',
        expires: Date.now() + 3_600_000,
      },
    }),
  );
  const screen = pty(t, h.env, 'exec "$NODE" "$BIN" providers');
  const result = await screen.done;
  assert.equal(result.code, 0, screen.text());
  const output = screen.text().replace(/\r/g, '');
  assert.ok(!output.includes('\t'), output);
  assert.doesNotMatch(output, /SECRET/);

  const lines = output.trimEnd().split('\n');
  assert.match(lines[0], /^provider\s+auth\s+source$/);
  const ttyIds = lines
    .map((line) => /^(tty-\S+) /.exec(line)?.[1])
    .filter((id): id is string => id !== undefined);
  assert.deepEqual(ttyIds, ['tty-configured-key', 'tty-configured-oauth', 'tty-unconfigured']);

  const expected = [
    ['tty-configured-key', 'api_key', 'stored credential'],
    ['tty-configured-oauth', 'oauth', 'OAuth'],
    ['tty-unconfigured', 'not configured', undefined],
  ] as const;
  const authColumns = expected.map(([provider, auth, source]) => {
    const line = lines.find((line) => line.startsWith(`${provider} `));
    assert.ok(line, provider);
    const pattern = new RegExp(`^${provider} {2,}${auth}${source ? ` {2,}${source}` : ''}$`);
    assert.match(line, pattern);
    return line.indexOf(auth, provider.length);
  });
  assert.equal(new Set(authColumns).size, 1, `auth columns: ${authColumns}`);
});
