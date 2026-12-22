import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const emptyPlan = {
  id: 'demo',
  title: 'Demo plan',
  goal: 'Goal',
  detail: 'Detail',
  notes: [],
  tasks: [],
};

export function writePlan(cwd: string, plan: { id: string } & Record<string, unknown>) {
  const dir = join(cwd, '.pi', 'plans');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${plan.id}.json`);
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}
