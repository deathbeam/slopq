import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AuthInteraction, Models } from '@earendil-works/pi-ai';

import { isMissing, stateDir } from './config.ts';

export interface LoginOptions {
  apiKey?: boolean;
}

function deviceId() {
  const dir = stateDir();
  const path = join(dir, 'device-id');
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const tmp = join(dir, `.device-id.${id}.tmp`);
  writeFileSync(tmp, id, { mode: 0o600 });
  renameSync(tmp, path);
  return id;
}

export async function login(
  registry: Models,
  providerId: string,
  interaction: AuthInteraction,
  options: LoginOptions = {},
): Promise<void> {
  const type =
    !options.apiKey && registry.getProvider(providerId)?.auth.oauth ? 'oauth' : 'api_key';
  const secrets: string[] = [];
  const securedInteraction: AuthInteraction = {
    signal: interaction.signal,
    prompt: async (request) => {
      const answer = await interaction.prompt(request);
      if (request.type === 'secret' || request.type === 'manual_code') {
        const secret = answer.trim();
        if (secret) secrets.push(secret);
      }
      return answer;
    },
    notify: (event) => interaction.notify(event),
    ...(typeof interaction.catchRedirect === 'function' && {
      catchRedirect: interaction.catchRedirect.bind(interaction),
    }),
  };
  try {
    await registry.login(providerId, type, securedInteraction, { getDeviceId: deviceId });
  } catch (error) {
    if (interaction.signal?.aborted) throw error;
    const original = error instanceof Error ? error.message : String(error);
    let message = original;
    for (const secret of secrets) message = message.replaceAll(secret, '[redacted]');
    if (message === original) throw error;
    const safeError = new Error(message);
    if (error instanceof Error) safeError.name = error.name;
    throw safeError;
  }
}

export async function logout(providerId: string): Promise<void> {
  if (typeof providerId !== 'string' || !providerId) throw new Error('Expected provider ID');
  const { createRegistry } = await import('./models.ts');
  await createRegistry().logout(providerId);
}
