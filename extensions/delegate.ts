import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { type ExtensionAPI, readSettings, sessionSubject } from 'slopq';

interface DelegateArgs {
  task: string;
  agent?: string;
  id?: string;
  model?: string;
  thinking?: ModelThinkingLevel;
}

function modelOptions(model: string | undefined, thinking: ModelThinkingLevel | undefined) {
  if (model === undefined) return { model, thinking };
  const aliases =
    (readSettings().delegate as { models?: Record<string, string> } | undefined)?.models ?? {};
  const alias = Object.hasOwn(aliases, model);
  if (!alias && !model.includes('/')) {
    const available = Object.keys(aliases).join(', ') || 'none';
    throw new Error(`Unknown delegate model alias: ${model}. Available aliases: ${available}`);
  }
  const reference = alias ? aliases[model] : model;
  const colon = reference.lastIndexOf(':');
  const suffix = reference.slice(colon + 1) as ModelThinkingLevel;
  const hasThinking = colon > reference.indexOf('/') && MODEL_THINKING_LEVELS.includes(suffix);
  return {
    model: hasThinking ? reference.slice(0, colon) : reference,
    thinking: thinking ?? (hasThinking ? suffix : undefined),
  };
}

export default function register(api: ExtensionAPI) {
  api.registerTool<DelegateArgs>({
    name: 'delegate',
    label: 'Delegate',
    description:
      'Start a new worker for a task, or pass the id of an earlier worker to continue it or steer it while it runs. Its final report will arrive later. The agent defaults to worker. On creation, model accepts provider/model, a combo, or a settings alias; thinking overrides the alias suffix and role defaults.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', pattern: '\\S' },
        agent: { type: 'string' },
        id: { type: 'string' },
        model: { type: 'string' },
        thinking: { type: 'string', enum: [...MODEL_THINKING_LEVELS] },
      },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(
      _toolCallId,
      { task, agent, id: worker, model, thinking },
      _signal,
      _onUpdate,
      ctx,
    ) {
      if (ctx.session.parentId) throw new Error('Workers cannot delegate');
      if (worker !== undefined) {
        if (agent !== undefined || model !== undefined || thinking !== undefined)
          throw new Error('Cannot use agent, model or thinking with id');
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
      const id = ctx.slopq.new({ agent: target, ...modelOptions(model, thinking) });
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
