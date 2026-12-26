# slopq is tmux for agent sessions

You attach to a conversation, not a terminal process. Start work from a shell, watch it from
another terminal, send a correction from a program, then detach. The work continues. When the
runner exits, the session stays on disk and the next message can wake it.

The original design brief was to “build the smallest possible runtime that lets agents interact
with each other, with humans and with existing Unix programs.”

## What belongs in the runtime

- Give each session an ID. A directory can have several conversations, and one task can span
  directories. Start a new session for fresh context. Use `run` for a one-off answer.
- Keep the inbox, messages and events on disk. A viewer can replay and follow a session without
  owning the runner. An idle session needs no resident process.
- Give people, programs and agents the same operations. The CLI, `attach` and extension commands
  use the JavaScript client. Hosts give built-in and extension commands the same `CommandContext`.
  In tools and hooks, session operations target direct workers.
  A worker is an ordinary session you can inspect and steer directly.
- Keep pipes useful. For example, run an external review tool with `exec` in a session's working
  directory and pipe its comments to `send`. The review UI belongs to that tool.

Session directories contain `workers/<child id>` relative symlinks. The state directory contains
`by-cwd/<key>/<id>` relative symlinks for working-directory listings. Attach and parent listings
walk worker links from their root; a missing root returns no parent-scoped rows, while orphaned
workers remain in unfiltered listings. A cwd listing reads index candidates and their descendants.
Date-filtered listings use a full scan for inherited activity. Discovery uses link names only and
never resolves link targets. `meta.json` remains
authoritative for ownership and exact cwd matches. Entries whose session is missing are skipped,
and key collisions are filtered. Existing sessions need a one-off backfill; slopq does not migrate
them.

Saved sessions store PNG, JPEG, GIF and WebP images as files in `<stateDir>/images/`. Files are
named by the SHA-256 hash of their decoded bytes, and all sessions share the directory. An image
that cannot be stored as a file, or has another type, stays inline in `messages.jsonl`. Deleting a
file is safe. Agent resume and `slopq.messages()` replace the reference with
`[image no longer available]`.

At a turn boundary, the runner delivers all waiting inputs together as separate messages. A run with delegated inputs sends one worker report to the parent, regardless of how many inputs it covered. `attach` previews inputs that have not committed yet.

Model choices use `provider/model[:thinking]`; an omitted suffix means `off`. Resolved sessions store `model` and `thinking` separately so the agent loop can consume them directly.

Agent frontmatter accepts `cacheRetention` as `none`, `short`, or `long`. Each session stores its own agent's value at creation and uses it on normal requests. An explicit value overrides `PI_CACHE_RETENTION`. Omission preserves the environment and library defaults. Compaction summaries always use `none`.
The bundled orchestrator uses `long` because it often waits more than five minutes for workers between turns. In recorded sessions, 53 of 56 orchestrator gaps of 5 to 60 minutes missed the five-minute cache. If all of those gaps became hits, orchestrator input cost would fall by an estimated 44%. Using `long` for workers would raise their input cost by an estimated 40%, so retention is set per agent.

`sessionConfig` saves an `<environment>` block with the prompt at session creation, containing the session `cwd`, `process.platform` with `process.arch`, and the local calendar date. The prompt never changes during a session, so the cached prefix stays valid.
Prompt catalogs are gated by the core tool names `bash` for skills and `worker` for agents. A custom file-reading or worker-starting tool does not open either catalog.

`assistant_end` events include response token usage and the context window of the model passed to the stream function. For a combo model, this is the combo window rather than a member window. Non-finite windows are omitted. The attach footer aggregates these events instead of rereading `messages.jsonl`. Older events without usage remain valid.

`bash.wrapper` wraps each bash child rather than the runner. A runner starts from whichever process sends a message and inherits that process's environment. Wrapping the bash child gives the command the session cwd and `SLOPQ_AGENT` instead. The wrapper owns sandbox policy. Other tools and extensions stay in the slopq process.

The output limit is 50 KiB of kept text plus the marker. Core allows 2 KiB of headroom before cutting
executed tool results and tool-thrown errors, preserves text/image block order, and saves joined text to
mode 0600 files in `os.tmpdir()`. Worker reports use `capText`; bash uses `createOutputCollector()` to
keep the end and save truncated output with a 10 MiB file bound. The marker sits where text is missing.
Files are left for OS temp cleanup.
Image blocks are outside the 50 KiB text cap. The bash tool's `images` option requires base64 data below 4.5 MiB per image.
When dimensions can be read, neither image side may exceed 2000 px. slopq rejects larger images instead of resizing them.
Argument-validation errors, blocked calls, and hook-thrown errors bypass `afterToolCall` and are not capped.
Validation errors can echo full arguments.

## Where to add a feature

If it manages sessions, make it work without a terminal first. If it changes how an agent works,
start with a Markdown agent definition or an extension. A planner or orchestrator is an agent
with different instructions and tools, not a special kind of session.

Use this check: **if nobody ever runs `attach`, can a shell script or another agent still do the
work and collect the result?**

## Extension capabilities

Extensions get three generic capabilities from `slopq` to change model requests, keep per-session
state and operate on a session while owning it.

`beforeModelCall` runs before every conversational model call, after `prepareRequest`,
`transformContext` and conversion to `TranscriptContext`. Each handler receives
`{ model, context, options, overflow }` and may return a replacement context. Handlers run in
extension filename order, and each handler sees the context returned by the previous one. An error
from a handler ends the turn.

When a provider reports a context overflow before any output, slopq runs the handlers again with
`overflow: true` and the original context. Slopq retries the request at most once per agent run,
and only when the returned context differs from the context it sent. Overflow detection, event
buffering and retry limits stay in `src/retry.ts`: `streamWithRetry` drives retries and
`attemptStream` holds empty events until output, classifies each terminal event and drops the
buffered events of a failed attempt. The stream wrapper supplies only the overflow callback. A
handler from an extension whose filename sorts after `compaction` can grow the request again after
compaction has shortened it.

`ctx.data` is the session's JSON store, also available as the standalone `sessionData(sessionId)`
export from `slopq` for code that only has a session ID, such as providers. It has `get(key)` and
`set(key, value)`. Keys may contain letters, digits, underscores and hyphens. Extensions share one
key namespace, so use the extension's filename as the key, as `compaction`, `mistral` and `opencode`
do. Each `set` is atomic, but get-then-set is not, so code outside the session's owner can overwrite
a concurrent write. Saved sessions keep one file per key in
`<session>/extension-data/<key>.json`, written atomically. Session IDs without a saved session
directory, including one-off runs and non-UUID IDs, keep the store in process memory per ID and never
touch disk. Missing data returns `undefined`, and malformed JSON counts as missing. `clear` removes
the whole store before truncating history.

`slopq.withSession(id, fn, { signal })` owns a session for the duration of `fn`. It passes `fn` the
session's `ExtensionContext` and a `nextRequest()` function that returns the prepared request
context and model. It uses the same parent scope, busy check and cancellation as other session
operations. Messages that arrive while `fn` runs stay queued and pass to a runner after `fn`
settles. An error from `fn` reaches the caller without marking the session as failed. If the
handoff fails too, the caller receives both errors. The return value of `fn` reaches the caller.
`ctx` and `nextRequest` are valid only while `fn` runs. Do not use them after `fn` settles,
because the session lock is released then.

Before schema validation, core drops `null`, `"null"` and `["null"]` from top-level optional tool
arguments whose schema does not accept `null`, without changing the caller's object, and passes
the cleaned object to the tool's own `prepareArguments`.

## Compaction extension

Bundled `extensions/compaction.ts` owns automatic and manual compaction. It registers one
`beforeModelCall` handler and the `compact` command. It keeps its saved summary in `ctx.data` under
the `compaction` key and uses `slopq.withSession` for the manual command. Core contains no
compaction code.

To replace compaction, put a file named `compaction.ts` or `compaction.mjs` in the slopq extensions
directory, `~/.config/slopq/extensions/` by default. Bundled and user extensions share one basename
namespace, so the user file replaces the bundled extension. There is no separate compaction hook.
An existing `<session>/compaction.json` file is ignored. The next compaction writes
`extension-data/compaction.json`.

`compaction.model` accepts a thinking suffix, as combo member models do. `compaction.threshold`
controls when automatic compaction starts. The default is `0.9`. A number greater than 0 and at
most 1 sets a fraction of the main model's context window. For example, `0.5` means 50% and `1`
means 100%. A number greater than 1 sets an absolute token count and must be an integer. Compaction
reserves at least 16,384 tokens or a quarter of the model's window for the answer, whichever is
smaller. Both forms are capped at the model's window minus this reserve. Requests reuse the saved
summary until they exceed this budget for the current model. The size check counts the usage that
providers report for answers given after the summary was written, and ignores older usage. High
usage alone does not repeat a summary that would cover nothing new. When single turns nearly fill
the window, every request can need a new summary. Summary errors are retried three times by
default. If the summary still fails, slopq sends the request without a new one when that leaves at
least half of the reserve free. Otherwise the turn ends with the summary error. A retry after a
context overflow does not reuse the saved summary as is and has no such fallback. If it can cover
nothing new and the text already fits, slopq makes no summary and the provider's error stands.
Cancelling ends the turn without a fallback.

`slopq compact <id>` and `/compact [id]` run the same forced preparation and summary request on
demand. Attach defaults `/compact` to the attached session. The summary call adds no chat message
or assistant event. The next request reuses the saved summary when its hash and context budget
allow. Manual compaction keeps the last question (with user messages directly before it, as far
as they fit) and a trailing assistant message. The last tool batch is kept only while the turn has
no finished answer; everything else is summarized.

Manual compaction holds the session lock and rejects a running session or queued inbox messages
with `Session is busy`. Sends that arrive during the summary stay queued and transfer to a runner
afterward. When no messages can be covered, the command succeeds without writing the summary.
Summary errors and aborts reach the caller without the automatic fallback or an error status or
event. They preserve the repaired history and previous summary. A failed handoff launch uses the
normal runner error path. If both fail, the caller receives both errors.

## Provider extensions

Bundled provider extensions live in `extensions/providers/` and register, replace or wrap providers, so
provider-specific wire behavior stays out of the agent loop. `mistral` re-registers the built-in
provider to add Vibe headers, metadata, and its `/v1/models` catalog. `opencode` keeps paid
traffic on the built-in provider and routes only its zero-cost `openai-completions` free lane
through the OpenCode header and gate-tool shaping, with a dynamic catalog for unknown Zen models.
`anthropic` wraps Anthropic OAuth traffic at the transport seam, prepends the Claude Code
billing-header system block, and leaves prompts, messages, and API-key requests untouched.
`inferhub` registers the InferHub provider, fetches its model catalog from
`https://api.inferhub.dev/v1/models`, and maps aliases, context and output limits, pricing,
image input and thinking levels while choosing the Anthropic Messages, OpenAI Responses or OpenAI
Completions API from each model name.
`combo` registers the `combo` provider from settings, dispatching to ordered member models
through their own providers. A member suffix pins its thinking; an unpinned member uses the combo
request's level.

Top-level `retry` settings apply to normal answers, summaries, and a fully failed combo.
`retry.maxRetries` defaults to 3, `retry.baseDelayMs` to 2000, and `retry.maxDelayMs` to 60000.
Set `retry.maxRetries` to 0 to disable retries. It must be a non-negative safe integer. Delay settings
must be integers from 0 through 2147483647. The first delay is the smaller of the base and the cap.
Later delays double up to the cap, and a zero base stays zero. Aborts, context overflow, quota or
billing limits, and permanent errors are not retried. Retries and combo fallback stop when
`usage.output` is positive or text, thinking, signatures, redacted content, tool-call events, or
nonempty deltas arrive. Buffered events from failed attempts are discarded unless output makes the
terminal event final, which preserves that evidence. Combo members still run in order before the
combo itself retries. Combo uses `attemptStream` from `slopq` for the per-member loop and keeps its
own member order, cooldowns, thinking levels and combined error message. Each retry prints one
sanitized stderr line. Detached runners write that line to `runner.log`. Attach does not display
it.

`src/session.ts` owns the per-session store exposed as `ctx.data` and the standalone
`sessionData(sessionId)` export. Saved sessions persist values under `<session>/extension-data/`;
one-off runs, including `slopq run`, keep values in process memory for the run, and IDs without a
saved session directory keep values in process memory keyed by session ID. Provider extensions such
as `mistral` and `opencode` store their affinity IDs in this store under their provider name. `clear`
removes the store before it truncates history. Older `meta.json` files with a `providerData` field
are ignored.

The Anthropic extension vendors the host-independent modules from `@gotgenes/pi-anthropic-auth`
3.9.0 (MIT) into one adapter. The port intentionally omits extension config files, Pi project
trust, Pi TUI integration, and live verification. The billing header always uses the `sdk-cli`
entrypoint, and the extension uses slopq commands for login and logout. Tests cover
billing-header shaping with offline fixtures only; live OAuth and provider behavior remain
unverified.

Date-only filters use local midnight. Durations are relative to the reference time. `--after` is inclusive and `--before` is exclusive. `ls` judges each whole tree by its newest activity, counting running, pending and waiting members as active now. Pending input protects a tree even when its displayed state is error. `status.json` and `events.jsonl` are written after each call's request timestamp, so displayed activity is sufficient for the `usage --after` lower bound. `usage` reads saved assistant replies by request timestamp and groups them by provider and model. It does not count compaction calls, one-off `run` calls, discarded retries, failed combo members or cleared history, and does not separate thinking levels.

## Module order

See `AGENTS.md` for manual constant placement and load-time exceptions.

`src/config.ts` reads settings and resolves paths. `src/extensions.ts` owns registration and the
hook types. `src/api.ts` defines the extension context and session operation types. The CLI loads
extensions at startup. The JavaScript client and detached runner load extensions on demand so
importing `slopq` installs no Node resolver hooks.

`src/commands.ts` defines shared commands, their output and completion kinds. Extensions use
`withCompletionKind` from `slopq` to mark slash-command completion metadata. `src/session.ts` owns
the per-session store: one file per key
under `extension-data/` for a saved session, or process memory keyed by session ID otherwise. Only
`src/view.ts` and `bin/slopq.ts` load `src/tui/`, for interactive attach and login.

`src/agent.ts` builds the extension context, runs `beforeModelCall`, and passes the overflow
callback to `src/retry.ts`. `src/api.ts` composes those seams for `slopq.withSession`.
`src/runner.ts` owns sessions. `extensions/compaction.ts` imports only from `slopq`,
`@earendil-works/pi-ai` and Node built-ins.
