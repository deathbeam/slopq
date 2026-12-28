import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type ApiKeyAuth,
  type AuthEvent,
  type AuthInteraction,
  type AuthPrompt,
  fauxProvider,
  type OAuthAuth,
  type OAuthCredential,
  type Provider,
  type ProviderAuth,
} from '@earendil-works/pi-ai';

import { runChild } from './home.ts';

export function authPath(env: NodeJS.ProcessEnv) {
  return join(env.XDG_STATE_HOME as string, 'slopq', 'auth.json');
}

export function writeAuth(env: NodeJS.ProcessEnv, content: string, mode = 0o600) {
  const dir = join(env.XDG_STATE_HOME as string, 'slopq');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = authPath(env);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

export function readAuth(
  env: NodeJS.ProcessEnv,
): Record<
  string,
  { type?: string; access?: string; refresh?: string; expires?: number; key?: string }
> {
  return JSON.parse(readFileSync(authPath(env), 'utf8'));
}

export function apiKeyAuth(): ApiKeyAuth {
  return {
    name: 'Test API key',
    async login(interaction) {
      const key = await interaction.prompt({ type: 'secret', message: 'Enter test API key' });
      return { type: 'api_key', key };
    },
    async resolve({ credential }) {
      return credential ? { auth: { apiKey: credential.key } } : undefined;
    },
  };
}

export const fakeKey: ApiKeyAuth = {
  ...apiKeyAuth(),
  name: 'Fake API key',
  async login(interaction) {
    const answer = await interaction.prompt({ type: 'secret', message: 'Enter fake API key' });
    const key = answer.trim();
    if (key.startsWith('FAIL-')) throw new Error(`Fake login rejected ${key}`);
    return { type: 'api_key', key };
  },
};

export function token(access: string, refresh = 'refresh'): OAuthCredential {
  return { type: 'oauth', access, refresh, expires: Date.now() + 3_600_000 };
}

export function oauthAuth(log: string[] = []): OAuthAuth {
  return {
    name: 'Test OAuth',
    async login(interaction) {
      log.push('oauth');
      interaction.notify({ type: 'auth_url', url: 'https://example.invalid/auth' });
      const code = await interaction.prompt({ type: 'manual_code', message: 'Paste code' });
      return token(`access-${code}`, `refresh-${code}`);
    },
    async refresh(credential) {
      return credential;
    },
    async toAuth(credential) {
      return { apiKey: credential.access };
    },
  };
}

export function fakeProvider(id: string, auth: ProviderAuth): Provider {
  const base = fauxProvider({ provider: id, models: [{ id: 'm' }] }).provider;
  return { ...base, name: id, auth };
}

export function scriptedInteraction(answers: string[] = []) {
  let index = 0;
  const prompts: AuthPrompt[] = [];
  const events: AuthEvent[] = [];
  const interaction: AuthInteraction = {
    async prompt(prompt) {
      prompts.push(prompt);
      const answer = answers[index++];
      if (answer !== undefined) return answer;
      return prompt.type === 'select' ? (prompt.options[0]?.id ?? '') : '';
    },
    notify(event) {
      events.push(event);
    },
  };
  return { interaction, prompts, events };
}

export function runAuth(env: NodeJS.ProcessEnv, provider: string) {
  return runChild(
    env,
    `import {slopq} from '${import.meta.resolve('@slopq/cli')}';
    await slopq.login(${JSON.stringify(provider)}, {async prompt(){return 'CODE';},notify(){}});`,
  );
}
