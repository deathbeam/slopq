import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { sessionConfig } from '../../packages/slopq/src/session.ts';
import { localHome } from './home.ts';
import { directTools } from './tool-helpers.ts';

export const emptyPlan = {
  id: 'demo',
  title: 'Demo plan',
  goal: 'Goal',
  detail: 'Detail',
  notes: [],
  tasks: [],
};

export function writePlan(cwd: string, plan: { id: string } & Record<string, unknown>) {
  const dir = join(cwd, '.slopq', 'plans');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${plan.id}.json`);
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

export async function planTools(t: TestContext) {
  const h = localHome(t);
  const project = join(h.env.HOME, 'project');
  mkdirSync(project);
  const tools = await directTools(
    await sessionConfig({ model: 'faux/faux-1', agent: 'orchestrator', cwd: project }),
  );
  return { ...h, project, tools };
}
