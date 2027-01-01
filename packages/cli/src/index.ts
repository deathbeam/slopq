import { createSlopq, type Slopq } from './api.ts';

export const slopq: Slopq = createSlopq();

export type {
  ExtensionContext,
  ExtensionData,
  NextRequest,
  SearchMatch,
  SearchMessageMatch,
  SearchResult,
  SessionListUpdate,
  Slopq,
  SlopqContext,
} from './api.ts';

export type { LoginOptions } from './auth.ts';
export { parseWhen } from './date.ts';

export type { Completion, CompletionFunction, CompletionItem, CompletionKind } from './commands.ts';

export {
  cwdOption,
  sessionArgument,
  withCompletion,
  withExamples,
  withSignal,
} from './commands.ts';

export type { CommandCompletion, CompletionSuggestion, Commands } from './commands.ts';
export { createCommands } from './commands.ts';

export {
  isMissing,
  parseModel,
  readSettings,
  requireDirectory,
  resolvePath,
  suggestFolders,
} from './config.ts';

export type {
  BeforeModelCallContext,
  CommandContext,
  ExtensionAPI,
  ExtensionHooks,
  ExtensionTool,
  RegisteredCommand,
  SystemPromptContext,
  SystemPromptUpdate,
} from './extensions.ts';

export { withFileLock } from './lock.ts';
export { loadImage, readStoredImage, withoutImageData } from './image.ts';

export {
  agentsDir,
  type AgentInfo,
  findAgentFiles,
  projectDirs,
  readAgent,
  readMarkdown,
} from './agents.ts';

export type { AttemptEnd } from './retry.ts';
export { attemptStream, streamWithRetry } from './retry.ts';

export type {
  LogType,
  Notice,
  RemovedSession,
  RunResult,
  Sender,
  Session,
  SessionDetails,
  SessionEvent,
  SessionMessage,
  SessionResult,
  SessionState,
  SessionSummary,
  TranscriptUpdate,
} from './session.ts';

export { sessionData } from './session.ts';

export { displayPath, oneLine, sanitizeText, sessionSubject, table } from './text.ts';
export { formatTokens, shortenText } from './transcript.ts';

export { createOutputCollector } from './truncate.ts';
