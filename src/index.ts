import { createSlopq, type Slopq } from './api.ts';

export const slopq: Slopq = createSlopq();

export type {
  EventsOptions,
  InventoryOptions,
  ListSessionsOptions,
  RunOptions,
  Slopq,
  SlopqContext,
} from './api.ts';

export type { LoginOptions } from './auth.ts';
export { parseWhen } from './date.ts';
export type { CompletionKind } from './commands.ts';
export { alignedRows, withCompletionKind } from './commands.ts';
export { isMissing, readSettings } from './config.ts';

export type {
  CommandContext,
  CommandRegistrar,
  ExtensionAPI,
  ExtensionContext,
  ExtensionHooks,
  ExtensionTool,
} from './extensions.ts';

export { loadImage } from './image.ts';
export type { FileLockOptions } from './lock.ts';
export { withFileLock } from './lock.ts';
export type { ListModelsOptions } from './models.ts';
export type { AgentInfo, SkillInfo } from './project.ts';
export { emptyEvent, hasOutput, isAborted, isRetryableError, markComboRetryable } from './retry.ts';

export type {
  Session,
  SessionConfig,
  SessionEvent,
  SessionMessage,
  SessionOptions,
  SessionState,
  SessionSummary,
} from './session.ts';

export { parseModel, providerData } from './session.ts';
export { disappeared } from './runner.ts';

export { formatTokens, hasContent, oneLine, sanitizeText, sessionSubject } from './text.ts';

export { appendTruncationNote, createOutputCollector } from './truncate.ts';
