import { type ExtensionAPI, sessionSubject } from 'slopq';

interface DelegateArgs {
  task: string;
  agent?: string;
  id?: string;
  model?: string;
}

const delegatePrompt =
  "The orchestrator wrote your task. You cannot see its conversation or ask it questions, so treat the task as the user's whole request. Stay within its scope and fill its gaps with your tools; if you are still blocked, stop and report what you tried and the exact blocker. The orchestrator sees only your final message, none of your tool calls, so make your report self-contained. List every file you changed, including through shell commands, formatters or generators; list each verification command with its result; and name what remains unverified.";

export default function register(api: ExtensionAPI) {
  api.on('transformContext', (messages, ctx) => {
    if (!ctx.session.parentId) return;
    const [first, ...rest] = messages;
    const sections = { delegate: delegatePrompt };
    return first?.role === 'system'
      ? [{ ...first, sections: { ...first.sections, ...sections } }, ...rest]
      : [{ role: 'system', content: '', sections, timestamp: Date.now() }, ...messages];
  });

  api.registerTool<DelegateArgs>({
    name: 'delegate',
    label: 'Delegate',
    description:
      'Start a new worker for a task, or pass the id of an earlier worker to continue it or steer it while it runs. Its final report will arrive later. The agent defaults to worker. On creation, model takes provider/model[:thinking] or combo/name[:thinking]; without a suffix, thinking is off.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '\\S' },
        agent: { type: 'string' },
        id: { type: 'string' },
        model: { type: 'string' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(_toolCallId, { task, agent, id: worker, model }, _signal, _onUpdate, ctx) {
      if (ctx.session.parentId) throw new Error('Workers cannot delegate');
      if (worker !== undefined) {
        if (agent !== undefined || model !== undefined)
          throw new Error('Cannot use agent or model with id');
        await ctx.slopq.send(worker, task);
        return { content: [{ type: 'text', text: worker }] };
      }
      const target = agent ?? 'worker';
      const candidate = ctx.slopq.agents().find((entry) => entry.id === target);
      if (
        !candidate ||
        candidate.id === ctx.session.agent ||
        (!candidate.description && candidate.id !== 'worker')
      )
        throw new Error(`Agent not available for delegation: ${target}`);
      const id = ctx.slopq.new({ agent: target, model });
      await ctx.slopq.send(id, task);
      return { content: [{ type: 'text', text: id }] };
    },
  });

  api.registerTool({
    name: 'delegate_list',
    label: 'List delegates',
    description: "List this session's direct workers as compact id, agent, state and prompt rows.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_toolCallId, _args, _signal, _onUpdate, ctx) {
      const text = ctx.slopq
        .ls()
        .map(
          ({ id, agent, state, prompt }) =>
            `${id}\t${agent}\t${state}\t${JSON.stringify(sessionSubject(prompt))}`,
        )
        .join('\n');
      return { content: [{ type: 'text', text }] };
    },
  });

  api.registerTool<{ id: string }>({
    name: 'delegate_cancel',
    label: 'Cancel delegate',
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
