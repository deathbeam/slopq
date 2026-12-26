import { resolve } from 'node:path';

import { type AgentInfo, type ExtensionAPI, sessionSubject, slopq } from 'slopq';

const workerPrompt =
  "The orchestrator wrote your task. You cannot see its conversation or ask it questions, so treat the task as the user's whole request. Stay within its scope and fill its gaps with your tools; if you are still blocked, stop and report what you tried and the exact blocker. The orchestrator sees only your final message, none of your tool calls, so make your report self-contained. List every file you changed, including through shell commands, formatters or generators; list each verification command with its result; and name what remains unverified.";

interface WorkerArgs {
  task: string;
  agent?: string;
  id?: string;
  model?: string;
  cwd?: string;
}

function describeAgents(agent: string, agents: readonly AgentInfo[]) {
  const available = agents.filter((entry) => entry.id !== agent && entry.description);
  if (!available.length) return '';
  return [
    'Agents the worker tool can start:',
    [
      '<available_agents>',
      ...available.flatMap(({ id, description, tools }) => [
        '<agent>',
        `<name>${id}</name>`,
        `<description>${description}</description>`,
        ...(tools.length ? [`<tools>${tools.join(', ')}</tools>`] : []),
        '</agent>',
      ]),
      '</available_agents>',
    ].join('\n'),
  ].join('\n\n');
}

export default function register(api: ExtensionAPI) {
  api.on('buildSystemPrompt', ({ agent, cwd, parentId }) => {
    const update: Record<string, string> = {};
    if (agent.tools.includes('worker')) {
      const text = describeAgents(agent.id, slopq.agents({ cwd }));
      if (text) update.agents = text;
    }
    if (parentId) update.worker = workerPrompt;
    return update;
  });

  api.registerTool<WorkerArgs>({
    name: 'worker',
    label: 'Worker',
    description:
      'Start a new worker for a task, or pass the id of an earlier worker to continue it or steer it while it runs. Its final report will arrive later. The agent defaults to worker. On creation, model takes provider/model[:thinking] or combo/name[:thinking]; without a suffix, thinking is off. cwd sets the working directory, with relative paths resolved from this session.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '\\S' },
        agent: { type: 'string' },
        id: { type: 'string' },
        model: { type: 'string' },
        cwd: { type: 'string', minLength: 1 },
      },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(
      _toolCallId,
      { task, agent, id: workerId, model, cwd: requestedCwd },
      _signal,
      _onUpdate,
      ctx,
    ) {
      if (ctx.session.parentId) throw new Error('Workers cannot delegate');
      if (workerId) {
        if (agent || model || requestedCwd !== undefined)
          throw new Error('Cannot use agent, model or cwd with id');
        await ctx.slopq.send(workerId, task);
        return { content: [{ type: 'text', text: workerId }] };
      }
      const cwd = requestedCwd === undefined ? ctx.cwd : resolve(ctx.cwd, requestedCwd);
      const target = agent || 'worker';
      const candidate = ctx.slopq.agents({ cwd }).find((entry) => entry.id === target);
      if (
        !candidate ||
        candidate.id === ctx.session.agent ||
        (!candidate.description && candidate.id !== 'worker')
      )
        throw new Error(`Agent not available for delegation: ${target}`);
      const id = await ctx.slopq.new({ agent: target, model: model || undefined, cwd });
      await ctx.slopq.send(id, task);
      return { content: [{ type: 'text', text: id }] };
    },
  });

  api.registerTool({
    name: 'worker_list',
    label: 'List workers',
    description: "List this session's direct workers as compact id, agent, state and prompt rows.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _args, signal, _onUpdate, ctx) {
      const text = (await ctx.slopq.ls({ signal }))
        .map(
          ({ id, agent, state, prompt }) =>
            `${id}\t${agent}\t${state}\t${JSON.stringify(sessionSubject(prompt))}`,
        )
        .join('\n');
      return { content: [{ type: 'text', text }] };
    },
  });

  api.registerTool<{ id: string }>({
    name: 'worker_cancel',
    label: 'Cancel worker',
    description: "Interrupt a direct worker's active run without dropping its queued messages.",
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_toolCallId, { id }, _signal, _onUpdate, ctx) {
      ctx.slopq.interrupt(id);
      return { content: [{ type: 'text', text: id }] };
    },
  });
}
