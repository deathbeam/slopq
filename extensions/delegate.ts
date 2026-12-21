import type { ExtensionAPI } from 'slopq';

export default function register(api: ExtensionAPI) {
  api.registerTool<{ task: string }>({
    name: 'delegate',
    label: 'Delegate',
    description:
      'Start an independent worker with Bash access. Its final report will arrive later.',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string', pattern: '\\S' } },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(_, { task }, signal) {
      signal?.throwIfAborted();
      const id = api.slopq.new('worker');
      await api.slopq.send(id, task);
      return { content: [{ type: 'text', text: id }] };
    },
  });
}
