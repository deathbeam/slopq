import { readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { type AnyModel, createModels, type Provider } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import type { ExtensionAPI, ExtensionContext, ExtensionHooks, ExtensionTool } from './extension.ts';
import { configDir } from './session.ts';

export const defaults = { providers: builtinProviders };

function extensions() {
  const files = new Map<string, { name: string; url: URL }>();
  const bundled = new URL('../extensions/', import.meta.url);
  for (const dir of [bundled, join(configDir(), 'extensions')]) {
    const isBundled = dir === bundled;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      // A user's .ts overrides their .mjs; both override the bundled file.
      for (const suffix of isBundled ? [extname(import.meta.filename)] : ['.mjs', '.ts']) {
        for (const file of entries) {
          if (!file.name.endsWith(suffix) || file.name.endsWith('.d.ts')) continue;
          if (!file.isFile() && !file.isSymbolicLink()) continue;
          const basename = file.name.slice(0, -suffix.length);
          files.set(basename, {
            // Bundled .ts/.js sort as the original .mjs names in source and builds.
            name: isBundled ? `${basename}.mjs` : file.name,
            url: pathToFileURL(join(file.parentPath, file.name)),
          });
        }
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return [...files.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ url }) => url);
}

function localProvider(provider: Provider): Provider {
  const { id, name, auth } = provider ?? {};
  if (
    typeof id !== 'string' ||
    !id ||
    typeof name !== 'string' ||
    !name ||
    typeof provider.getModels !== 'function' ||
    typeof provider.stream !== 'function' ||
    typeof provider.streamSimple !== 'function'
  )
    throw new Error('Invalid provider registration');
  const { apiKey, oauth } = auth ?? {};
  if (
    (!apiKey && !oauth) ||
    (apiKey && (typeof apiKey.name !== 'string' || typeof apiKey.resolve !== 'function')) ||
    (oauth &&
      (typeof oauth.name !== 'string' ||
        typeof oauth.login !== 'function' ||
        typeof oauth.refresh !== 'function' ||
        typeof oauth.toAuth !== 'function'))
  ) {
    throw new Error(`Invalid provider auth: ${id}`);
  }
  // Even fresh Pi providers return references to the shared model catalog.
  function checked<A extends unknown[], M extends AnyModel>(
    name: 'getModels' | 'getAllModels' | 'filterModels' | 'filterAllModels',
  ) {
    return (...args: A) => {
      const read = provider[name] as (...args: A) => readonly M[];
      const catalog = structuredClone(read.apply(provider, args));
      for (const model of catalog) {
        if (model.provider !== id)
          throw new Error(`Provider mismatch for ${id}/${model.id}: ${model.provider}`);
      }
      return catalog;
    };
  }
  return {
    id,
    name,
    auth,
    get baseUrl() {
      return provider.baseUrl;
    },
    get headers() {
      return provider.headers;
    },
    get refreshModelsAuth() {
      return provider.refreshModelsAuth;
    },
    getModels: checked('getModels'),
    getAllModels: provider.getAllModels && checked('getAllModels'),
    filterModels: provider.filterModels && checked('filterModels'),
    filterAllModels: provider.filterAllModels && checked('filterAllModels'),
    stream: provider.stream.bind(provider),
    streamSimple: provider.streamSimple.bind(provider),
    refreshModels: provider.refreshModels?.bind(provider),
    fetchDeferred: provider.fetchDeferred?.bind(provider),
    cancelDeferred: provider.cancelDeferred?.bind(provider),
    generateImages: provider.generateImages?.bind(provider),
    classify: provider.classify?.bind(provider),
  };
}

export function createRegistry() {
  const models = createModels();
  const setProvider = models.setProvider.bind(models);
  models.setProvider = (provider) => setProvider(localProvider(provider));
  // Pi turns catalog errors into empty lists, so a failed hook lookup would keep the original model.
  function lookup<M extends AnyModel>(read: (provider: Provider) => readonly M[]) {
    return (id?: string) => {
      if (id === undefined) return models.getProviders().flatMap(read);
      const provider = models.getProvider(id);
      return provider ? read(provider) : [];
    };
  }
  models.getModels = lookup((p) => p.getModels());
  models.getAllModels = lookup((p) => p.getAllModels?.() ?? p.getModels());
  for (const provider of defaults.providers()) models.setProvider(provider);
  return models;
}

export async function loadExtensions(ctx: ExtensionContext) {
  const { session, slopq, models } = ctx;
  const tools = new Map<string, AgentTool<object, unknown>>();
  const hooks: { [K in keyof ExtensionHooks]: ExtensionHooks[K][] } = {
    beforeToolCall: [],
    afterToolCall: [],
    transformContext: [],
    prepareRequest: [],
    message_end: [],
  };
  const api: ExtensionAPI = {
    session,
    slopq,
    models,
    registerTool<Args extends object, Details>(tool: ExtensionTool<Args, Details>) {
      if (
        typeof tool?.name !== 'string' ||
        !/^[\w-]+$/.test(tool.name) ||
        typeof tool.execute !== 'function' ||
        !tool.parameters
      ) {
        throw new Error(`Invalid tool registration: ${tool?.name}`);
      }
      if (tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
      const execute = tool.execute.bind(tool);
      tools.set(tool.name, {
        ...tool,
        label: tool.label ?? tool.name,
        async execute(id, args, signal, update) {
          // Pi validates args against this tool's JSON Schema before dispatch.
          const result = await execute(id, args as Args, signal, update, ctx);
          // Pi's runtime accepts results without details; its type requires the field.
          return result as AgentToolResult<unknown>;
        },
      });
    },
    registerProvider: models.setProvider,
    on(name, handler) {
      if (!Object.hasOwn(hooks, name) || typeof handler !== 'function')
        throw new Error(`Invalid hook: ${name}`);
      hooks[name].push(handler);
    },
  };
  for (const url of extensions()) {
    try {
      const { default: register } = await import(url.href);
      if (typeof register !== 'function')
        throw new Error('Expected a default registration function');
      if ((await register(api)) !== undefined)
        throw new Error('Extensions must return nothing; use api.registerTool(tool)');
    } catch (error) {
      throw new Error(`${url.pathname}: ${error instanceof Error ? error.message : error}`, {
        cause: error,
      });
    }
  }
  return { tools, hooks };
}
