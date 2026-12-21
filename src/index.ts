import { createSlopq, type Slopq } from './slopq.ts';

export type { AgentInfo, SkillInfo } from './context.ts';
export type { ExtensionAPI, ExtensionContext, ExtensionHooks, ExtensionTool } from './extension.ts';
export type {
  Session,
  SessionConfig,
  SessionEvent,
  SessionMessage,
  SessionOptions,
  SessionStatus,
  SessionSummary,
} from './session.ts';
export type { ContextOptions, EventsOptions, RunOptions, Slopq } from './slopq.ts';

export const slopq: Slopq = createSlopq();
