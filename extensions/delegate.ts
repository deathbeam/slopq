import type { ExtensionAPI } from 'slopq';

export default function register(api: ExtensionAPI) {
  api.registerTool<{ task: string; agent?: string }>({
    name: 'delegate',
    label: 'Delegate',
    description:
      'Start an independent agent for a task. Its final report will arrive later. The agent defaults to worker.',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string', pattern: '\\S' }, agent: { type: 'string' } },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(_, { task, agent }, signal) {
      signal?.throwIfAborted();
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
