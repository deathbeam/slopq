import type { ExtensionAPI } from 'slopq';

export default function register(api: ExtensionAPI) {
  api.registerTool<{ task: string; agent?: string; id?: string }>({
    name: 'delegate',
    label: 'Delegate',
    description:
      'Start a new worker for a task, or pass the id of an earlier worker to continue it or steer it while it runs. Its final report will arrive later. The agent defaults to worker.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '\\S' },
        agent: { type: 'string' },
        id: { type: 'string' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(_, { task, agent, id: worker }, signal) {
      signal?.throwIfAborted();
      if (api.session.parentId) throw new Error('Workers cannot delegate');
      if (worker !== undefined) {
        if (agent !== undefined) throw new Error('Cannot use agent with id');
        await api.slopq.send(worker, task);
        return { content: [{ type: 'text', text: worker }] };
      }
      const target = agent ?? 'worker';
      const candidate = api.slopq.agents().find((entry) => entry.id === target);
      if (
        !candidate ||
        candidate.id === api.session.agent ||
        (!candidate.description && candidate.id !== 'worker')
      )
        throw new Error(`Agent not available for delegation: ${target}`);
      const id = api.slopq.new({ agent: target });
      await api.slopq.send(id, task);
      return { content: [{ type: 'text', text: id }] };
    },
  });
}
