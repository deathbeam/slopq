import {
  contentText,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
} from '@earendil-works/pi-ai';

import { builtins } from '../../packages/cli/src/models.ts';

export const faux = fauxProvider({
  tokensPerSecond: Number(process.env.FAUX_TOKENS_PER_SECOND) || undefined,
  models: [
    { id: 'faux-1', reasoning: true },
    { id: 'faux-2', reasoning: true },
  ],
});

builtins.providers = () => [faux.provider];

const echo: FauxResponseFactory = ({ messages }) => {
  const last = messages.at(-1);
  if (!last) throw new Error('Expected a prompt');
  faux.appendResponses([echo]);
  return fauxAssistantMessage([fauxThinking('private'), fauxText(contentText(last.content))]);
};

faux.setResponses(process.env.FAUX_RESPONSES ? JSON.parse(process.env.FAUX_RESPONSES) : [echo]);
