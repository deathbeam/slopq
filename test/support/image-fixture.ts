import { appendFileSync } from 'node:fs';

import { contentText, type FauxResponseFactory, fauxAssistantMessage } from '@earendil-works/pi-ai';

import { faux } from './faux.ts';

const respond: FauxResponseFactory = ({ messages }) => {
  faux.appendResponses([respond]);
  const log = process.env.FAUX_REQUEST_LOG;
  if (log) appendFileSync(log, `${JSON.stringify(messages)}\n`);
  const last = messages.at(-1);
  return fauxAssistantMessage(contentText(last?.content ?? ''));
};

faux.setResponses([respond]);
