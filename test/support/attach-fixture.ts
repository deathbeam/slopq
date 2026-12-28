import { appendFileSync, existsSync, readFileSync } from 'node:fs';

import { builtinProviders } from '@earendil-works/pi-ai/providers/all';

import { builtins } from '../../packages/slopq/src/models.ts';
import { fakeKey, fakeProvider } from './auth-fixture.ts';

const previous = builtins.providers;
builtins.providers = () => [
  ...builtinProviders(),
  ...previous(),
  { ...fakeProvider('fake', { apiKey: fakeKey }), name: 'Fake' },
];

globalThis.fetch = async (input) => {
  const url = String(input);
  const log = process.env.TUI_FETCH_LOG;
  if (log) appendFileSync(log, `${url}\n`);
  if (url !== 'https://api.mistral.ai/v1/models') throw new Error(`Unexpected fetch: ${url}`);
  const modePath = process.env.TUI_FETCH_MODE;
  const mode = modePath && existsSync(modePath) ? readFileSync(modePath, 'utf8') : 'ok';
  if (mode === 'fail')
    return new Response(`401 body echoes ${process.env.MISTRAL_API_KEY}`, { status: 401 });
  return new Response(
    JSON.stringify({
      data: [
        {
          id: 'pty-new',
          name: 'PTY New',
          max_context_length: 128000,
          capabilities: { completion_chat: true },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};
