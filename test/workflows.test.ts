import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { contentText } from '@earendil-works/pi-ai';
import { slopq } from 'slopq';

import { bin, until, withEnv } from './home.ts';
import { call, toolHome } from './tool-helpers.ts';

test('shell and JS clients steer a worker and collect its report without attach', async (t) => {
  const { env, ok, idle, json, messages, markUsed } = toolHome(t);
  withEnv(t, env);
  execFileSync('git', ['init', '-q'], { cwd: env.HOME, env });
  const cwd = join(env.HOME, 'project');
  mkdirSync(cwd);
  const options = ['--cwd', cwd, '--model', 'faux/faux-1'];
  const parent = ok(['new', '--agent', 'orchestrator', ...options]).trim();
  const other = ok(['new', ...options]).trim();
  markUsed(parent);
  markUsed(other);
  assert.deepEqual(
    (await slopq.ls({ cwd })).map((session) => session.id).sort(),
    [parent, other].sort(),
  );
  ok(['send', other, 'Separate conversation']);
  await slopq.wait(other);

  const plan = 'release';
  const prompts = [
    'Review the release checklist.\nKeep the report short.',
    call('plan', { plan, title: 'Release', goal: 'Review checklist', detail: 'Before shipping' }),
    call('plan_task', { plan, title: 'Read checklist', goal: 'Return task', detail: 'Check tags' }),
    call('worker', { task: 'assigned task', model: 'faux/faux-1' }),
  ];
  for (const [index, prompt] of prompts.entries()) {
    await slopq.send(parent, prompt);
    // The last prompt delegates a held worker; wait only for the parent's own runner here.
    if (index === prompts.length - 1) await idle(parent);
    else await slopq.wait(parent);
  }
  const worker = await slopq.last(parent);
  const jsCorrection = 'Read task t1 before reporting.';
  const cliCorrection = `${call('plan_get', { plan, task: 't1' })}\n`;
  let pid: number;
  try {
    await until(() => existsSync(join(cwd, 'ready')));
    const status = json(worker, 'status');
    assert.equal(status.state, 'running');
    pid = status.pid;
    assert.ok(existsSync(`/proc/${pid}`));
    const [running] = await slopq.ls({ parent, cwd, state: ['running'] });
    assert.equal(running?.id, worker);
    assert.match(ok(['events', worker]), /"text":"assigned task"/);
    const steer = await slopq.send(worker, jsCorrection);
    assert.ok(steer);
    await until(() => existsSync(join(cwd, `steer-${steer}`)));

    writeFileSync(join(cwd, 'correction'), cliCorrection);
    const pipe = '"$NODE" "$BIN" exec "$ID" -- cat correction | "$NODE" "$BIN" send "$ID"';
    const request = execFileSync('bash', ['-o', 'pipefail', '-c', pipe], {
      cwd: env.HOME,
      env: { ...env, NODE: process.execPath, BIN: bin, ID: worker },
      encoding: 'utf8',
      timeout: 10000,
    }).trim();
    await until(() => existsSync(join(cwd, `steer-${request}`)));
  } finally {
    writeFileSync(join(cwd, 'release'), '');
    await idle(worker);
  }
  await until(() => !existsSync(`/proc/${pid}`));

  const task = ok(['plans', plan, 't1']);
  assert.match(task, /Check tags/);
  assert.equal(ok(['last', worker]), task);
  const report = `[worker ${worker} stop] ${task.trimEnd()}`;
  function inputs(id: string) {
    return messages(id)
      .filter((message) => message.role === 'user')
      .map((message) => contentText(message.content));
  }
  await until(() => inputs(parent).includes(report));
  await idle(parent);

  const finish = call('plan_update', { plan, task: 't1', status: 'completed' });
  await slopq.send(parent, finish);
  ok(['wait', parent]);
  assert.equal(ok(['last', parent]), 't1 [completed] Read checklist\nrelease 1/1\n');
  assert.deepEqual(inputs(parent), [...prompts, report, finish]);
  assert.deepEqual(inputs(worker), ['assigned task', jsCorrection, cliCorrection]);
  assert.deepEqual(inputs(other), ['Separate conversation']);
  assert.equal(await slopq.last(other), 'ack');
});
