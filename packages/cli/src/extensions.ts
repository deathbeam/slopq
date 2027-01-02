import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentEvent,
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

import type { AgentDefinition, AgentInfo } from './agents.ts';
import type { ExtensionContext, SlopqContext } from './api.ts';
import type { LoginOptions } from './auth.ts';
import { isMissing } from './config.ts';
import { createRegistry } from './models.ts';
import { packageDirs } from './packages.ts';
import type { Session } from './session.ts';

const registration = new AsyncLocalStorage<{ active: boolean }>();
let cached: Promise<Runtime> | undefined;

export interface CommandContext extends SlopqContext {
  readonly session?: Session;
  /**
   * Built-in commands that can run from an action and the extension commands whose installation succeeded.
   * Complete when an action runs. Shell-only built-ins (`run`, `send`, `wait`) are not listed.
   */
  readonly commands: readonly RegisteredCommand[];
  print(text: string): void;
  /** Asks the host to open a session: the shell prints the id through `print`, and a UI switches to that session.
   * Return or await it, and call it last, because a UI may leave the command at once. */
  open(id: string): void | Promise<void>;
  /** Aborting options.signal cancels the login prompt. */
  login(provider: string, options: LoginOptions & { signal?: AbortSignal }): Promise<void>;
}

export type CommandRegistrar = (command: Command, ctx: CommandContext) => void;

/** A command ready to install on a Commander parser. `source` is the extension file path, or empty for a built-in command. */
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
  /** `agent.tools` holds only the tools that installed extensions provide. */
  readonly agent: AgentInfo;
  readonly cwd: string;
  readonly sections: Readonly<Record<string, string>>;
  readonly parentId?: string;
}

/** Section changes: a string sets a section and `null` removes it. */
export type SystemPromptUpdate = Record<string, string | null>;

/** A tool from `registerTool`. An agent gets it only if its `tools` list names it or it has no `tools` list. */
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
  /** Runs before each model call, and again with `overflow` if the context was too long. Returns the
   * context for that call only. `/compact` does not run it. An error ends the turn. */
  beforeModelCall: Hook<BeforeModelCallContext, TranscriptContext>;
  /** Runs before each model call and for `/compact`. What it returns stays for the rest of the run, so a
   * message added on every call piles up. An error ends the turn. */
  prepareRequest: Hook<PrepareRequestContext, AgentRequestUpdate>;
  /** Runs before a tool call; returning a block replaces it with an error result. An error becomes an
   * error result for that call. */
  beforeToolCall: Hook<BeforeToolCallContext, BeforeToolCallResult>;
  /** Runs after a tool call. Returns changes to the result. An error becomes an error result. */
  afterToolCall: Hook<AfterToolCallContext, AfterToolCallResult>;
  /** Runs after each message ends; the return value is ignored and an error is logged. */
  messageEnd: Hook<Extract<AgentEvent, { type: 'message_end' }>>;
  /** Runs when the system prompt is built for a new session, `prompt`, `run`, `set --agent` or
   * `set --cwd`. Returns
   * section changes; an error fails that operation without writes. */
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

export type Runtime = Awaited<ReturnType<typeof loadRuntime>>;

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

export function checkRuntime(target: { model?: string }, runtime: Runtime) {
  if (runtime.errors[0]) throw runtime.errors[0];
  if (target.model) {
    const provider = target.model.slice(0, target.model.indexOf('/'));
    if (!runtime.registry.getProvider(provider))
      throw new Error(`Provider "${provider}" is not registered`);
  }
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

const ownSpecifier = /^(?:@slopq\/cli|@earendil-works\/pi-ai|commander)(?:\/|$)/;

// Extensions live outside this package, so resolve shared packages to the running copies.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (ownSpecifier.test(specifier)) {
      if ([...context.conditions].includes('require'))
        return { url: import.meta.resolve(specifier), shortCircuit: true };
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
});

function extensionUrls(errors: Error[]) {
  const files = new Map<string, URL>();
  const suffixes = ['.js', '.mjs', '.ts'];
  let packages: ReturnType<typeof packageDirs> = [];
  try {
    packages = packageDirs('extensions');
  } catch (error) {
    errors.push(error instanceof Error ? error : new Error(String(error)));
  }
  const installed = new Map<string, string>();
  for (const { name, dir } of packages) {
    const packageDir = dirname(dir);
    if (!existsSync(packageDir)) {
      errors.push(new Error(`${packageDir}: Cannot find package '${name}'; run \`slopq install\``));
      continue;
    }
    try {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const suffix = extname(file.name);
        if (!suffixes.includes(suffix) || file.name.endsWith('.d.ts')) continue;
        if (!file.isFile() && !file.isSymbolicLink()) continue;
        const extension = file.name.slice(0, -suffix.length);
        if (installed.has(extension)) {
          errors.push(
            new Error(
              `Installed packages ${installed.get(extension)} and ${name} both provide extension ${extension}`,
            ),
          );
          files.delete(extension);
          continue;
        }
        installed.set(extension, name);
        files.set(extension, pathToFileURL(join(dir, file.name)));
      }
    } catch (error) {
      if (isMissing(error)) continue;
      errors.push(
        new Error(`${dir}: ${error instanceof Error ? error.message : error}`, { cause: error }),
      );
    }
  }
  return [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, url]) => url);
}

export async function loadRuntime() {
  const registry = createRegistry();
  const tools = new Map<string, RegisteredTool>();
  const hooks: HookBoard = {
    beforeModelCall: [],
    beforeToolCall: [],
    afterToolCall: [],
    prepareRequest: [],
    messageEnd: [],
    buildSystemPrompt: [],
  };
  const commands: RegisteredCommand[] = [];
  const errors: Error[] = [];

  const urls = extensionUrls(errors);
  for (const url of urls) {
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
        commands.push({ name, source: fileURLToPath(url), registrar });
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
    }
  }
  return { registry, tools, hooks, commands, errors };
}

/** Loads the runtime once per process. That first load reports its errors to `warn`. */
export function getRuntime(
  warn: (error: Error) => void = (error) => process.emitWarning(error),
): Promise<Runtime> {
  // An extension awaiting its own registration would stop Node without an error.
  if (registration.getStore()?.active)
    throw new Error('Cannot use slopq while extensions are registering');
  if (!cached) {
    const current = { active: true };
    cached = registration
      .run(current, () => loadRuntime())
      .then((runtime) => {
        for (const error of runtime.errors) warn(error);
        return runtime;
      })
      .finally(() => {
        current.active = false;
      });
  }
  return cached;
}

export function resolveAgent(agent: AgentDefinition, runtime: Runtime): AgentInfo {
  return { ...agent, tools: agent.tools ?? [...runtime.tools.keys()] };
}

export async function composeSystemPrompt(
  agent: AgentInfo,
  agentPrompt: string,
  cwd: string,
  runtime: Runtime,
  parentId?: string,
): Promise<string> {
  if (runtime.errors[0]) throw runtime.errors[0];
  const available = { ...agent, tools: agent.tools.filter((name) => runtime.tools.has(name)) };
  const sections: Record<string, string> = {};
  for (const handler of runtime.hooks.buildSystemPrompt) {
    const update = await handler({
      agent: available,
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
