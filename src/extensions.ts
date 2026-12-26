import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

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
import { getSystemMessageText } from '@earendil-works/pi-ai';
import type {
  Api,
  Model,
  Models,
  Provider,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import { isRecord } from '@earendil-works/pi-ai/api/json-request';
import type { Command } from 'commander';

import type { ExtensionContext, SlopqContext } from './api.ts';
import type { LoginOptions } from './auth.ts';
import { configDir, isMissing } from './config.ts';
import { createRegistry } from './models.ts';
import type { AgentInfo } from './project.ts';
import type { Session } from './session.ts';

const registration = new AsyncLocalStorage<{ active: boolean }>();
let cached: Promise<Runtime> | undefined;

export interface CommandContext extends SlopqContext {
  readonly session?: Session;
  print(text: string): void;
  login(provider: string, options: LoginOptions): Promise<void>;
  attach(id: string): Promise<void>;
}

export type CommandRegistrar = (command: Command, ctx: CommandContext) => void;

export interface RegisteredCommand {
  name: string;
  source: string;
  registrar: CommandRegistrar;
}

/** Input to a `beforeModelCall` handler. `overflow` is true only on the one retry after a pre-output context overflow. */
export interface BeforeModelCallContext {
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
  overflow: boolean;
}

export interface SystemPromptContext {
  readonly agent: AgentInfo;
  readonly cwd: string;
  readonly sections: Readonly<Record<string, string>>;
  readonly parentId?: string;
}

export type SystemPromptUpdate = Record<string, string | null>;

export interface ExtensionTool<
  Args extends object = Record<string, unknown>,
  Details = unknown,
> extends Omit<AgentTool<object, Details>, 'execute' | 'label'> {
  label?: string;
  execute(
    toolCallId: string,
    args: Args,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<Details> | undefined,
    ctx: ExtensionContext,
  ): Promise<Omit<AgentToolResult<Details>, 'details'> & { details?: Details }>;
}

type Hook<Input, Output = void> = (
  input: Input,
  ctx: ExtensionContext,
) => Output | void | Promise<Output | undefined> | Promise<void>;

export interface ExtensionHooks {
  beforeModelCall: Hook<BeforeModelCallContext, TranscriptContext>;
  prepareRequest: Hook<PrepareRequestContext, AgentRequestUpdate>;
  transformContext: Hook<AgentMessage[], AgentMessage[]>;
  beforeToolCall: Hook<BeforeToolCallContext, BeforeToolCallResult>;
  afterToolCall: Hook<AfterToolCallContext, AfterToolCallResult>;
  messageEnd: Hook<Extract<AgentEvent, { type: 'message_end' }>>;
  buildSystemPrompt: (
    input: SystemPromptContext,
  ) => SystemPromptUpdate | void | Promise<SystemPromptUpdate | undefined> | Promise<void>;
}

export interface ExtensionAPI {
  readonly registry: Models;
  registerTool<Args extends object = Record<string, unknown>, Details = unknown>(
    tool: ExtensionTool<Args, Details>,
  ): void;
  registerProvider(provider: Provider): void;
  registerCommand(name: string, registrar: CommandRegistrar): void;
  on<K extends keyof ExtensionHooks>(name: K, handler: ExtensionHooks[K]): void;
}

type RegisteredTool = ExtensionTool<object, unknown>;
type HookBoard = { [K in keyof ExtensionHooks]: ExtensionHooks[K][] };

export type Runtime = Awaited<ReturnType<typeof createRuntime>>;

function acceptsNull(schema: unknown): boolean {
  if (!isRecord(schema)) return true;
  // shortcut: tool schemas use type, type arrays and anyOf; extend if other null forms appear.
  if (schema.type === 'null' || (Array.isArray(schema.type) && schema.type.includes('null')))
    return true;
  if (Array.isArray(schema.anyOf) && schema.anyOf.some(acceptsNull)) return true;
  return schema.type === undefined && schema.anyOf === undefined;
}

// Strict models can send null, "null" or ["null"] for an omitted optional.
function dropNullOptionals(args: unknown, parameters: object): unknown {
  if (!isRecord(args) || !isRecord(parameters)) return args;
  const { properties, required } = parameters;
  if (!isRecord(properties)) return args;
  const requiredKeys = new Set(Array.isArray(required) ? required : []);
  let cleaned: Record<string, unknown> | undefined;
  for (const [key, schema] of Object.entries(properties)) {
    if (requiredKeys.has(key) || acceptsNull(schema)) continue;
    const value = args[key];
    if (
      value === null ||
      value === 'null' ||
      (Array.isArray(value) && value.length === 1 && value[0] === 'null')
    ) {
      cleaned ??= { ...args };
      delete cleaned[key];
    }
  }
  return cleaned ?? args;
}

export function bindTools(tools: ReadonlyMap<string, RegisteredTool>, ctx: ExtensionContext) {
  const bound = new Map<string, AgentTool<object, unknown>>();
  for (const [name, tool] of tools) {
    const execute = tool.execute.bind(tool);
    const prepare = tool.prepareArguments?.bind(tool);
    bound.set(name, {
      ...tool,
      label: tool.label ?? name,
      prepareArguments(args) {
        const cleaned = dropNullOptionals(args, tool.parameters);
        return prepare ? prepare(cleaned) : cleaned;
      },
      async execute(toolCallId, args, signal, onUpdate) {
        const result = await execute(toolCallId, args as object, signal, onUpdate, ctx);
        // Pi's runtime accepts results without details; its type requires the field.
        return result as AgentToolResult<unknown>;
      },
    });
  }
  return bound;
}

// User extensions live outside this package, so Node cannot find these two packages from there.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!/^(slopq|@earendil-works\/pi-ai)(\/|$)/.test(specifier)) throw error;
      return { url: import.meta.resolve(specifier), shortCircuit: true };
    }
  },
});

function extensionUrls() {
  const files = new Map<string, URL>();
  const bundled = new URL('../extensions/', import.meta.url);
  const suffixes = [extname(import.meta.filename)];
  const user = join(configDir(), 'extensions');
  const dirs: [URL | string, string[]][] = [
    [bundled, suffixes],
    [new URL('providers/', bundled), suffixes],
    [user, ['.mjs', '.ts']],
    [join(user, 'providers'), ['.mjs', '.ts']],
  ];
  for (const [dir, extensions] of dirs) {
    try {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const suffix = extname(file.name);
        if (!extensions.includes(suffix) || file.name.endsWith('.d.ts')) continue;
        if (!file.isFile() && !file.isSymbolicLink()) continue;
        const name = file.name.slice(0, -suffix.length);
        files.set(name, pathToFileURL(join(file.parentPath, file.name)));
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, url]) => url);
}

export async function createRuntime(
  onError: (error: Error) => void = (error) => process.emitWarning(error),
) {
  const registry = createRegistry();
  const tools = new Map<string, RegisteredTool>();
  const hooks: HookBoard = {
    beforeModelCall: [],
    beforeToolCall: [],
    afterToolCall: [],
    transformContext: [],
    prepareRequest: [],
    messageEnd: [],
    buildSystemPrompt: [],
  };
  const commands: RegisteredCommand[] = [];
  const errors: Error[] = [];

  for (const url of extensionUrls()) {
    const api: ExtensionAPI = {
      registry,
      registerTool(tool) {
        if (
          typeof tool?.name !== 'string' ||
          !/^[\w-]+$/.test(tool.name) ||
          typeof tool.execute !== 'function' ||
          !tool.parameters
        )
          throw new Error(`Invalid tool registration: ${tool?.name}`);
        if (tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
        tools.set(tool.name, tool as RegisteredTool);
      },
      registerProvider(provider) {
        // Auth and streaming failures otherwise surface after the runner commits the prompt.
        const { apiKey, oauth } = provider.auth ?? {};
        if (
          (!apiKey && !oauth) ||
          (apiKey && typeof apiKey.resolve !== 'function') ||
          (oauth && (typeof oauth.toAuth !== 'function' || typeof oauth.refresh !== 'function'))
        )
          throw new Error(`Invalid provider auth: ${provider.id}`);
        if (typeof provider.streamSimple !== 'function')
          throw new Error(`Invalid provider streamSimple: ${provider.id}`);
        registry.setProvider(provider);
      },
      registerCommand(name, registrar) {
        commands.push({ name, source: url.pathname, registrar });
      },
      on(name, handler) {
        if (!Object.hasOwn(hooks, name) || typeof handler !== 'function')
          throw new Error(`Invalid hook: ${name}`);
        hooks[name].push(handler);
      },
    };

    try {
      const { default: register } = await import(url.href);
      if (typeof register !== 'function')
        throw new Error('Expected a default registration function');
      if ((await register(api)) !== undefined)
        throw new Error('Extensions must return nothing; use api.registerTool(tool)');
    } catch (error) {
      const failure = new Error(
        `${url.pathname}: ${error instanceof Error ? error.message : error}`,
        { cause: error },
      );
      errors.push(failure);
      onError(failure);
    }
  }
  return { registry, tools, hooks, commands, errors };
}

export function getRuntime(onError?: (error: Error) => void): Promise<Runtime> {
  // An extension awaiting its own registration would stop Node without an error.
  if (registration.getStore()?.active)
    throw new Error('Cannot use slopq while extensions are registering');
  if (!cached) {
    const current = { active: true };
    cached = registration
      .run(current, () => createRuntime(onError))
      .finally(() => {
        current.active = false;
      });
  }
  return cached;
}

export async function composeSystemPrompt(
  agent: AgentInfo,
  agentPrompt: string,
  cwd: string,
  parentId?: string,
  runtime?: Runtime,
): Promise<string> {
  runtime ??= await getRuntime();
  if (runtime.errors[0]) throw runtime.errors[0];
  const sections: Record<string, string> = {};
  for (const handler of runtime.hooks.buildSystemPrompt) {
    const update = await handler({
      agent,
      cwd,
      sections: Object.freeze({ ...sections }),
      ...(parentId === undefined ? {} : { parentId }),
    });
    if (update === undefined) continue;
    if (!isRecord(update)) throw new Error('buildSystemPrompt handler must return an object');
    for (const [name, value] of Object.entries(update)) {
      if (/^-?\d+$/.test(name)) throw new Error(`Invalid system prompt section name: ${name}`);
      if (value === null) {
        delete sections[name];
        continue;
      }
      if (typeof value !== 'string')
        throw new Error(`Invalid system prompt section value for ${name}`);
      sections[name] = value;
    }
  }
  return getSystemMessageText({ role: 'system', content: agentPrompt, sections, timestamp: 0 });
}
