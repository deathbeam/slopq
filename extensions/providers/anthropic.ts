// Vendored and adapted from https://github.com/gotgenes/pi-anthropic-auth
// (@gotgenes/pi-anthropic-auth 3.9.0), MIT, Copyright Christopher D. Lasher.
// Modified for slopq: host-independent modules are inlined and simplified for one extension adapter.
import type {
  Api,
  AssistantMessageEventStream,
  FetchFunction,
  Model,
  Provider,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ExtensionAPI } from 'slopq';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type TextBlock = {
  type: string;
  text: string;
  cache_control?: unknown;
  [key: string]: unknown;
};

// ===== anthropic-message.ts =====

/**
 * Loose structural types for the Anthropic `messages[]` entries this extension
 * reads when building the billing header.
 */

/** A content block inside a message's `content` array. */
export type MessageBlock = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

/** One entry of an Anthropic request's `messages` array. */
export type MessageParam = {
  role?: string;
  content?: string | MessageBlock[];
  [key: string]: unknown;
};

// ===== process-environment.ts =====

/** A read-only view of environment variables, as `process.env` holds them. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The host's process environment, or an empty one on a runtime without
 * `process`, such as a Cloudflare Worker without Node compat (Issue #94).
 *
 * Every `PI_ANTHROPIC_AUTH_*` read goes through here, so a runtime without
 * `process` gets the defaults instead of a `ReferenceError`.
 */
export function processEnvironment(): Environment {
  return typeof process === 'undefined' ? {} : process.env;
}

// ===== billing-header.ts =====

// ---------------------------------------------------------------------------
// Billing header construction
//
// The `x-anthropic-billing-header` system block identifies the request as
// Claude Code usage.  Without it, Anthropic classifies an OAuth request as
// third-party app usage and rejects it with a 400 disguised as
// "You're out of extra usage."
//
// The recipe below must match what Anthropic's backend expects.  The version
// is a parameter rather than a module constant so the transport can rebuild
// the same header at a different version (see `src/claude-code-version.ts`).
//
// Hashing uses Web Crypto rather than `node:crypto`; its bytes match
// `createHash("sha256")` over the same string.
// ---------------------------------------------------------------------------

/** Salt used in the billing header suffix hash. */
export const BILLING_HEADER_SALT = '59cf53e54c78';

/** Character positions sampled from the first user message for the billing hash. */
export const BILLING_HEADER_POSITIONS = [4, 7, 20] as const;

/**
 * Entrypoint label in the billing header (`cc_entrypoint`).
 *
 * Claude Code sends `sdk-cli` from print mode (`claude -p`) and `cli` from
 * its interactive app (observed on 2.1.309).  `sdk-cli` seems the closer fit
 * for a program driving the model.  See Issue #83 before changing this.
 */
export const DEFAULT_CLAUDE_CODE_ENTRYPOINT = 'sdk-cli';

/** Prefix every billing header carries, used to detect an already-shaped block. */
export const BILLING_HEADER_MARKER = 'x-anthropic-billing-header:';

/**
 * Returns the text of the first user message, which seeds the billing hash.
 *
 * Returns the empty string when the payload carries no user message with text
 * content; callers treat that as "no billing header to build".
 */
export function getFirstUserText(messages: MessageParam[]): string {
  const firstUserMessage = messages.find((message) => message.role === 'user');
  if (!firstUserMessage) return '';

  if (typeof firstUserMessage.content === 'string') {
    return firstUserMessage.content;
  }

  if (!Array.isArray(firstUserMessage.content)) {
    return '';
  }

  const firstTextBlock = firstUserMessage.content.find(
    (block) => block.type === 'text' && typeof block.text === 'string',
  );

  return typeof firstTextBlock?.text === 'string' ? firstTextBlock.text : '';
}

/**
 * Builds the `x-anthropic-billing-header` value for a request.
 *
 * Returns `undefined` when there is no first user text to hash, since the
 * header's `cch` field is derived from it.
 */
export async function buildBillingHeaderValue(
  messageText: string,
  claudeCodeVersion: string,
): Promise<string | undefined> {
  if (!messageText) {
    return undefined;
  }

  const cch = (await sha256Hex(messageText)).slice(0, 5);
  const sampledCharacters = BILLING_HEADER_POSITIONS.map((index) => messageText[index] || '0').join(
    '',
  );
  const suffix = (
    await sha256Hex(`${BILLING_HEADER_SALT}${sampledCharacters}${claudeCodeVersion}`)
  ).slice(0, 3);

  return [
    BILLING_HEADER_MARKER,
    `cc_version=${claudeCodeVersion}.${suffix};`,
    `cc_entrypoint=${DEFAULT_CLAUDE_CODE_ENTRYPOINT};`,
    `cch=${cch};`,
  ].join(' ');
}

/** Lowercase hex SHA-256 of the string's UTF-8 bytes. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ===== claude-code-version.ts =====

// ---------------------------------------------------------------------------
// Claude Code version
//
// Anthropic gates newly released models on a minimum Claude Code version and
// rejects OAuth requests below it with `error_code: claude_code_version_too_old`.
// The version this extension reports in its billing header is what Anthropic
// keys on, so this module decides whether a new model works at all.
//
// There is no upstream source to import the pin from -- pi-ai's own
// `claudeCodeVersion` is module-private.  Check the current release with
// `npm view @anthropic-ai/claude-code version`, and confirm it even when a
// value is handed to you.  Do not read it from a local `claude --version`:
// the `stable` dist-tag lags `latest` (2.1.267 vs 2.1.280 on 2026-09-22), so
// a local install is frequently *below* the floor Anthropic requires for new
// models.
//
// Known floors: claude-fable-5-1 requires >= 2.1.251; claude-opus-5-5
// requires >= 2.1.280.  claude-sonnet-5-5 accepts 2.1.280 with no rejection
// (measured live on pi 0.99.1; no floor named).
// ---------------------------------------------------------------------------

/**
 * Claude Code version string embedded in the billing header.
 *
 * **Must be kept in sync with the current Claude Code release.**
 * Update this value when a new Claude Code version ships.  If it drifts
 * too far from what Anthropic expects, OAuth requests may be rejected or
 * counted incorrectly.
 */
export const CLAUDE_CODE_VERSION = '2.1.323';

/**
 * Environment variable that overrides {@link CLAUDE_CODE_VERSION}.
 *
 * Anthropic gates new models on a minimum Claude Code version (for example,
 * `claude-opus-5-5` requires >= 2.1.280).  When Anthropic raises that floor
 * faster than this package publishes a release, this override unblocks users
 * without editing `claude-code-version.ts` inside `node_modules`.
 */
export const CLAUDE_CODE_VERSION_ENV = 'PI_ANTHROPIC_AUTH_CLAUDE_CODE_VERSION';

const CLAUDE_CODE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * Resolves the Claude Code version used in the billing header.
 *
 * Returns {@link CLAUDE_CODE_VERSION} unless {@link CLAUDE_CODE_VERSION_ENV} is
 * set to a non-empty value.  The override must be a bare `X.Y.Z` version: it is
 * embedded in a salted hash suffix, so a value Claude Code would never emit
 * produces a billing header that does not match any real client.  A malformed
 * value throws rather than falling back, so a typo surfaces loudly instead of
 * silently sending the bundled version the user was trying to replace.
 */
export function resolveClaudeCodeVersion(environment: Environment = processEnvironment()): string {
  const configuredVersion = environment[CLAUDE_CODE_VERSION_ENV]?.trim();
  if (!configuredVersion) {
    return CLAUDE_CODE_VERSION;
  }
  if (!CLAUDE_CODE_VERSION_PATTERN.test(configuredVersion)) {
    throw new Error(
      `${CLAUDE_CODE_VERSION_ENV} must be a bare X.Y.Z version, received ${JSON.stringify(configuredVersion)}`,
    );
  }
  return configuredVersion;
}

/**
 * Reports whether an explicit {@link CLAUDE_CODE_VERSION_ENV} override is set.
 *
 * An override is absolute: `src/billing-version-sync.ts` consults this to
 * leave a user's pin alone rather than raising it from Pi's reported version.
 */
export function hasClaudeCodeVersionOverride(
  environment: Environment = processEnvironment(),
): boolean {
  return Boolean(environment[CLAUDE_CODE_VERSION_ENV]?.trim());
}

/**
 * Matches the `claude-cli/X.Y.Z` token in a `user-agent` header.
 *
 * The leading boundary keeps `notclaude-cli/2.1.280` from matching, and the
 * trailing boundary rejects a version with extra components.
 */
const CLAUDE_CLI_USER_AGENT_PATTERN = /(?:^|\s)claude-cli\/(\d+\.\d+\.\d+)(?=\s|$)/;

/**
 * Reads the Claude Code version out of Pi's own `user-agent` header.
 *
 * Pi's built-in Anthropic transport sends `user-agent: claude-cli/<version>`
 * from a module-private constant, so this header is the only runtime handle on
 * the version Pi believes it is.  Returns `undefined` when the header is
 * absent, belongs to another client, or carries a version this package would
 * not emit itself.
 */
export function readClaudeCliVersion(userAgent: string | null | undefined): string | undefined {
  if (!userAgent) {
    return undefined;
  }
  return CLAUDE_CLI_USER_AGENT_PATTERN.exec(userAgent)?.[1];
}

/**
 * Returns whichever of two `X.Y.Z` versions is higher, comparing numerically.
 *
 * `baseline` wins ties and wins outright when `candidate` is absent or is not
 * a bare `X.Y.Z` version: an unparseable upstream signal must never lower the
 * version this package reports.
 */
export function higherVersion(baseline: string, candidate: string | undefined): string {
  if (!candidate || !CLAUDE_CODE_VERSION_PATTERN.test(candidate)) {
    return baseline;
  }

  const baselineParts = baseline.split('.').map(Number);
  const candidateParts = candidate.split('.').map(Number);

  for (let index = 0; index < candidateParts.length; index += 1) {
    const baselinePart = baselineParts[index] ?? 0;
    const candidatePart = candidateParts[index] ?? 0;
    if (candidatePart !== baselinePart) {
      return candidatePart > baselinePart ? candidate : baseline;
    }
  }

  return baseline;
}

/**
 * The highest Claude Code version Anthropic has demanded this process.
 *
 * `src/billing-version-sync.ts` teaches it the floor named in a
 * `claude_code_version_too_old` rejection, and applies it to every later
 * request, so only the first request after a floor rise pays the rejected
 * round trip.  One floor serves every model: a floor Anthropic names is a
 * released Claude Code version, which real Claude Code sends to every model.
 */
export interface LearnedClaudeCodeFloor {
  /** Raises the floor; a lower, equal, or unparseable version is ignored. */
  learn(version: string): void;
  /** Returns `version` raised to the learned floor, if one has been learned. */
  applyTo(version: string): string;
}

export function createLearnedClaudeCodeFloor(): LearnedClaudeCodeFloor {
  let learned: string | undefined;

  return {
    learn(version) {
      if (!CLAUDE_CODE_VERSION_PATTERN.test(version)) return;
      learned = learned ? higherVersion(learned, version) : version;
    },
    applyTo(version) {
      return higherVersion(version, learned);
    },
  };
}

// ===== version-rejection.ts =====

// ---------------------------------------------------------------------------
// `claude_code_version_too_old` rejections
//
// Anthropic rejects an OAuth request for a gated model with a 400 whose
// `error.details.error_code` is `claude_code_version_too_old` and whose
// message names the required floor:
//
//   "Claude Code 2.1.260 does not support this model; version 2.1.280 or
//    newer is required. ..."
//
// Measured on 2026-09-23 across both gated models (n=4), the floor is always
// named this way and is inclusive.  The wording is a convention, not a
// contract, so an unparseable floor degrades to a hint rather than a guess.
// ---------------------------------------------------------------------------

const CLAUDE_CODE_VERSION_TOO_OLD = 'claude_code_version_too_old';

/** Matches the floor Anthropic names, not the rejected version before it. */
const REQUIRED_VERSION_PATTERN = /version (\d+\.\d+\.\d+) or newer is required/;

const HINT_PREFIX = '[anthropic]';

const CURRENT_RELEASE =
  'the current Claude Code release (npm view @anthropic-ai/claude-code dist-tags)';

/** A parsed `claude_code_version_too_old` rejection body. */
export interface ClaudeCodeVersionRejection {
  /** The floor Anthropic named, when its message carries a parseable one. */
  readonly requiredVersion: string | undefined;
  /**
   * Returns the same error body with `hint` appended to `error.message`.
   *
   * Every other field — `type`, `error.type`, `error.details.error_code`,
   * `request_id` — is preserved, so consumers keyed on them are unaffected.
   */
  withHint(hint: string): string;
}

/** Why automatic recovery could not turn a rejection into a success. */
export type RecoveryHintReason =
  | {
      /** An explicit env override is absolute, so recovery never runs. */
      kind: 'override';
      overrideVersion: string;
      requiredVersion: string | undefined;
    }
  | {
      /** The billing header already met the floor; Pi's own version did not. */
      kind: 'upgrade-pi';
      sentVersion: string;
    }
  | {
      /** No retry was possible, or the retry was rejected too. */
      kind: 'set-override';
      requiredVersion: string | undefined;
    }
  | {
      /**
       * The request carried no billing header, so Anthropic read Pi's own
       * `claude-cli` user-agent, which neither the pin nor the override changes.
       */
      kind: 'no-billing-header';
      userAgentVersion: string | undefined;
    };

/**
 * Parses a response body as a `claude_code_version_too_old` rejection.
 *
 * Returns `undefined` for anything else — a non-JSON body, another error
 * code, or a body with no `error` object — so the caller leaves that response
 * untouched.
 */
export function readClaudeCodeVersionRejection(
  bodyText: string,
): ClaudeCodeVersionRejection | undefined {
  const body = parseJsonRecord(bodyText);
  const error = body?.error;
  if (!body || !isRecord(error)) return undefined;

  const details = error.details;
  if (!isRecord(details) || details.error_code !== CLAUDE_CODE_VERSION_TOO_OLD) {
    return undefined;
  }

  const message = typeof error.message === 'string' ? error.message : '';

  return {
    requiredVersion: REQUIRED_VERSION_PATTERN.exec(message)?.[1],
    withHint(hint) {
      return JSON.stringify({
        ...body,
        error: { ...error, message: message ? `${message} ${hint}` : hint },
      });
    },
  };
}

/** Renders the user-facing hint appended to an unrecovered rejection. */
export function describeRecoveryHint(reason: RecoveryHintReason): string {
  switch (reason.kind) {
    case 'override':
      return `${HINT_PREFIX} ${CLAUDE_CODE_VERSION_ENV}=${reason.overrideVersion} is sent verbatim; raise it to ${
        reason.requiredVersion ? `${reason.requiredVersion} or newer` : CURRENT_RELEASE
      }, or unset it to let anthropic recover automatically.`;
    case 'upgrade-pi':
      return `${HINT_PREFIX} The billing header already reported ${reason.sentVersion}; this rejection likely comes from the claude-cli user-agent sent by pi-ai. Upgrade slopq.`;
    case 'set-override':
      return `${HINT_PREFIX} Automatic recovery did not succeed; set ${
        reason.requiredVersion
          ? `${CLAUDE_CODE_VERSION_ENV}=${reason.requiredVersion}`
          : `${CLAUDE_CODE_VERSION_ENV} to ${CURRENT_RELEASE}`
      } and retry.`;
    case 'no-billing-header':
      return `${HINT_PREFIX} This request carried no billing header, so Anthropic checked the claude-cli user-agent from pi-ai${
        reason.userAgentVersion ? ` (${reason.userAgentVersion})` : ''
      }. Upgrade slopq.`;
  }
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ===== thread-continuation.ts =====

/**
 * Carrying the billing header on Anthropic message-thread continuations.
 *
 * pi-ai >=1.5.0 sends later turns of a session as `thread: continue`
 * requests holding only the new messages, and builds them after `onPayload`
 * has run, leaving out `system` — where our billing header lives.  Claude
 * Code sends its continuations with `system` cut down to the billing-header
 * block, and Anthropic accepts that block on a continuation: it is outside
 * the thread's fingerprint, and it gates the Claude Code version exactly as
 * on the request that created the thread (measured live, Issue #90).
 */

/** The marker that shows a body may be a continuation, checked before parsing. */
const CONTINUE_MARKER = '"continue"';

/**
 * Returns `body` with `system: [{ type: "text", text: headerText }]` spliced
 * in, when `body` is a message-thread continuation that carries no `system`;
 * otherwise `undefined`.
 *
 * The body is parsed only to decide, never re-serialized: the block is
 * spliced in as text, so every other byte goes out exactly as pi built it.
 * Parsing is what makes the decision sound, because a `"system"` key can also
 * occur inside a `tool_use` input.
 */
export function withBillingBlockOnContinuation(
  body: string,
  headerText: string,
): string | undefined {
  if (!body.startsWith('{') || !body.includes(CONTINUE_MARKER)) {
    return undefined;
  }
  if (!isContinuationWithoutSystem(parseJson(body))) return undefined;

  const block = JSON.stringify({ type: 'text', text: headerText });
  return `{"system":[${block}],${body.slice(1)}`;
}

function isContinuationWithoutSystem(value: unknown): boolean {
  if (!isRecord(value) || Object.hasOwn(value, 'system')) return false;
  return isRecord(value.thread) && value.thread.type === 'continue';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ===== billing-version-sync.ts =====

/**
 * Per-request reconciliation of our `cc_version` with Pi's reported one.
 *
 * Two independent Claude Code version signals reach Anthropic on an OAuth
 * request: Pi's `user-agent: claude-cli/<version>`, and the `cc_version` in
 * the billing header this extension injects.  Anthropic gates new models on
 * the billing header when it is present, so a stale pin blocks a model even
 * when the host Pi is new enough.
 *
 * The bundled pin is a *floor*: when Pi reports a higher version, the
 * billing header is rebuilt at Pi's version on the way out.  When Pi is at or
 * below the pin — pi-ai 0.86.0 and pi 0.87.0 both report 2.1.251 — the
 * request is sent exactly as shaping produced it.
 *
 * When Anthropic raises a model's floor above both Pi and the pin, it rejects
 * the request as `claude_code_version_too_old` and names the floor (Issue
 * #75).  The sync then retries once with the billing header at that floor,
 * and teaches it to the shared {@link LearnedClaudeCodeFloor} so later
 * requests go out at it directly.  Only a 400 is ever read, and only through
 * a clone, so the streaming success path is untouched.
 *
 * pi-ai >=1.5.0 sends later turns of a session as message-thread
 * continuations without `system`.  The sync splices the billing block back
 * into each one, the shape Claude Code sends, so a continuation is raised and
 * recovered like any other request (Issue #90).
 *
 * A rejected request that carried no billing header is neither retried nor
 * learned from: Anthropic gated the user-agent from pi-ai, so the hint says to
 * upgrade slopq (Issue #86).
 */
export interface BillingVersionSync {
  /**
   * Records the payload whose billing header may need rebuilding.
   *
   * Called from the transport's `onPayload`, which runs before `fetch` on the
   * same request, so the two share this object's closure.
   */
  recordRequest(payload: unknown): void;

  /**
   * Drop-in `fetch` that raises `cc_version` to Pi's reported version and
   * recovers from a `claude_code_version_too_old` rejection.
   *
   * Pi's version is only observable here: the `user-agent` header is added by
   * pi-ai's own `createClient`, downstream of every other seam this extension
   * can reach.
   */
  fetch: FetchFunction;
}

export function createBillingVersionSync(
  learnedFloor: LearnedClaudeCodeFloor,
  baseFetch?: FetchFunction,
): BillingVersionSync {
  let firstUserText = '';

  /**
   * The billing header for the recorded conversation at `version`, or
   * `undefined` when no first user text was recorded.
   */
  function headerAt(version: string): Promise<string | undefined> {
    return buildBillingHeaderValue(firstUserText, version);
  }

  /**
   * Returns `body` with its billing header moved from `fromVersion` to
   * `toVersion`, or `undefined` when the body cannot be rebuilt.
   *
   * Every bail-out is deliberate: we never construct a body we cannot verify
   * against the exact header string shaping emitted moments earlier.
   */
  async function rebuildBody(
    body: RequestInit['body'],
    fromVersion: string,
    toVersion: string,
  ): Promise<string | undefined> {
    if (!firstUserText || typeof body !== 'string') return undefined;

    const [fromHeader, toHeader] = await Promise.all([headerAt(fromVersion), headerAt(toVersion)]);
    if (!fromHeader || !toHeader || !body.includes(fromHeader)) {
      return undefined;
    }

    return body.replace(fromHeader, toHeader);
  }

  /**
   * The version this request's billing header should carry: the pin raised
   * to Pi's reported version and to any learned floor.  An explicit user pin
   * is absolute and is never raised.
   */
  function targetVersion(userAgent: string | undefined): string {
    const pinned = resolveClaudeCodeVersion();
    if (hasClaudeCodeVersionOverride()) return pinned;
    return learnedFloor.applyTo(higherVersion(pinned, readClaudeCliVersion(userAgent)));
  }

  const syncFetch = (async (input, init) => {
    const dispatch = baseFetch ?? globalThis.fetch;
    const userAgent = readUserAgent(input, init);
    const { init: sentInit, version: sentVersion } = await prepareOutgoing(init, userAgent);

    const response = await dispatch(input, sentInit);
    const rejection = await readVersionRejection(response);
    if (!rejection) return response;

    // Checked before `planRecovery`, which would learn the floor and blame
    // the override: without our header, Anthropic gated Pi's user-agent, so
    // neither the floor nor the override bears on it.  A retry body always
    // carries the header, so only this first rejection can be header-less.
    if (lacksBillingHeader(sentInit?.body)) {
      return hintedResponse(response, rejection, {
        kind: 'no-billing-header',
        userAgentVersion: readClaudeCliVersion(userAgent),
      });
    }

    const recovery = await planRecovery(rejection, sentInit?.body, sentVersion);
    if (recovery.kind === 'hint') {
      return hintedResponse(response, rejection, recovery.reason);
    }

    await response.body?.cancel();
    const retried = await dispatch(input, { ...sentInit, body: recovery.body });
    const retryRejection = await readVersionRejection(retried);
    if (!retryRejection) return retried;

    // One retry only: a second rejection is explained, never chased.
    const second = await planRecovery(retryRejection, recovery.body, recovery.requiredVersion);
    return hintedResponse(
      retried,
      retryRejection,
      second.kind === 'hint'
        ? second.reason
        : { kind: 'set-override', requiredVersion: second.requiredVersion },
    );
  }) as FetchFunction;

  /**
   * The request as it goes out, and the version its billing header carries.
   *
   * A message-thread continuation first gets the billing block at the pin,
   * so it then takes the same path as every other request: the header is
   * raised from the pin to {@link targetVersion} when that can be verified,
   * and otherwise goes out at the pin.
   */
  async function prepareOutgoing(
    init: RequestInit | undefined,
    userAgent: string | undefined,
  ): Promise<{ init: RequestInit | undefined; version: string }> {
    const pinned = resolveClaudeCodeVersion();
    const attached = await attachToContinuation(init?.body, pinned);
    const body = attached ?? init?.body;
    const target = targetVersion(userAgent);
    const upgraded = target === pinned ? undefined : await rebuildBody(body, pinned, target);
    const sentBody = upgraded ?? attached;
    const sentInit = sentBody === undefined ? init : { ...init, body: sentBody };
    // When the upgrade could not be verified, the body still carries the pin.
    return {
      init: sentInit,
      version: upgraded === undefined ? pinned : target,
    };
  }

  /**
   * Returns `body` with the billing block at `version` spliced in, when it is
   * a message-thread continuation without `system` and a header can be built
   * for the recorded conversation; otherwise `undefined`.
   */
  async function attachToContinuation(
    body: RequestInit['body'],
    version: string,
  ): Promise<string | undefined> {
    if (typeof body !== 'string') return undefined;
    const header = await headerAt(version);
    return header === undefined ? undefined : withBillingBlockOnContinuation(body, header);
  }

  /**
   * Decides whether a rejected request can be retried at the floor Anthropic
   * named, and if not, which hint explains why.
   *
   * A named floor is learned even when this request cannot be retried, so the
   * next request goes out at it.  An explicit user pin is absolute, so it is
   * neither retried nor taught to the floor.
   */
  async function planRecovery(
    rejection: ClaudeCodeVersionRejection,
    sentBody: RequestInit['body'],
    sentVersion: string,
  ): Promise<Recovery> {
    const required = rejection.requiredVersion;
    if (hasClaudeCodeVersionOverride()) {
      return hint({
        kind: 'override',
        overrideVersion: resolveClaudeCodeVersion(),
        requiredVersion: required,
      });
    }
    if (!required) return hint({ kind: 'set-override', requiredVersion: undefined });

    learnedFloor.learn(required);
    const body = await rebuildBody(sentBody, sentVersion, required);
    if (body === undefined) {
      return hint({ kind: 'set-override', requiredVersion: required });
    }
    if (higherVersion(sentVersion, required) === sentVersion) {
      return hint({ kind: 'upgrade-pi', sentVersion });
    }
    return { kind: 'retry', body, requiredVersion: required };
  }

  return {
    recordRequest(payload) {
      firstUserText =
        isRecord(payload) && Array.isArray(payload.messages)
          ? getFirstUserText(payload.messages as MessageParam[])
          : '';
    },
    fetch: syncFetch,
  };
}

/**
 * True when a request body provably carries no billing header.
 *
 * No header can be built when the conversation's first user message has no
 * text: shaping adds none, and a message-thread continuation gets none
 * attached.  A body that is not a string cannot be inspected, so it is not
 * reported as header-less.
 */
function lacksBillingHeader(body: RequestInit['body']): boolean {
  return typeof body === 'string' && !body.includes(BILLING_HEADER_MARKER);
}

/**
 * Reads a response as a `claude_code_version_too_old` rejection.
 *
 * Only a 400 is inspected, and only through a clone, so a streaming success
 * response and any other error reach the SDK exactly as received.
 */
async function readVersionRejection(
  response: Response,
): Promise<ClaudeCodeVersionRejection | undefined> {
  if (response.status !== 400) return undefined;
  return readClaudeCodeVersionRejection(await response.clone().text());
}

/** What to do about a `claude_code_version_too_old` rejection. */
type Recovery =
  | { kind: 'retry'; body: string; requiredVersion: string }
  | { kind: 'hint'; reason: RecoveryHintReason };

function hint(reason: RecoveryHintReason): Recovery {
  return { kind: 'hint', reason };
}

/**
 * Rebuilds a rejection with the recovery hint appended to `error.message`.
 *
 * Status and headers are kept, so the SDK still raises the same
 * `BadRequestError` with the same `request-id`.  `content-length` and
 * `content-encoding` are dropped because the new body is decoded and
 * differently sized.
 */
async function hintedResponse(
  response: Response,
  rejection: ClaudeCodeVersionRejection,
  reason: RecoveryHintReason,
): Promise<Response> {
  await response.body?.cancel();
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(rejection.withHint(describeRecoveryHint(reason)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Reads the `user-agent` header off whichever argument carries it. */
function readUserAgent(
  input: Parameters<FetchFunction>[0],
  init: RequestInit | undefined,
): string | undefined {
  const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  return source ? (new Headers(source).get('user-agent') ?? undefined) : undefined;
}

// ===== request-shaping.ts =====

type AnthropicPayload = {
  model?: unknown;
  messages?: unknown;
  system?: unknown;
  stream?: unknown;
  [key: string]: unknown;
};

function isAnthropicMessagesPayload(payload: unknown): payload is AnthropicPayload {
  return (
    isRecord(payload) &&
    typeof payload.model === 'string' &&
    Array.isArray(payload.messages) &&
    typeof payload.stream === 'boolean'
  );
}

/**
 * Coerce a payload's `system` field into an array of text blocks.
 *
 * Anthropic accepts `system` as a bare string, an array of blocks, or nothing
 * at all; callers that need to inspect or rewrite it want one shape.
 */
function normalizeSystemBlocks(system: unknown): TextBlock[] {
  if (Array.isArray(system)) {
    return system.map(normalizeSystemBlock);
  }
  return system == null ? [] : [normalizeSystemBlock(system)];
}

function normalizeSystemBlock(block: unknown): TextBlock {
  if (typeof block === 'string') {
    return { type: 'text', text: block };
  }

  if (isRecord(block) && typeof block.text === 'string') {
    return {
      ...block,
      type: 'text',
      text: block.text,
    };
  }

  return { type: 'text', text: '' };
}

function prependBillingBlock(system: unknown, billingHeader: string | undefined): unknown {
  if (!billingHeader) {
    return system;
  }

  const systemBlocks = normalizeSystemBlocks(system);

  if (systemBlocks.some((block) => block.text.includes(BILLING_HEADER_MARKER))) {
    return systemBlocks;
  }

  const billingBlock: TextBlock = { type: 'text', text: billingHeader };

  return [billingBlock, ...systemBlocks];
}

/**
 * Applies Anthropic Claude Code OAuth shaping to a built provider payload.
 *
 * Billing header construction happens only after the transport seam has
 * confirmed an `sk-ant-oat` OAuth token. Non-Anthropic-messages payloads are
 * returned untouched as a structural guard. The prompt and `messages` pass
 * through unchanged.
 */
export async function shapeAnthropicOAuthPayload(payload: unknown): Promise<unknown> {
  if (!isAnthropicMessagesPayload(payload)) {
    return payload;
  }

  const billingHeader = await buildBillingHeaderValue(
    getFirstUserText(payload.messages as MessageParam[]),
    resolveClaudeCodeVersion(),
  );

  return {
    ...payload,
    system: prependBillingBlock(payload.system, billingHeader),
  };
}

// ===== oauth-transport.ts =====

/**
 * Anthropic Claude Pro/Max OAuth request shaping, as a `streamSimple` wrapper.
 */
/**
 * Anthropic OAuth access tokens are issued with an `sk-ant-oat` prefix.
 *
 * This is the same signal Pi's built-in Anthropic provider uses internally to
 * decide whether to emit Claude Code identity headers, so gating on it keeps
 * our shaping aligned with Pi's own OAuth detection.
 */
const ANTHROPIC_OAUTH_TOKEN_MARKER = 'sk-ant-oat';

/**
 * The `streamSimple` function shape the wrapper returns.
 *
 * It matches `ApiStreamSimpleFunction` from `@earendil-works/pi-ai`, the shape
 * Pi's `ProviderConfig` accepts, and is intentionally wider than a single
 * concrete model type because Pi registers it per `Api`, not per model.
 *
 * `context` is pi-ai's branded `TranscriptContext`, which only
 * `normalizeContext()` produces.  We never read it — the wrapper forwards it
 * to the delegate untouched — but naming the type keeps this signature in step
 * with `provider-composer`'s own declaration, so a future upstream narrowing
 * surfaces as a type error rather than passing silently.
 */
export type AnthropicStreamSimpleDelegate = (
  model: Model<'anthropic-messages'>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export type AnthropicStreamSimple = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Optional collaborators for {@link createAnthropicOAuthStreamSimple}. */
export interface AnthropicOAuthStreamOptions {
  /** Shared owner of the learned Claude Code floor; defaults to a new floor. */
  learnedFloor?: LearnedClaudeCodeFloor;
}

/**
 * Returns true when the resolved API key is an Anthropic OAuth access token.
 *
 * API-key requests (and OAuth tokens for other providers) return false, so the
 * caller leaves their payloads untouched.
 */
export function isAnthropicOAuthToken(apiKey: string | undefined): apiKey is string {
  return typeof apiKey === 'string' && apiKey.includes(ANTHROPIC_OAUTH_TOKEN_MARKER);
}

/** Adds OAuth billing-header shaping and version sync to one request's options. */
function shapeRequestOptions<TOptions extends StreamOptions>(
  options: TOptions | undefined,
  learnedFloor: LearnedClaudeCodeFloor,
): TOptions {
  const isOAuthRequest = isAnthropicOAuthToken(options?.apiKey);
  const callerOnPayload = options?.onPayload;
  const versionSync = isOAuthRequest
    ? createBillingVersionSync(learnedFloor, options?.fetch)
    : undefined;

  const onPayload: SimpleStreamOptions['onPayload'] = async (payload, payloadModel) => {
    const upstream = callerOnPayload
      ? ((await callerOnPayload(payload, payloadModel)) ?? payload)
      : payload;

    if (!isOAuthRequest) {
      return upstream;
    }

    versionSync?.recordRequest(upstream);
    return shapeAnthropicOAuthPayload(upstream);
  };

  return {
    ...options,
    onPayload,
    ...(versionSync ? { fetch: versionSync.fetch } : {}),
  } as TOptions;
}

/**
 * Wraps a pi-ai Anthropic transport with Claude Pro/Max OAuth shaping.
 *
 * OAuth requests get the billing header, version sync, and continuation
 * billing block. API-key requests pass through untouched. A caller's own
 * `onPayload` and `fetch` are composed, not replaced.
 */
export function createAnthropicOAuthStreamSimple(
  delegate: AnthropicStreamSimpleDelegate,
  { learnedFloor = createLearnedClaudeCodeFloor() }: AnthropicOAuthStreamOptions = {},
): AnthropicStreamSimple {
  return (model, context, options) =>
    delegate(
      model as Model<'anthropic-messages'>,
      context,
      shapeRequestOptions(options, learnedFloor),
    );
}

// ===== account-profile.ts =====

/**
 * Claude Code's account profile endpoint.  It answers an OAuth bearer token
 * with the account and organization behind it; an API key gets a 401
 * (measured live, Issue #80).
 */
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const OAUTH_BETA = 'oauth-2025-04-20';
const PROFILE_TIMEOUT_MS = 5000;

/**
 * The fields of the profile response the status report shows.  Every field is
 * `null` when the response omits it or gives it an unexpected type, because
 * the endpoint is undocumented.
 */
export interface AccountProfile {
  organizationType: string | null;
  rateLimitTier: string | null;
  seatTier: string | null;
  subscriptionStatus: string | null;
  hasExtraUsageEnabled: boolean | null;
  /** Identifying: shown only on request. */
  email: string | null;
  /** Identifying: a personal organization is named after the account email. */
  organizationName: string | null;
}

export type AccountLookup =
  | { kind: 'not-oauth' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'profile'; profile: AccountProfile };

/**
 * The credential lookups the account report reads: slopq's `Models.getAuth()`
 * resolves stored OAuth tokens and refreshes them when needed; Pi's
 * `getApiKeyForProvider` is accepted too.
 */
export interface ProviderCredentials {
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
  getAuth?(provider: string): Promise<{ auth?: { apiKey?: string } } | undefined>;
}

/**
 * Looks up the Anthropic account behind a provider's stored OAuth login.
 * Never throws: a provider without an OAuth token is `not-oauth` (and no
 * request is made), and every request failure is `unavailable`.
 */
export async function lookupProviderAccount(
  provider: string,
  credentials: ProviderCredentials,
): Promise<AccountLookup> {
  let token: string | undefined;
  try {
    token = credentials.getApiKeyForProvider
      ? await credentials.getApiKeyForProvider(provider)
      : (await credentials.getAuth?.(provider))?.auth?.apiKey;
  } catch (error) {
    return { kind: 'unavailable', reason: describeFailure(error) };
  }
  if (!isAnthropicOAuthToken(token)) {
    return { kind: 'not-oauth' };
  }
  try {
    const response = await fetch(PROFILE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': OAUTH_BETA,
      },
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { kind: 'unavailable', reason: `HTTP ${response.status}` };
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!isRecord(body)) {
      return { kind: 'unavailable', reason: 'unexpected response' };
    }
    return { kind: 'profile', profile: parseProfile(body) };
  } catch (error) {
    return { kind: 'unavailable', reason: describeFailure(error) };
  }
}

function parseProfile(body: Record<string, unknown>): AccountProfile {
  const account = recordAt(body, 'account');
  const organization = recordAt(body, 'organization');
  return {
    organizationType: stringAt(organization, 'organization_type'),
    rateLimitTier: stringAt(organization, 'rate_limit_tier'),
    seatTier: stringAt(organization, 'seat_tier'),
    subscriptionStatus: stringAt(organization, 'subscription_status'),
    hasExtraUsageEnabled: booleanAt(organization, 'has_extra_usage_enabled'),
    email: stringAt(account, 'email'),
    organizationName: stringAt(organization, 'name'),
  };
}

function describeFailure(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  return error instanceof Error ? error.message : String(error);
}

function recordAt(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key];
  return isRecord(value) ? value : {};
}

function stringAt(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

function booleanAt(source: Record<string, unknown>, key: string): boolean | null {
  const value = source[key];
  return typeof value === 'boolean' ? value : null;
}

// ===== diagnostics.ts =====

/** Version of the upstream pi-anthropic-auth port. */
export const EXTENSION_VERSION = '3.9.0';

/**
 * Diagnostic information surfaced via the `anthropic:status` command.
 */
export interface ExtensionDiagnostics {
  /** Version of the ported pi-anthropic-auth extension. */
  version: string;
}

/** Narrow subset of slopq's command context the status handler uses. */
export interface StatusCommandContext {
  print(text: string): void;
  /** Resolves each provider's stored credential for the account lookup. */
  modelRegistry: ProviderCredentials;
}

/** One provider's account lookup, as the report lists it. */
export interface ProviderAccount {
  provider: string;
  lookup: AccountLookup;
}

/** The accounts block of the report, fetched per invocation. */
export interface AccountsReport {
  accounts: readonly ProviderAccount[];
  /**
   * Whether to show the email and organization name. Off by default so a
   * pasted report does not identify the user.
   */
  includeIdentity: boolean;
}

/** The argument that opts the report in to identifying fields. */
const ACCOUNT_ARGUMENT = '--account';

/**
 * Returns a compact multi-line diagnostics report.
 */
export function formatDiagnosticsReport(
  d: ExtensionDiagnostics,
  accounts?: AccountsReport,
): string {
  return ['anthropic diagnostics', `  version: ${d.version}`, ...formatAccounts(accounts)].join(
    '\n',
  );
}

function formatAccounts(report: AccountsReport | undefined): string[] {
  if (report === undefined) return [];
  return [
    '  accounts:',
    ...report.accounts.map(
      ({ provider, lookup }) =>
        `    ${provider}: ${describeLookup(lookup, report.includeIdentity)}`,
    ),
  ];
}

function describeLookup(lookup: AccountLookup, includeIdentity: boolean): string {
  switch (lookup.kind) {
    case 'not-oauth':
      return 'no OAuth login';
    case 'unavailable':
      return `unavailable (${lookup.reason})`;
    case 'profile':
      return describeProfile(lookup.profile, includeIdentity);
  }
}

function describeProfile(profile: AccountProfile, includeIdentity: boolean): string {
  const parts = [
    ...(includeIdentity ? [describeIdentity(profile)] : []),
    profile.organizationType,
    profile.seatTier && `seat ${profile.seatTier}`,
    profile.rateLimitTier && `rate limit ${profile.rateLimitTier}`,
    profile.subscriptionStatus && `subscription ${profile.subscriptionStatus}`,
    profile.hasExtraUsageEnabled === null
      ? null
      : `extra usage ${profile.hasExtraUsageEnabled ? 'on' : 'off'}`,
  ].filter((part): part is string => Boolean(part));
  return parts.length === 0 ? 'no plan details' : parts.join(', ');
}

function describeIdentity({ email, organizationName }: AccountProfile): string {
  return [email, organizationName && `(${organizationName})`].filter(Boolean).join(' ');
}

/**
 * Returns a command handler that prints the diagnostics report through the
 * slopq command context.
 *
 * @param readDiagnostics Called on every invocation so state read at call time
 *   is reflected.
 */
export function createStatusCommandHandler(
  readDiagnostics: () => ExtensionDiagnostics,
): (args: string, ctx: StatusCommandContext) => Promise<void> {
  return async (args, ctx) => {
    const diagnostics = readDiagnostics();
    const accounts = [
      {
        provider: 'anthropic',
        lookup: await lookupProviderAccount('anthropic', ctx.modelRegistry),
      },
    ];
    const includeIdentity = args.trim().split(/\s+/).includes(ACCOUNT_ARGUMENT);
    ctx.print(formatDiagnosticsReport(diagnostics, { accounts, includeIdentity }));
  };
}

// ===== extension entry =====

/**
 * Replaces both provider stream entry points while preserving every other
 * member. Anthropic messages requests get OAuth shaping on the original
 * method; other APIs pass through untouched.
 */
function wrapProvider(provider: Provider, learnedFloor: LearnedClaudeCodeFloor): Provider {
  const originalStream = provider.stream.bind(provider);
  const originalStreamSimple = provider.streamSimple.bind(provider);
  return {
    ...provider,
    stream(model, context, options) {
      if (model.api === 'anthropic-messages') {
        return originalStream(model, context, shapeRequestOptions(options, learnedFloor));
      }
      return originalStream(model, context, options);
    },
    streamSimple(model, context, options) {
      if (model.api === 'anthropic-messages') {
        return originalStreamSimple(model, context, shapeRequestOptions(options, learnedFloor));
      }
      return originalStreamSimple(model, context, options);
    },
  };
}

export default function register(api: ExtensionAPI) {
  const learnedFloor = createLearnedClaudeCodeFloor();

  const builtin = api.registry.getProvider('anthropic');
  if (builtin) api.registerProvider(wrapProvider(builtin, learnedFloor));

  const readDiagnostics = (): ExtensionDiagnostics => ({
    version: EXTENSION_VERSION,
  });
  const status = createStatusCommandHandler(readDiagnostics);

  api.registerCommand('anthropic:status', (command, ctx) => {
    command
      .description(
        'Show anthropic diagnostics: version and account info (--account adds email and organization).',
      )
      .option('--account', 'Also show each account email and organization name')
      .action(async (options: { account?: boolean }) => {
        await status(options.account ? '--account' : '', {
          print: (text) => ctx.print(text),
          modelRegistry: api.registry,
        });
      });
  });
}
