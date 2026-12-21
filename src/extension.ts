import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentEvent,
  AgentMessage,
  AgentRequestUpdate,
  AgentTool,
  AgentToolResult,
  AgentToolUpdateCallback,
  BeforeToolCallContext,
  BeforeToolCallResult,
  PrepareRequestContext,
} from '@earendil-works/pi-agent-core';
import type { MutableModels, Provider } from '@earendil-works/pi-ai';
import type { SessionMeta } from './session.ts';
import type { Slopq } from './slopq.ts';

interface ExtensionScope {
  session: SessionMeta & { id?: string };
  slopq: Slopq;
  models: MutableModels;
}

export interface ExtensionContext extends ExtensionScope {
  readonly messages: AgentMessage[];
  readonly signal: AbortSignal | undefined;
}

export interface ExtensionTool<Args extends object = Record<string, unknown>, Details = unknown>
  extends Omit<AgentTool<object, Details>, 'execute' | 'label'> {
  label?: string;
  execute(
    id: string,
    args: Args,
    signal: AbortSignal | undefined,
    update: AgentToolUpdateCallback<Details> | undefined,
    ctx: ExtensionContext,
  ): Promise<Omit<AgentToolResult<Details>, 'details'> & { details?: Details }>;
}

type Hook<Input, Output = void> = (
  input: Input,
  ctx: ExtensionContext,
) => Output | void | Promise<Output | undefined> | Promise<void>;

export interface ExtensionHooks {
  prepareRequest: Hook<PrepareRequestContext, AgentRequestUpdate>;
  transformContext: Hook<AgentMessage[], AgentMessage[]>;
  beforeToolCall: Hook<BeforeToolCallContext, BeforeToolCallResult>;
  afterToolCall: Hook<AfterToolCallContext, AfterToolCallResult>;
  message_end: Hook<Extract<AgentEvent, { type: 'message_end' }>>;
}

export interface ExtensionAPI extends ExtensionScope {
  registerTool<Args extends object = Record<string, unknown>, Details = unknown>(
    tool: ExtensionTool<Args, Details>,
  ): void;
  registerProvider(provider: Provider): void;
  on<K extends keyof ExtensionHooks>(name: K, handler: ExtensionHooks[K]): void;
}
