import { createSlopq, type Slopq } from './api.ts';

export const slopq: Slopq = createSlopq();

export type {
  LogOptions,
  ExtensionContext,
  ExtensionData,
  InventoryOptions,
  ListSessionsOptions,
  NewOptions,
  NextRequest,
  PromptOptions,
  RunOptions,
  SearchMatch,
  SearchMessageMatch,
  SearchResult,
  SendOptions,
  SessionListUpdate,
  SessionOperation,
  Slopq,
  SlopqContext,
} from './api.ts';

export type { LoginOptions } from './auth.ts';
export { parseWhen } from './date.ts';

export type {
  CommandExamples,
  Completion,
  CompletionFunction,
  CompletionItem,
  CompletionKind,
} from './commands.ts';

export {
  cwdOption,
  sessionArgument,
  withCompletion,
  withExamples,
  withSignal,
} from './commands.ts';

export type { CommandCompletion, CompletionSuggestion, Commands } from './completion.ts';
export { createCommands } from './completion.ts';

export { isMissing, parseModel, readSettings, requireDirectory, resolvePath } from './config.ts';

export type {
  BeforeModelCallContext,
  CommandContext,
  CommandRegistrar,
  ExtensionAPI,
  ExtensionHooks,
  ExtensionTool,
  RegisteredCommand,
  SystemPromptContext,
  SystemPromptUpdate,
} from './extensions.ts';

export type { FileLockOptions } from './lock.ts';
export { withFileLock } from './lock.ts';
export { loadImage, type LoadImageOptions } from './image.ts';
export { readStoredImage, withoutImageData } from './log.ts';
export type { ListModelsOptions } from './models.ts';
export type { InstallOptions, PackageOptions } from './packages.ts';

export {
  agentDirs,
  agentsDir,
  type AgentInfo,
  projectDirs,
  readMarkdown,
  walkFiles,
} from './project.ts';

export type { AttemptEnd } from './retry.ts';
export { attemptStream, streamWithRetry } from './retry.ts';

export type {
  LogType,
  Notice,
  RemovedSession,
  Sender,
  Session,
  SessionDetails,
  SetSessionOptions,
  SessionConfig,
  SessionEvent,
  SessionMessage,
  NewSessionOptions,
  SessionOptions,
  SessionState,
  SessionSummary,
  TranscriptUpdate,
} from './session.ts';

export { sessionData } from './session.ts';

export { displayPath, oneLine, sanitizeText, sessionSubject, table } from './text.ts';
export { formatTokens, shortenText } from './transcript.ts';

export { appendTruncationNote, createOutputCollector } from './truncate.ts';
