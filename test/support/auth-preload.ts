import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import type { OAuthAuth, Provider } from '@earendil-works/pi-ai';

import { builtins } from '../../packages/cli/src/models.ts';
import { fakeKey as apiKey, fakeProvider, oauthAuth, token } from './auth-fixture.ts';

const oauth: OAuthAuth = {
  ...oauthAuth(),
  name: 'Fake OAuth',
  async login(interaction) {
    interaction.notify({
      type: 'info',
      message: 'Fake \x1b[31minfo\x1b[39m',
      links: [{ label: 'Docs', url: 'https://example.invalid/docs?x=1&y=2' }],
    });
    const method = await interaction.prompt({
      type: 'select',
      message: 'Select login method',
      options: [
        { id: 'manual', label: 'Manual code' },
        { id: 'other', label: 'Other', description: 'ignored option' },
      ],
    });
    if (method !== 'manual') throw new Error(`Unexpected method: ${method}`);
    const label = await interaction.prompt({ type: 'text', message: 'Account label' });
    interaction.notify({
      type: 'auth_url',
      url: 'https://example.invalid/auth?keep=1&x=2',
      instructions: 'Finish \x1b[31msign-in\x1b[39m.',
    });
    interaction.notify({
      type: 'device_code',
      userCode: 'ABCD-1234',
      verificationUri: 'https://example.invalid/device',
    });
    const code = await interaction.prompt({
      type: 'manual_code',
      message: 'Paste authorization code',
      placeholder: 'code#state',
    });
    interaction.notify({ type: 'progress', message: 'Exchanging code...' });
    return token(`access-${label}-${code}`, `refresh-${code}`);
  },
};

const callback: OAuthAuth = {
  ...oauthAuth(),
  name: 'Callback OAuth',
  async login(interaction) {
    interaction.notify({ type: 'auth_url', url: 'https://example.invalid/auth' });
    const manual = new AbortController();
    const pending = interaction
      .prompt({
        type: 'manual_code',
        message: 'Paste code while waiting',
        signal: manual.signal,
      })
      .then(
        (value) => ({ type: 'manual', value }),
        (error) => ({ type: 'manual-error', error }),
      );
    const result = await Promise.race([
      // Delay the callback while the manual prompt is pending.
      sleep(80, { type: 'callback', value: 'callback' }),
      pending,
    ]);
    manual.abort();
    await pending;
    if (result.type !== 'callback')
      throw new Error(`Expected callback result: ${JSON.stringify(result)}`);
    const note = await interaction.prompt({ type: 'text', message: 'After callback' });
    return token(`callback-${note}`, 'callback-refresh');
  },
};

function deviceOAuth(id: string): OAuthAuth {
  return {
    ...oauthAuth(),
    name: `${id} OAuth`,
    async login(interaction, options) {
      const idValue = options?.getDeviceId?.();
      if (!idValue) throw new Error('Missing device ID');
      console.log(idValue);
      await interaction.prompt({ type: 'manual_code', message: 'Paste device code' });
      return token(`device-${idValue}`, 'device-refresh');
    },
  };
}

const gatePath = process.env.AUTH_GATE;
const inputLog = process.env.AUTH_INPUT_LOG;

if (inputLog) {
  const stdin = process.stdin;
  let raw = '';
  const emit = stdin.emit;
  stdin.emit = function (this: typeof stdin, event: string | symbol, ...args: unknown[]) {
    const result = emit.call(this, event, ...args);
    if (event === 'data') {
      raw += String(args[0]);
      appendFileSync(inputLog, raw);
    }
    return result;
  } as typeof stdin.emit;
}

async function waitForGate(signal?: AbortSignal) {
  if (!gatePath) throw new Error('AUTH_GATE is missing');
  while (!existsSync(gatePath)) {
    if (signal?.aborted) return;
    await sleep(10);
  }
}

const delayed: OAuthAuth = {
  ...oauthAuth(),
  name: 'Delayed OAuth',
  async login(interaction) {
    const first = await interaction.prompt({ type: 'secret', message: 'First secret' });
    interaction.notify({ type: 'progress', message: 'Waiting between prompts' });
    await waitForGate(interaction.signal);
    const second = await interaction.prompt({ type: 'secret', message: 'Second secret' });
    return token(`first-${first}-second-${second}`);
  },
};

const waiting: OAuthAuth = {
  ...oauthAuth(),
  name: 'Waiting OAuth',
  async login(interaction) {
    interaction.notify({
      type: 'device_code',
      userCode: 'WAIT-1234',
      verificationUri: 'https://example.invalid/device',
    });
    await new Promise((_, reject) => {
      if (interaction.signal.aborted) return reject(new Error('Login cancelled'));
      interaction.signal.addEventListener('abort', () => reject(new Error('Login cancelled')), {
        once: true,
      });
    });
    throw new Error('Waiting login was not cancelled');
  },
};

const markers: OAuthAuth = {
  ...oauthAuth(),
  name: 'Marker OAuth',
  async login(interaction) {
    const visible = await interaction.prompt({ type: 'text', message: 'Visible value' });
    const hidden = await interaction.prompt({ type: 'manual_code', message: 'Hidden value' });
    return token(`${visible}:${hidden}`);
  },
};

const carry: OAuthAuth = {
  ...oauthAuth(),
  name: 'Carry OAuth',
  async login(interaction) {
    const hidden = await interaction.prompt({ type: 'secret', message: 'Carry hidden' });
    const visible = await interaction.prompt({ type: 'text', message: 'Carry visible' });
    return token(`${hidden}:${visible}`);
  },
};

const undo: OAuthAuth = {
  ...oauthAuth(),
  name: 'Undo OAuth',
  async login(interaction) {
    const manual = new AbortController();
    const pending = interaction
      .prompt({
        type: 'secret',
        message: 'Undo hidden',
        signal: manual.signal,
      })
      .then(
        (value) => ({ type: 'value', value }),
        (error) => ({ type: 'error', error }),
      );
    await waitForGate(interaction.signal);
    manual.abort();
    const result = await pending;
    if (result.type !== 'error')
      throw new Error(`Expected cancellation: ${JSON.stringify(result)}`);
    const note = await interaction.prompt({ type: 'text', message: 'Undo visible' });
    return token(note);
  },
};

const entries: Provider[] = [
  { ...fakeProvider('both', { apiKey, oauth }), name: 'Both' },
  { ...fakeProvider('carry', { oauth: carry }), name: 'Carry' },
  { ...fakeProvider('undo', { oauth: undo }), name: 'Undo' },
  { ...fakeProvider('delayed', { oauth: delayed }), name: 'Delayed' },
  { ...fakeProvider('waiting', { oauth: waiting }), name: 'Waiting' },
  { ...fakeProvider('markers', { oauth: markers }), name: 'Markers' },
  { ...fakeProvider('device-a', { oauth: deviceOAuth('device-a') }), name: 'Device A' },
  { ...fakeProvider('device-b', { oauth: deviceOAuth('device-b') }), name: 'Device B' },
  { ...fakeProvider('api-only', { apiKey }), name: 'API only' },
  { ...fakeProvider('callback', { oauth: callback }), name: 'Callback' },
];

const previous = builtins.providers;
builtins.providers = () => [...previous(), ...entries];
