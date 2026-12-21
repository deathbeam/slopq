import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { createSession, loadSession, sessionConfig } from '../src/session.ts';
import { home } from './home.ts';

test('OpenCode Go sends a fresh x-opencode-session per run and reuses persistent IDs', async (t) => {
  const { env } = home(t);
  const previous = process.env;
  process.env = {
    ...env,
    SLOPQ_MODEL: 'opencode-go/deepseek-v4.1-flash',
    SLOPQ_THINKING: 'high',
    OPENCODE_API_KEY: 'dummy',
    OPENCODE_GO_API_KEY: 'dummy',
  };
  t.after(() => {
    process.env = previous;
  });

  const ids: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    ids.push(new Request(...args).headers.get('x-opencode-session'));
    return new Response(null, { status: 400 });
  });
  const { createAgent } = await import('../src/agent.ts');

  await (await createAgent(sessionConfig(), undefined)).prompt('hello');
  await (await createAgent(sessionConfig(), undefined)).prompt('hello');
  assert.ok(ids[0] && ids[1], 'expected a session header on both runs');
  assert.notEqual(ids[0], ids[1]);
  assert.ok(!existsSync(env.XDG_STATE_HOME));

  const session = createSession();
  await (await createAgent(session, undefined)).prompt('hello');
  await (await createAgent(loadSession(session.id), undefined)).prompt('again');
  assert.deepEqual(ids.slice(2), [session.id, session.id]);
});
