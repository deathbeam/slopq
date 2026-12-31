import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { request, startGui } from '../../../../test/support/gui.ts';
import { localHome, writeAgent } from '../../../../test/support/home.ts';

interface CompletionResponse {
  items?: { value: string; label: string; description?: string }[];
  prefix?: string;
}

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

function complete(gui: Awaited<ReturnType<typeof startGui>>, id: string, text: string) {
  return postGui(gui, '/api/complete', { id, text });
}

test('completion returns options, values, sources and no items for missing answers', async (t) => {
  const h = localHome(t);
  h.fake();
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(cwd, 'alpha'));
  mkdirSync(join(cwd, 'dir with space'));
  writeAgent(cwd, 'custom', '---\ndescription: Custom agent description\n---\nCustom.');
  h.extension(
    'pick.mjs',
    `import { withCompletion } from '@slopq/cli';
     export default api => {
       api.registerCommand('pick', (command, ctx) => {
         command.description('Pick values')
           .addOption(command.createOption('--choice <value>', 'choose value').choices(['one', 'two']))
           .addOption(command.createOption('--visible <value>', 'visible option'))
           .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => [
             { value: 'alpha', description: 'Alpha value' },
             { value: 'with space', description: 'Spaced value' },
           ]))
           .action(() => ctx.print('picked'));
       });
       api.registerCommand('boom', command => {
         command.description('Throwing completion').addArgument(
           withCompletion(command.createArgument('[value]', 'value'), () => {
             throw new Error('boom');
           }),
         );
       });
     };`,
  );
  const first = h
    .ok(['new', '--model', 'faux/faux-1', '--cwd', cwd, '--title', 'First session'])
    .trim();
  const worker = h.ok(['new', '--model', 'faux/faux-1', '--title', 'Worker session']).trim();
  h.setParent(worker, first);
  h.markUsed(first);
  h.markUsed(worker);
  const gui = await startGui(t, h.env, [first]);
  try {
    const options = await complete(gui, first, '/set --');
    assert.equal(options.status, 200);
    const optionValues = (JSON.parse(options.body) as CompletionResponse).items?.map(
      (item) => item.value,
    );
    assert.ok(optionValues?.includes('--title'));
    assert.ok(optionValues?.includes('--model'));
    assert.ok(optionValues?.includes('--agent'));
    assert.ok(optionValues?.includes('--help'));

    const models = await complete(gui, first, '/new --model fau');
    assert.equal(models.status, 200);
    const modelBody = JSON.parse(models.body) as CompletionResponse;
    assert.equal(modelBody.prefix, 'fau');
    assert.ok(modelBody.items?.some((item) => item.value === 'faux/faux-1'));

    const agents = await complete(gui, first, '/new --agent cust');
    assert.equal(agents.status, 200);
    assert.deepEqual(JSON.parse(agents.body), {
      items: [{ value: 'custom', label: 'custom', description: 'Custom agent description' }],
      prefix: 'cust',
    });

    const sessions = await complete(gui, first, '/attach ');
    assert.equal(sessions.status, 200);
    assert.deepEqual(
      (JSON.parse(sessions.body) as CompletionResponse).items?.map((item) => item.value),
      [first, worker],
    );
    assert.ok(
      (JSON.parse(sessions.body) as CompletionResponse).items?.some(
        (item) => item.description === 'Worker session',
      ),
    );

    const attached = await complete(gui, first, '/clear ');
    assert.equal(attached.status, 200);
    assert.deepEqual(
      (JSON.parse(attached.body) as CompletionResponse).items?.map((item) => item.value),
      [first, worker],
    );

    const help = await complete(gui, first, '/help ');
    assert.equal(help.status, 200);
    const helpValues = (JSON.parse(help.body) as CompletionResponse).items?.map(
      (item) => item.value,
    );
    assert.ok(helpValues?.includes('attach'));
    assert.ok(helpValues?.includes('help'));
    assert.ok(helpValues?.includes('pick'));

    const directory = await complete(gui, first, '/new --cwd al');
    assert.equal(directory.status, 200);
    assert.deepEqual(JSON.parse(directory.body), {
      items: [{ value: 'alpha/', label: 'alpha/' }],
      prefix: 'al',
    });
    const quotedDirectory = await complete(gui, first, '/new --cwd "dir');
    assert.equal(quotedDirectory.status, 200);
    assert.deepEqual(JSON.parse(quotedDirectory.body), {
      items: [{ value: '"dir with space/"', label: 'dir with space/' }],
      prefix: '"dir',
    });

    const custom = await complete(gui, first, '/pick ');
    assert.equal(custom.status, 200);
    assert.deepEqual(JSON.parse(custom.body), {
      items: [
        { value: 'alpha', label: 'alpha', description: 'Alpha value' },
        { value: 'with space', label: 'with space', description: 'Spaced value' },
      ],
      prefix: '',
    });
    const quoted = await complete(gui, first, '/pick "al');
    assert.equal(quoted.status, 200);
    assert.deepEqual(JSON.parse(quoted.body), {
      items: [{ value: 'alpha', label: 'alpha', description: 'Alpha value' }],
      prefix: '"al',
    });
    const choices = await complete(gui, first, '/pick --choice t');
    assert.equal(choices.status, 200);
    assert.deepEqual(JSON.parse(choices.body), {
      items: [{ value: 'two', label: 'two' }],
      prefix: 't',
    });
    const optionNames = await complete(gui, first, '/pick --v');
    assert.equal(optionNames.status, 200);
    assert.deepEqual(JSON.parse(optionNames.body), {
      items: [{ value: '--visible', label: '--visible', description: 'visible option' }],
      prefix: '--v',
    });

    const unknownCommand = await complete(gui, first, '/missing value');
    assert.equal(unknownCommand.status, 200);
    assert.deepEqual(JSON.parse(unknownCommand.body), {});
    const unknownText = await complete(gui, first, 'plain text');
    assert.equal(unknownText.status, 200);
    assert.deepEqual(JSON.parse(unknownText.body), {});
    const throwing = await complete(gui, first, '/boom ');
    assert.equal(throwing.status, 200);
    assert.deepEqual(JSON.parse(throwing.body), {});

    const unknownSession = await complete(gui, 'missing', '/set --');
    assert.equal(unknownSession.status, 400);
    assert.ok(JSON.parse(unknownSession.body).error);

    const tooLong = await complete(gui, first, `/pick ${'a'.repeat(8200)}`);
    assert.equal(tooLong.status, 400);
    assert.match(JSON.parse(tooLong.body).error, /too long/i);
    const missingText = await postGui(gui, '/api/complete', { id: first });
    assert.equal(missingText.status, 400);

    const unauthorized = await request(gui.port, '/api/complete', {
      method: 'POST',
      headers: { origin: gui.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ id: first, text: '/set --' }),
    });
    assert.equal(unauthorized.status, 401);
  } finally {
    await gui.stop();
  }
});

test('completion rebuilds its context when the session changes', async (t) => {
  const h = localHome(t);
  h.fake();
  const cwd = join(h.env.HOME, 'project');
  mkdirSync(cwd, { recursive: true });
  writeAgent(cwd, 'other', '---\nname: other\ndescription: Other agent\n---\nOther.');
  h.extension(
    'session-agent.mjs',
    `import { withCompletion } from '@slopq/cli';
     export default api => api.registerCommand('who', (command, ctx) => {
       command.description('Read the session agent')
         .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => [
           { value: ctx.session.agent, description: 'Session agent' },
         ]))
         .action(() => {});
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    const before = await complete(gui, id, '/who ');
    assert.equal(before.status, 200);
    assert.equal((JSON.parse(before.body) as CompletionResponse).items?.[0]?.value, 'default');
    const edited = await postGui(gui, '/api/command', {
      id,
      command: '/set --agent other',
    });
    assert.equal(edited.status, 200);
    assert.equal(JSON.parse(edited.body).error, undefined);
    const after = await complete(gui, id, '/who ');
    assert.equal(after.status, 200);
    assert.deepEqual(JSON.parse(after.body), {
      items: [{ value: 'other', label: 'other', description: 'Session agent' }],
      prefix: '',
    });
  } finally {
    await gui.stop();
  }
});

test('completion caches custom functions until a command settles', async (t) => {
  const h = localHome(t);
  h.fake();
  const log = join(h.env.HOME, 'completion-calls');
  h.env.COMPLETION_CALLS = log;
  h.extension(
    'cache.mjs',
    `import { appendFileSync } from 'node:fs';
     import { withCompletion } from '@slopq/cli';
     export default api => api.registerCommand('cached', (command, ctx) => {
       command.description('Cached completion')
         .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => {
           appendFileSync(process.env.COMPLETION_CALLS, 'called\\n');
           return [{ value: 'alpha', description: 'Alpha value' }];
         }))
         .action(() => ctx.print('ran'));
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    function calls() {
      return readFileSync(log, 'utf8').trim().split('\n');
    }
    const expected = [{ value: 'alpha', label: 'alpha', description: 'Alpha value' }];
    async function completion() {
      const response = await complete(gui, id, '/cached ');
      assert.equal(response.status, 200);
      assert.deepEqual((JSON.parse(response.body) as CompletionResponse).items, expected);
    }
    await completion();
    utimesSync(h.path(id, 'events.jsonl'), new Date(), new Date(Date.now() + 60_000));
    await completion();
    assert.equal(calls().length, 1);
    const beforeCommand = calls().length;
    const command = await postGui(gui, '/api/command', { id, command: '/cached alpha' });
    assert.equal(command.status, 200);
    assert.equal(JSON.parse(command.body).output, 'ran');
    await completion();
    assert.ok(calls().length > beforeCommand);
    const sent = await postGui(gui, '/api/send', { id, text: 'hello' });
    assert.equal(sent.status, 200);
    await completion();
  } finally {
    await gui.stop();
  }
});
