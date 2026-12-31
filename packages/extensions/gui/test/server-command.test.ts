import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openStream, request, startGui } from '../../../../test/support/gui.ts';
import { holdRunnerLock, localHome, until, writeAgent } from '../../../../test/support/home.ts';

function postGui(gui: Awaited<ReturnType<typeof startGui>>, path: string, body: unknown) {
  return request(gui.port, path, {
    method: 'POST',
    headers: {
      'x-slopq-token': gui.token,
      origin: gui.origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function getGui(gui: Awaited<ReturnType<typeof startGui>>, path: string) {
  return request(gui.port, path, { headers: { 'x-slopq-token': gui.token } });
}

test('agents, models and new session resolve shell paths and reject bad folders', async (t) => {
  const h = localHome(t);
  h.fake();
  h.env.SLOPQ_EMPTY_DIR = '';
  writeAgent(
    h.env.HOME,
    'home-agent',
    '---\nname: home-agent\nmodel: faux/faux-1\n---\nHome agent.',
  );
  const workspace = join(h.env.HOME, 'projects');
  const nested = join(workspace, 'sub');
  mkdirSync(nested, { recursive: true });
  writeAgent(nested, 'local-agent', '---\nname: local-agent\nmodel: faux/faux-2\n---\nLocal.');
  writeFileSync(join(workspace, 'file.txt'), 'file');
  const gui = await startGui(t, h.env);
  try {
    async function agentsFor(cwd: string) {
      return getGui(gui, `/api/agents?cwd=${encodeURIComponent(cwd)}`);
    }
    for (const cwd of ['~', '~/projects/sub', '$HOME/projects/sub', '${HOME}/projects/sub']) {
      const response = await agentsFor(cwd);
      assert.equal(response.status, 200, cwd);
      const agents = JSON.parse(response.body) as { id: string; model?: string }[];
      assert.ok(
        agents.some((agent) => agent.id === (cwd === '~' ? 'home-agent' : 'local-agent')),
        cwd,
      );
      if (cwd === '~') {
        const home = agents.find((agent) => agent.id === 'home-agent');
        assert.equal(home?.model, 'faux/faux-1');
      }
    }

    const missingPath = join(h.env.HOME, 'missing');
    const missing = await agentsFor(missingPath);
    assert.equal(missing.status, 400);
    assert.equal(JSON.parse(missing.body).error, `Folder not found: ${missingPath}`);
    const tildeMissing = await agentsFor('~/missing');
    assert.equal(tildeMissing.status, 400);
    assert.equal(JSON.parse(tildeMissing.body).error, 'Folder not found: ~/missing');
    const unset = await agentsFor('$SLOPQ_UNSET_DIR/projects');
    assert.equal(unset.status, 400);
    assert.match(JSON.parse(unset.body).error, /SLOPQ_UNSET_DIR/);
    const empty = await agentsFor('$SLOPQ_EMPTY_DIR/projects');
    assert.equal(empty.status, 400);
    assert.match(JSON.parse(empty.body).error, /SLOPQ_EMPTY_DIR/);
    const emptyName = await agentsFor('${}');
    assert.equal(emptyName.status, 400);
    assert.equal(
      JSON.parse(emptyName.body).error,
      'Invalid environment variable in folder path: ${}',
    );
    const unclosed = await agentsFor('${HOME/projects');
    assert.equal(unclosed.status, 400);
    assert.match(JSON.parse(unclosed.body).error, /Unclosed/i);
    async function assertCannotOpen(cwd: string, expanded: string, code: string) {
      const response = await agentsFor(cwd);
      assert.equal(response.status, 400, cwd);
      assert.equal(JSON.parse(response.body).error, `Cannot open folder: ${cwd}`, cwd);
      assert.ok(!response.body.includes(expanded), cwd);
      assert.ok(!response.body.includes(code), cwd);
    }
    const longName = 'a'.repeat(300);
    await assertCannotOpen('$HOME/projects/file.txt', join(workspace, 'file.txt'), 'ENOTDIR');
    await assertCannotOpen(`$HOME/projects/${longName}`, join(workspace, longName), 'ENAMETOOLONG');
    if (process.getuid?.() !== 0) {
      const denied = join(workspace, 'denied');
      mkdirSync(join(denied, 'inside'), { recursive: true });
      chmodSync(denied, 0o000);
      try {
        await assertCannotOpen('$HOME/projects/denied/inside', join(denied, 'inside'), 'EACCES');
      } finally {
        chmodSync(denied, 0o700);
      }
    }

    const models = await getGui(gui, '/api/models');
    assert.equal(models.status, 200);
    const list = JSON.parse(models.body) as string[];
    assert.ok(Array.isArray(list));
    assert.ok(list.includes('faux/faux-1'));
    assert.deepEqual(list, [...list].sort());

    const dirs = await getGui(gui, '/api/dirs?path=%7E');
    assert.equal(dirs.status, 404);

    for (const path of ['/api/agents', '/api/models']) {
      assert.equal((await request(gui.port, path)).status, 401, path);
      assert.equal(
        (
          await request(gui.port, path, {
            headers: { host: 'evil.example', 'x-slopq-token': gui.token },
          })
        ).status,
        403,
        path,
      );
    }
    assert.equal((await postGui(gui, '/api/agents', {})).status, 405);
    assert.equal(gui.child.exitCode, null);
  } finally {
    await gui.stop();
  }
});

test('slash commands use attached hints before any session exists', async (t) => {
  const h = localHome(t);
  h.fake();
  const gui = await startGui(t, h.env);
  try {
    const config = await getGui(gui, '/api/config');
    assert.equal(config.status, 200);
    const commands = JSON.parse(config.body).commands as { name: string; usage: string }[];
    assert.equal(
      commands.find((command) => command.name === 'result')?.usage,
      '/result [options] [id]',
    );
    assert.equal(commands.find((command) => command.name === 'fork')?.usage, '/fork [id]');
    assert.equal(commands.find((command) => command.name === 'clear')?.usage, '/clear [id]');
    assert.equal(commands.find((command) => command.name === 'rm')?.usage, '/rm [id...]');
    assert.equal(commands.find((command) => command.name === 'cancel')?.usage, '/cancel [id]');
    assert.equal(commands.find((command) => command.name === 'compact')?.usage, '/compact [id]');
    assert.equal(commands.find((command) => command.name === 'set')?.usage, '/set [options] [id]');
  } finally {
    await gui.stop();
  }
});

test('slash rm defaults to the attached session and removes only named sessions', async (t) => {
  const h = localHome(t);
  h.fake();
  const attached = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const target = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(attached);
  h.markUsed(target);
  h.markUsed(second);
  const gui = await startGui(t, h.env, [attached]);
  const sessions = await openStream(gui.port, `/api/sessions/stream?token=${gui.token}`);
  const stream = await openStream(gui.port, `/api/stream?id=${attached}&token=${gui.token}`);
  try {
    await until(() => sessions.messages.length >= 1);
    await until(() => stream.messages.some((raw) => (raw as { type?: string }).type === 'state'));

    const help = await postGui(gui, '/api/command', { id: attached, command: '/rm --help' });
    const helpBody = JSON.parse(help.body) as { output?: string; error?: string };
    assert.equal(helpBody.error, undefined);
    assert.match(helpBody.output ?? '', /\[id\.\.\.\]/);
    assert.match(helpBody.output ?? '', /session IDs \(default: attached session\)/);

    const releaseLock = holdRunnerLock(t, h.path(attached, 'lock'));
    try {
      const busy = await postGui(gui, '/api/command', { id: attached, command: '/rm' });
      const busyBody = JSON.parse(busy.body) as { output?: string; error?: string };
      assert.match(`${busyBody.output ?? ''}${busyBody.error ?? ''}`, /session is busy/);
      assert.ok(existsSync(h.path(attached, 'meta.json')));
      assert.ok(existsSync(h.path(target, 'meta.json')));
      assert.ok(existsSync(h.path(second, 'meta.json')));
      assert.ok(!stream.events.some((event) => event.event === 'end'));
    } finally {
      releaseLock();
    }

    const named = await postGui(gui, '/api/command', {
      id: attached,
      command: `/rm ${target} ${second}`,
    });
    assert.equal(named.status, 200);
    assert.equal(JSON.parse(named.body).error, undefined);
    assert.equal(existsSync(h.path(target)), false);
    assert.equal(existsSync(h.path(second)), false);
    assert.ok(existsSync(h.path(attached, 'meta.json')));

    const removed = await postGui(gui, '/api/command', { id: attached, command: '/rm' });
    assert.equal(removed.status, 200);
    assert.equal(JSON.parse(removed.body).error, undefined);
    await until(() => stream.events.some((event) => event.event === 'end'), 5000);
    const end = stream.events.find((event) => event.event === 'end');
    assert.ok(end);
    assert.equal((JSON.parse(end.data) as { missing?: boolean }).missing, true);
    await stream.closed;
    await until(
      () =>
        sessions.messages.some((message) => {
          const update = message as { type?: string; remove?: string[] };
          return update.type === 'sessions' && update.remove?.includes(attached);
        }),
      5000,
    );
    await sleep(100);
    assert.equal(existsSync(h.path(attached)), false);
    assert.equal(existsSync(h.path(target)), false);
    assert.equal(existsSync(h.path(second)), false);
  } finally {
    stream.close();
    sessions.close();
  }
});

test('slash commands return readable output and fall back to prompts', async (t) => {
  const h = localHome(t);
  h.fake();
  h.extension(
    'gui-test-commands.mjs',
    `export default api => {
       api.registerCommand('echo', (command, ctx) => {
         command.description('Echo a value')
           .addArgument(command.createArgument('<value>', 'value'))
           .action(value => ctx.print('echo:' + value));
       });
       api.registerCommand('explode', command => {
         command.description('Always fail').action(() => { throw new Error('boom'); });
       });
       api.registerCommand('fail-open', (command, ctx) => {
         command.description('Print then fail to open').action(async () => {
           ctx.print('before open');
           await ctx.open('00000000-0000-0000-0000-000000000000');
         });
       });
       api.registerCommand('later', (command, ctx) => {
         command.description('Wait, then print')
           .argument('<label>', 'label')
           .action(async label => {
             await new Promise(resolve => setTimeout(resolve, 120));
             ctx.print('waited:' + label);
           });
       });
     };`,
  );
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  h.markUsed(second);
  const gui = await startGui(t, h.env, [first]);
  try {
    const config = await getGui(gui, '/api/config');
    assert.equal(config.status, 200);
    const commands = JSON.parse(config.body).commands as {
      name: string;
      description: string;
      usage: string;
    }[];
    assert.ok(
      commands.some((command) => command.name === 'echo' && command.description === 'Echo a value'),
    );
    assert.ok(commands.some((command) => command.name === 'help'));
    assert.ok(commands.some((command) => command.name === 'new'));
    assert.ok(commands.some((command) => command.name === 'attach'));
    assert.ok(!commands.some((command) => command.name === 'gui'));
    assert.equal(commands.find((command) => command.name === 'echo')?.usage, '/echo <value>');
    assert.equal(
      commands.find((command) => command.name === 'result')?.usage,
      '/result [options] [id]',
    );

    const builtin = await postGui(gui, '/api/command', { id: first, command: '/ls' });
    assert.equal(builtin.status, 200);
    assert.ok(JSON.parse(builtin.body).output.includes(first));
    const lsHelp = await postGui(gui, '/api/command', { id: first, command: '/ls --help' });
    assert.equal(lsHelp.status, 200);
    assert.doesNotMatch(JSON.parse(lsHelp.body).output ?? '', /--watch/);
    const newHelp = await postGui(gui, '/api/command', { id: first, command: '/new --help' });
    assert.equal(newHelp.status, 200);
    assert.doesNotMatch(JSON.parse(newHelp.body).output ?? '', /--parent/);
    const lsWatch = await postGui(gui, '/api/command', { id: first, command: '/ls --watch' });
    assert.equal(lsWatch.status, 200);
    const lsWatchBody = JSON.parse(lsWatch.body) as { output?: string; error?: string };
    assert.match(
      `${lsWatchBody.output ?? ''}${lsWatchBody.error ?? ''}`,
      /unknown option '--watch'/,
    );

    writeFileSync(
      h.path(first, 'messages.jsonl'),
      `${JSON.stringify({
        role: 'user',
        content: [{ type: 'text', text: 'GUI log output' }],
        timestamp: 1,
      })}\n`,
    );
    const logs = await postGui(gui, '/api/command', { id: first, command: '/logs' });
    assert.equal(logs.status, 200);
    const logsBody = JSON.parse(logs.body) as { output?: string; error?: string };
    assert.equal(logsBody.error, undefined);
    assert.match(logsBody.output ?? '', /\[user\][\s\S]*GUI log output/);

    const edited = await postGui(gui, '/api/command', {
      id: first,
      command: '/set --title "GUI title"',
    });
    assert.equal(edited.status, 200);
    assert.equal(JSON.parse(readFileSync(h.path(first, 'meta.json'), 'utf8')).title, 'GUI title');

    const extension = await postGui(gui, '/api/command', { id: first, command: '/echo hello' });
    assert.equal(extension.status, 200);
    assert.equal(JSON.parse(extension.body).output, 'echo:hello');

    const help = await postGui(gui, '/api/command', { id: first, command: '/help' });
    assert.equal(help.status, 200);
    const helpOutput = JSON.parse(help.body).output as string;
    assert.match(helpOutput, /\/echo/);
    assert.match(helpOutput, /\/new/);
    assert.doesNotMatch(helpOutput, /\/gui/);
    const helpOne = await postGui(gui, '/api/command', { id: first, command: '/help echo' });
    assert.equal(helpOne.status, 200);
    assert.match(JSON.parse(helpOne.body).output ?? '', /Echo a value/);
    const helpUnknown = await postGui(gui, '/api/command', { id: first, command: '/help missing' });
    assert.equal(helpUnknown.status, 200);
    assert.equal(JSON.parse(helpUnknown.body).error, "Unknown command 'missing'");

    const usage = await postGui(gui, '/api/command', { id: first, command: '/echo' });
    assert.equal(usage.status, 200);
    const usageBody = JSON.parse(usage.body) as { output?: string; error?: string };
    assert.match(
      `${usageBody.output ?? ''}${usageBody.error ?? ''}`,
      /missing required argument|required argument/i,
    );

    const thrown = await postGui(gui, '/api/command', { id: first, command: '/explode' });
    assert.equal(thrown.status, 200);
    const thrownBody = JSON.parse(thrown.body) as { error?: string };
    assert.match(thrownBody.error ?? '', /boom/);

    const quote = await postGui(gui, '/api/command', { id: first, command: '/echo "broken' });
    assert.equal(quote.status, 200);
    assert.equal(JSON.parse(quote.body).error, 'Unmatched quote');

    const login = await postGui(gui, '/api/command', { id: first, command: '/login faux' });
    assert.equal(login.status, 200);
    assert.match(JSON.parse(login.body).error, /slopq login faux/);

    const slashPath = await postGui(gui, '/api/command', { id: first, command: '/tmp/notes.txt' });
    assert.equal(slashPath.status, 200);
    assert.equal(JSON.parse(slashPath.body).sent, true);
    await until(() => h.pending(first).length === 1);
    const queued = readFileSync(h.path(first, `inbox/${h.pending(first)[0]}`), 'utf8');
    assert.equal(JSON.parse(queued).text, '/tmp/notes.txt');
    assert.equal(h.pending(first).length, 1);
    const longPrompt = `/${'x'.repeat(8200)}`;
    const longSent = await postGui(gui, '/api/command', { id: first, command: longPrompt });
    assert.equal(longSent.status, 200);
    assert.equal(JSON.parse(longSent.body).sent, true);
    await until(() => h.pending(first).length === 2);
    assert.ok(
      h
        .pending(first)
        .some(
          (file) =>
            (JSON.parse(readFileSync(h.path(first, `inbox/${file}`), 'utf8')) as { text: string })
              .text === longPrompt,
        ),
    );

    const attach = await postGui(gui, '/api/command', { id: first, command: `/attach ${second}` });
    assert.equal(attach.status, 200);
    assert.equal(JSON.parse(attach.body).sessionId, second);
    assert.equal(JSON.parse(attach.body).row.id, second);

    const badAttach = await postGui(gui, '/api/command', {
      id: first,
      command: '/attach 00000000-0000-0000-0000-000000000000',
    });
    assert.equal(badAttach.status, 200);
    const badAttachBody = JSON.parse(badAttach.body) as {
      output?: string;
      error?: string;
      sessionId?: string;
    };
    assert.equal(badAttachBody.output ?? '', '');
    assert.match(badAttachBody.error ?? '', /Unknown session/);
    assert.equal(badAttachBody.sessionId, undefined);

    const failedOpen = await postGui(gui, '/api/command', { id: first, command: '/fail-open' });
    assert.equal(failedOpen.status, 200);
    const failedOpenBody = JSON.parse(failedOpen.body) as { output?: string; error?: string };
    assert.equal(failedOpenBody.output, 'before open');
    assert.match(failedOpenBody.error ?? '', /Unknown session/);

    const created = await postGui(gui, '/api/command', { id: first, command: '/new' });
    assert.equal(created.status, 200);
    const createdBody = JSON.parse(created.body) as { sessionId?: string; row?: { id: string } };
    assert.ok(
      createdBody.sessionId && createdBody.sessionId !== first && createdBody.sessionId !== second,
    );
    assert.ok(existsSync(h.path(createdBody.sessionId, 'meta.json')));
    assert.equal(createdBody.row?.id, createdBody.sessionId);

    const forked = await postGui(gui, '/api/command', { id: second, command: '/fork' });
    assert.equal(forked.status, 200);
    const forkedBody = JSON.parse(forked.body) as {
      error?: string;
      sessionId?: string;
      row?: { id: string };
    };
    assert.equal(forkedBody.error, undefined);
    assert.ok(
      forkedBody.sessionId &&
        forkedBody.sessionId !== first &&
        forkedBody.sessionId !== second &&
        forkedBody.sessionId !== createdBody.sessionId,
    );
    assert.ok(existsSync(h.path(forkedBody.sessionId, 'meta.json')));
    assert.equal(forkedBody.row?.id, forkedBody.sessionId);

    const results = await Promise.all([
      postGui(gui, '/api/command', { id: first, command: '/later one' }),
      postGui(gui, '/api/command', { id: second, command: '/later two' }),
    ]);
    assert.deepEqual(results.map((result) => JSON.parse(result.body).output).sort(), [
      'waited:one',
      'waited:two',
    ]);

    const badSession = await postGui(gui, '/api/command', { id: 'missing', command: '/ls' });
    assert.equal(badSession.status, 400);
    assert.equal((await postGui(gui, '/api/command', { id: first, command: 'ls' })).status, 400);
    const tooLong = await postGui(gui, '/api/command', {
      id: first,
      command: `/echo ${'a'.repeat(8200)}`,
    });
    assert.equal(tooLong.status, 400);
    assert.match(JSON.parse(tooLong.body).error, /too long/i);
    assert.equal((await postGui(gui, '/api/command', { id: first })).status, 400);
  } finally {
    await gui.stop();
  }
});

test('slash command result --json returns one JSON object with the run usage', async (t) => {
  const h = localHome(t);
  h.fake();
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  h.ok(['send', id, 'hello']);
  await h.idle(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    const response = await postGui(gui, '/api/command', { id, command: '/result --json' });
    assert.equal(response.status, 200);
    const body = JSON.parse(response.body) as { output?: string; error?: string };
    assert.equal(body.error, undefined);
    const result = JSON.parse(body.output ?? '') as {
      id: string;
      text: string;
      stopReason: string;
      model: string;
      usage: { totalTokens: number; cost: { total: number } };
    };
    assert.equal(result.id, id);
    assert.equal(result.text, 'hello');
    assert.equal(result.stopReason, 'stop');
    assert.equal(result.model, 'faux/faux-1');
    assert.equal(typeof result.usage.totalTokens, 'number');
    assert.equal(typeof result.usage.cost.total, 'number');
    const plain = await postGui(gui, '/api/command', { id, command: '/result' });
    assert.equal(JSON.parse(plain.body).output, 'hello');
  } finally {
    await gui.stop();
  }
});

test('a command opens the session it announces, whatever its name and output', async (t) => {
  const h = localHome(t);
  h.fake();
  h.extension(
    'gui-open-session.mjs',
    `export default api => api.registerCommand('spawn-anything', (command, ctx) => {
       command.description('Create and open a session').action(async () => {
         ctx.print('Starting');
         const id = await ctx.slopq.new({ cwd: ctx.cwd, model: 'faux/faux-1' });
         ctx.print('Created ' + id);
         ctx.print('Done');
         await ctx.open(id);
       });
     });`,
  );
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  const gui = await startGui(t, h.env, [first]);
  try {
    const response = await postGui(gui, '/api/command', { id: first, command: '/spawn-anything' });
    assert.equal(response.status, 200);
    const body = JSON.parse(response.body) as {
      output?: string;
      error?: string;
      sessionId?: string;
      row?: { id: string };
    };
    assert.equal(body.error, undefined);
    assert.match(body.output ?? '', /Starting/);
    assert.match(body.output ?? '', /Done/);
    assert.ok(body.sessionId && body.sessionId !== first);
    assert.ok(existsSync(h.path(body.sessionId, 'meta.json')));
    assert.equal(body.row?.id, body.sessionId);
  } finally {
    await gui.stop();
  }
});

test('overlapping commands on one session keep their own opened session', async (t) => {
  const h = localHome(t);
  h.fake();
  const started = join(h.env.HOME, 'slow-started');
  const release = join(h.env.HOME, 'slow-release');
  h.env.SLOW_STARTED = started;
  h.env.SLOW_RELEASE = release;
  h.extension(
    'gui-overlap.mjs',
    `import { existsSync, writeFileSync } from 'node:fs';
     export default api => {
       api.registerCommand('slow', command => {
         command.description('Wait for release').action(async () => {
           writeFileSync(process.env.SLOW_STARTED, '');
           while (!existsSync(process.env.SLOW_RELEASE))
             await new Promise(resolve => setTimeout(resolve, 10));
         });
       });
       api.registerCommand('spawn', (command, ctx) => {
         command.description('Create and open').action(async () => {
           const id = await ctx.slopq.new({ cwd: ctx.cwd, model: 'faux/faux-1' });
           await ctx.open(id);
         });
       });
     };`,
  );
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  const gui = await startGui(t, h.env, [first]);
  try {
    const slow = postGui(gui, '/api/command', { id: first, command: '/slow' });
    await until(() => existsSync(started));
    const opened = await postGui(gui, '/api/command', { id: first, command: '/spawn' });
    writeFileSync(release, '');
    const slowResponse = await slow;
    assert.equal(slowResponse.status, 200);
    const slowBody = JSON.parse(slowResponse.body) as { sessionId?: string; row?: unknown };
    assert.equal(slowBody.sessionId, undefined);
    assert.equal(slowBody.row, undefined);
    assert.equal(opened.status, 200);
    const openedBody = JSON.parse(opened.body) as { sessionId?: string; row?: { id: string } };
    assert.ok(openedBody.sessionId && openedBody.sessionId !== first);
    assert.equal(openedBody.row?.id, openedBody.sessionId);
  } finally {
    await gui.stop();
  }
});

test('install and uninstall show npm output in the GUI', async (t) => {
  const h = localHome(t);
  h.fake();
  const binDir = join(h.env.HOME, 'bin');
  mkdirSync(binDir, { recursive: true });
  const npm = join(binDir, 'npm');
  writeFileSync(npm, '#!/bin/sh\necho npm-ok\n', { mode: 0o755 });
  h.env.PATH = `${binDir}:${h.env.PATH}`;
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    for (const command of ['/install demo', '/uninstall demo']) {
      const response = await postGui(gui, '/api/command', { id, command });
      assert.equal(response.status, 200);
      const body = JSON.parse(response.body) as { output?: string; error?: string };
      assert.equal(body.error, undefined);
      assert.match(body.output ?? '', /npm-ok/);
    }
  } finally {
    await gui.stop();
  }
});

test('server shutdown aborts a running slash command', async (t) => {
  const h = localHome(t);
  h.fake();
  const marker = join(h.env.HOME, 'wait-marker');
  h.extension(
    'gui-wait-command.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => api.registerCommand('hang', (command, ctx) => {
       command.description('Hang until aborted').action(async () => {
         writeFileSync(${JSON.stringify(`${marker}-started`)}, 'started');
         await new Promise((resolve, reject) => {
           ctx.signal.addEventListener('abort', () => {
             writeFileSync(${JSON.stringify(`${marker}-aborted`)}, 'aborted');
             reject(new Error('aborted by shutdown'));
           }, { once: true });
         });
       });
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  const pending = postGui(gui, '/api/command', { id, command: '/hang' }).catch(() => undefined);
  await until(() => existsSync(`${marker}-started`));
  const code = await gui.stop();
  assert.equal(code, 0);
  await Promise.race([pending, sleep(5000)]);
  assert.ok(existsSync(`${marker}-aborted`));
});

test('server shutdown exits when a slash command never settles', async (t) => {
  const h = localHome(t);
  h.fake();
  const marker = join(h.env.HOME, 'stuck-marker');
  h.extension(
    'gui-stuck-command.mjs',
    `import { writeFileSync } from 'node:fs';
     export default api => api.registerCommand('stuck', command => {
       command.description('Never settle').action(() => {
         writeFileSync(${JSON.stringify(marker)}, 'started');
         return new Promise(() => {});
       });
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  const pending = postGui(gui, '/api/command', { id, command: '/stuck' }).catch(() => undefined);
  await until(() => existsSync(marker));
  const code = await Promise.race([gui.stop(), sleep(2000).then(() => 'timeout')]);
  assert.equal(code, 0);
  await Promise.race([pending, sleep(2000)]);
});

test('gui and /attach work without @slopq/tui installed', async (t) => {
  const h = localHome(t);
  h.fake();
  const packageRoot = join(h.env.XDG_CONFIG_HOME, 'slopq', 'packages');
  rmSync(join(packageRoot, 'node_modules', '@slopq', 'tui'), { recursive: true, force: true });
  const manifestPath = join(packageRoot, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dependencies: Record<string, string>;
  };
  delete manifest.dependencies['@slopq/tui'];
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.equal(existsSync(join(packageRoot, 'node_modules', '@slopq', 'tui')), false);
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const second = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(first);
  h.markUsed(second);
  const gui = await startGui(t, h.env);
  try {
    const config = await getGui(gui, '/api/config');
    assert.equal(config.status, 200);
    const commands = JSON.parse(config.body).commands as { name: string }[];
    assert.ok(commands.some((command) => command.name === 'attach'));
    const attach = await postGui(gui, '/api/command', {
      id: first,
      command: `/attach ${second}`,
    });
    assert.equal(attach.status, 200);
    assert.equal(JSON.parse(attach.body).sessionId, second);
  } finally {
    await gui.stop();
  }
});

test('edit in an open chat defaults to it, takes a related id and rejects unquoted words', async (t) => {
  const h = localHome(t);
  h.fake();
  const first = h.ok(['new', '--model', 'faux/faux-1']).trim();
  const child = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.setParent(child, first);
  h.markUsed(first);
  h.markUsed(child);
  const gui = await startGui(t, h.env, [first]);
  try {
    function run(command: string) {
      return postGui(gui, '/api/command', { id: first, command });
    }
    function titleOf(id: string) {
      return JSON.parse(readFileSync(h.path(id, 'meta.json'), 'utf8')).title;
    }

    let response = await run('/set --title "Open chat title"');
    assert.equal(response.status, 200);
    assert.equal(titleOf(first), 'Open chat title');
    assert.equal(titleOf(child), undefined);

    response = await run(`/set --title "Related title" ${child}`);
    assert.equal(response.status, 200);
    assert.equal(titleOf(first), 'Open chat title');
    assert.equal(titleOf(child), 'Related title');

    response = await run('/set');
    assert.equal(response.status, 200);
    assert.match(JSON.parse(response.body).error ?? '', /--title <title>/);
    assert.equal(titleOf(first), 'Open chat title');
    assert.equal(titleOf(child), 'Related title');

    response = await run('/set --title New name');
    assert.equal(response.status, 200);
    assert.match(JSON.parse(response.body).error ?? '', /Invalid session ID/);
    assert.equal(titleOf(first), 'Open chat title');
    assert.equal(titleOf(child), 'Related title');
  } finally {
    await gui.stop();
  }
});
