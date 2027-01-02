import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { postGui, startGui } from '../../../../test/support/gui.ts';
import { localHome, writeAgent } from '../../../../test/support/home.ts';

interface CompletionResponse {
  items?: { value: string; label: string; description?: string }[];
  prefix?: string;
}

function complete(gui: Awaited<ReturnType<typeof startGui>>, id: string, text: string) {
  return postGui(gui, '/api/complete', { id, text });
}

test('completion returns command items and nothing for missing answers', async (t) => {
  const h = localHome(t);
  h.fake();
  h.extension(
    'pick.mjs',
    `import { withCompletion } from '@slopq/cli';
     export default api => api.registerCommand('pick', (command, ctx) => {
       command.description('Pick values')
         .addArgument(withCompletion(command.createArgument('[value]', 'value'), () => [
           { value: 'alpha', description: 'Alpha value' },
           { value: 'with space', description: 'Spaced value' },
         ]))
         .action(() => ctx.print('picked'));
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1']).trim();
  await h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    const options = await complete(gui, id, '/set --');
    assert.equal(options.status, 200);
    const optionValues = (JSON.parse(options.body) as CompletionResponse).items?.map(
      (item) => item.value,
    );
    assert.ok(optionValues?.includes('--title'));
    assert.ok(optionValues?.includes('--model'));

    const custom = await complete(gui, id, '/pick ');
    assert.equal(custom.status, 200);
    assert.deepEqual(JSON.parse(custom.body), {
      items: [
        { value: 'alpha', label: 'alpha', description: 'Alpha value' },
        { value: 'with space', label: 'with space', description: 'Spaced value' },
      ],
      prefix: '',
    });

    const unknownCommand = await complete(gui, id, '/missing value');
    assert.equal(unknownCommand.status, 200);
    assert.deepEqual(JSON.parse(unknownCommand.body), {});

    const unknownSession = await complete(gui, 'missing', '/set --');
    assert.equal(unknownSession.status, 400);
    assert.ok(JSON.parse(unknownSession.body).error);

    const tooLong = await complete(gui, id, `/pick ${'a'.repeat(8200)}`);
    assert.equal(tooLong.status, 400);
    assert.match(JSON.parse(tooLong.body).error, /too long/i);
    const missingText = await postGui(gui, '/api/complete', { id });
    assert.equal(missingText.status, 400);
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
           { value: ctx.session.agent + '@' + ctx.cwd, description: 'Session agent and cwd' },
         ]))
         .action(() => {});
     });`,
  );
  const id = h.ok(['new', '--model', 'faux/faux-1', '--cwd', cwd]).trim();
  await h.markUsed(id);
  const gui = await startGui(t, h.env, [id]);
  try {
    const before = await complete(gui, id, '/who ');
    assert.equal(before.status, 200);
    assert.equal(
      (JSON.parse(before.body) as CompletionResponse).items?.[0]?.value,
      `default@${cwd}`,
    );
    const edited = await postGui(gui, '/api/command', {
      id,
      command: '/set --agent other',
    });
    assert.equal(edited.status, 200);
    assert.equal(JSON.parse(edited.body).error, undefined);
    const after = await complete(gui, id, '/who ');
    assert.equal(after.status, 200);
    assert.deepEqual(JSON.parse(after.body), {
      items: [
        { value: `other@${cwd}`, label: `other@${cwd}`, description: 'Session agent and cwd' },
      ],
      prefix: '',
    });
    const moved = join(h.env.HOME, 'moved');
    mkdirSync(moved);
    writeAgent(moved, 'other', '---\nname: other\ndescription: Other agent\n---\nOther.');
    const movedEdit = await postGui(gui, '/api/command', {
      id,
      command: `/set --cwd ${moved}`,
    });
    assert.equal(movedEdit.status, 200);
    assert.equal(JSON.parse(movedEdit.body).error, undefined);
    const afterCwd = await complete(gui, id, '/who ');
    assert.equal(afterCwd.status, 200);
    assert.equal(
      (JSON.parse(afterCwd.body) as CompletionResponse).items?.[0]?.value,
      `other@${moved}`,
    );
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
  await h.markUsed(id);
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
  } finally {
    await gui.stop();
  }
});
