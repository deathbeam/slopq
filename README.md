# slopq

Run a single prompt or keep a model conversation on disk. Send work from a script,
watch it in several terminals, and disconnect without stopping the runner.

## Install and select a model

Use Linux, Node.js `^22.19.0 || >=24.3.0`, npm, and a local filesystem.
Detached sessions need `/proc` and `flock` from util-linux. The `bash` tool
needs `/bin/bash`.

Install a packed release with `npm install -g ./slopq-0.1.0.tgz` or link a
repository checkout:

```sh
npm ci
npm link
slopq --help
```

Rerun `npm link` to refresh an existing link. The linked CLI runs
`bin/slopq.ts` directly, so source edits need no rebuild.

Choose a `provider/model` from `@earendil-works/pi-ai` or a trusted extension.
Set the provider credentials in the environment that starts the runner. The
provider receives prompts and tool results and may charge for calls. For
example, with `OPENAI_API_KEY` set, try these prompts:

```sh
export SLOPQ_MODEL=openai/gpt-4.1-mini
slopq run 'Explain what git diff --cached shows.'
printf '%s\n' 'Suggest a title for a guide to git diff.' | slopq run
```

`new` and `run` choose the model and thinking level independently. `--model`
and `--thinking` override the role's `model` and `thinking` fields. The role
overrides `SLOPQ_MODEL` and `SLOPQ_THINKING`. There is no default model.
`new` makes no model call. Without a model you can use `exec`, but you need
a new session with a model to send prompts.

Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and
`max`. Leave thinking unset to use Pi's default. Explicit `off` overrides
inherited settings. Pi maps the level to what the model supports. Some
models still use reasoning even when you select `off`.

`run [role] [text]` prints only the final answer to stdout and saves no session.
With nonempty piped input, a single argument names the role. Otherwise, a single
argument is the prompt. Use `slopq run default 'your prompt'` to specify both.

## Work in a persistent session

```sh
id=$(slopq new --cwd .)
slopq attach "$id"
```

Type `Draft a release checklist.` and press Enter. Reattach to replay the log
and follow new output. Sessions in the same directory have independent histories.

When both stdin and stdout are terminals, `attach` streams Markdown above a
multiline editor. The footer shows session status. Use these keys:

- Enter sends the prompt. Ctrl+J inserts a newline.
- Ctrl+O expands or collapses all tool calls and worker reports.
- Ctrl+C detaches. Ctrl+D detaches when the editor is empty. Neither stops the runner.

Collapsed blocks show the first five lines of output, clipped to the terminal
width. Expand them to read the saved text and full tool arguments. Tools show
elapsed time in seconds when available. `clear` removes old tool arguments,
results, and timings from replay, but keeps events, including error excerpts.

Interactive `attach` tints prompts, worker reports, and tool results with your
terminal's palette and background. If the terminal doesn't report both,
`attach` uses ANSI labels on the default background.

`attach` uses the main screen. When Pi redraws the transcript after a resize
or a change above the visible area, it may clear earlier terminal scrollback.
The saved session stays intact.

If either stream is not a terminal, `attach` prints plain text and follows
until stdin closes. Only terminal input sends prompts in this mode,
one per line. Use `slopq attach "$id" </dev/null` for a plain replay.

`slopq ls` prints tab-separated rows without a header, newest activity first.
Queued prompts count as activity. The columns are the full session ID, role,
status, time since last activity, working directory, and subject.

The subject shows up to 80 characters of the first saved prompt on one line.
Check for sensitive text before sharing the listing. `clear` resets the subject
but keeps the event log.

To select a session and attach with Enter, use `fzf` with `become` support:

```sh
slopq ls | fzf --bind 'enter:become(slopq attach {1})'
```

After detaching, send more prompts by ID:

```sh
slopq send "$id" 'Include a section on testing.'
printf '%s\n' 'Include rollback steps.' | slopq send "$id"
```

`send` ignores blank input. Otherwise it queues the prompt and prints a request ID,
not an answer. One detached runner handles concurrent sends per session. It exits
when idle. The next send starts a runner with the saved conversation.

- During a run, the model receives each message at the next steering opportunity.
  The current tool finishes, and the message does not cancel the run.
- `slopq events ID` prints raw newline-delimited JSON in sequence order, even
  on a terminal. `--follow` keeps reading. A `user` event with the same
  `requestId` confirms that slopq saved the prompt, not that the model answered.
- `slopq interrupt ID` requests cancellation of the active run only. Pending
  prompts survive. Interrupt a worker separately using its ID.
- `slopq clear ID` resets the model's history only when the session is idle and
  the queue is empty. It keeps the session settings and event log.

### Use the answer in a script

Discard the request ID and count the words in the final answer. In Bash,
`pipefail` preserves a failure from `last` even if `wc` succeeds:

```bash
set -o pipefail
slopq send "$id" 'Now summarize the checklist.' >/dev/null &&
	slopq wait "$id" &&
	slopq last "$id" | wc -w
```

`wait ID` waits for the session to become idle and succeeds silently, even on
a new or cleared session. `last ID` never waits. It prints only the latest
final answer text plus a newline, without thinking. It fails if the session
is busy or the answer has no text. It never returns an older answer.

Both commands exit nonzero and report errors on stderr for an unknown session,
a startup failure, a runner crash, or pending work without a runner. They also
fail if the latest run failed, was interrupted, or left an incomplete record.
Neither starts a runner or needs provider credentials.

Use the session ID, not the request ID. Other sends can change the result
between `wait` and `last`. Neither command waits for future worker reports.

## Send a tuicr review

`slopq exec ID -- CMD ...` runs your command directly in the session directory.
It inherits your environment and terminal streams and passes through the exit
status. It does not use the model's tools or interpret shell syntax.

Use Bash to review the working tree with `tuicr`. This sends the exported
comments only if `tuicr` succeeds and the export contains nonblank text:

```bash
if review=$(slopq exec "$id" -- tuicr -w --stdout --no-update-check) &&
	[[ $review == *[![:space:]]* ]]; then
	printf '%s\n' "$review" | slopq send "$id"
fi
```

## Choose a role and its tools

`new` and `run` accept a role name. Both use `--cwd` for the working directory
and repeatable `--dir` for additional directory references. These paths must
exist. They neither load files into the prompt nor restrict file access.

The packaged `default` role has no tools. **There is no shell sandbox.** The
`worker` role can run arbitrary Bash commands as your user, without approval.
The `orchestrator` role can grant the same access indirectly through `delegate`.
Use an external sandbox such as `bwrap` if you need isolation.

The `bash` tool runs `/bin/bash --noprofile --norc -c` in the session directory.
It passes only `PATH`, `HOME`, `LANG`, `TERM`, and `TMPDIR` when set. Commands
can still read secrets on disk, change files, and use the network. The tool
truncates combined output after 32,768 characters. Cancellation kills the
shell's process group but cannot undo changes.

```sh
parent=$(slopq new orchestrator)
slopq send "$parent" 'Delegate a check of git status and summarize the result.'
slopq attach "$parent"
```

Delegation requires a persistent session. `delegate` returns the worker ID without
waiting. The worker shares the parent's directories, not its history. It gets
no separate worktree. Workers cannot delegate by default.

The worker role can set its own `model` and `thinking` independently. For each
missing field, slopq uses the parent's saved value, then the environment.
For example, a worker can use a different model and keep the parent's thinking
level, or set `thinking: off` to override it.

A worker reports once per run that saves a delegated task in its history.
The report steers a busy parent or wakes an idle one. It starts with
`[worker ID STOP_REASON]` and includes up to 2,000 characters of the final
answer, including any changes from steering. Model errors and cancellations
return status only. Use `slopq last WORKER_ID` for the full successful answer.

If the worker fails to start before it saves the task, the parent gets no report.
Check the worker's `status.json` and `slopq events WORKER_ID` for the error.

## Manage sessions from JavaScript or TypeScript

Install the tarball in your project with `npm install ./slopq-0.1.0.tgz`.
The named ES module export shares sessions with the CLI. With `SLOPQ_MODEL`
and credentials set:

```js
import { slopq } from 'slopq';

const id = slopq.new('default', { cwd: '.' });
await slopq.send(id, 'Draft a release checklist.');
await slopq.wait(id);
console.log(slopq.last(id));
```

The package includes TypeScript declarations. Import types separately, for
example `import type { SessionOptions, Slopq } from 'slopq';`.

The same methods are available on `api.slopq` and `ctx.slopq` in extensions.
Use session IDs, not request IDs. `options` is optional. Methods marked `await`
return promises.

| Call | Result |
| --- | --- |
| `new(role, options)` | New session ID. The role defaults to `default`. |
| `ls()` | Array of `{ id, role, cwd, activity, state, prompt }`, newest first. `activity` is Unix time in milliseconds. `prompt` is the full first saved prompt or `''`. |
| `await send(id, text)` | Request ID, or `undefined` for blank text. |
| `await wait(id)` | `undefined` when idle. Rejects on failure. |
| `last(id)` | Latest final text. Throws if busy, failed, or missing text. |
| `interrupt(id)` | `undefined`. Requests cancellation of the active run. |
| `await clear(id)` | `undefined`. Rejects if busy or queued. |
| `events(id, { follow, signal })` | Async iterable of parsed events. By default it replays once. Set `follow: true` to keep reading. Aborting ends iteration. |
| `exec(id, argv, options)` | Node.js `spawnSync` result, including `status`, `stdout`, `stderr`, and any `error`. Pass a command and arguments as a string array. slopq forces the session `cwd` and `shell: false`. |
| `await run(role, text, options)` | Final text without a saved session. Pass nonblank text and a role or `undefined` for `default`. |

`new` and `run` accept `{ model, thinking, cwd, dir }`. Use an array of paths
for `dir`. Both `run` and `events` accept an `AbortSignal` as `signal`.

The package export manages all sessions. An extension's `slopq` creates, lists,
and targets only direct children of its persistent session. `new` and `run`
inherit the parent's directories unless overridden. For model and thinking,
explicit options take precedence over the role, then the parent, then the
environment. During a stateless `run`, only `run` works on the scoped object.

Only a scoped `send` requests a worker report. Neither the package export nor
the CLI requests one. Callers cannot set `parentId`. This scope is not a
sandbox. Trusted code can import the package export directly.

## Add a trusted role and extension

Use `$XDG_CONFIG_HOME/slopq` or `~/.config/slopq` if `XDG_CONFIG_HOME` is
unset or relative. Files in `agents/` override packaged roles by filename.
slopq never searches the project for roles or extensions.

In `extensions/`, slopq loads one file per basename. A `.ts` file takes
precedence over a `.mjs` file, and either overrides the bundled extension.
slopq ignores `.d.ts` files. For `.ts` extensions, use only TypeScript syntax
that Node.js can strip.

**Install only trusted extensions.** Every agent registers extensions in filename
order, even for roles without tools. Extensions have your privileges and
environment, including provider credentials. `run` and detached runners load
them. `new`, session observers, and the `attach` viewer do not.

Save this role as `agents/guide.md` under the config directory. The Markdown
body is the system prompt. The optional YAML header selects the tools the model
may call. `tools` defaults to `[]`. Use unique tool names and only ASCII
letters, digits, `_`, and `-` in role and tool names.

```markdown
---
model: openai/gpt-4.1-mini
thinking: off
tools: [where]
---
Use where to answer questions about the working directory.
```

Save this module as `extensions/where.ts`. The `guide` role selects `where`.
The hook logs truncated answers for every role. To type-check the extension,
install the slopq tarball in the config directory. Node.js strips the type
import at runtime. If the config directory has a `package.json`, set
`"type": "module"` there so Node.js recognizes the extension as an ES module.

```ts
import type { ExtensionAPI } from 'slopq';

export default function register(api: ExtensionAPI) {
	api.registerTool({
		name: 'where', label: 'Where', description: 'Show the working directory.',
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		async execute(callId, args, signal, update, ctx) {
			signal?.throwIfAborted();
			return { content: [{ type: 'text', text: ctx.session.cwd }] };
		},
	});
	api.on('message_end', ({ message }, ctx) => {
		if (message.role === 'assistant' && message.stopReason === 'length') {
			console.error('Answer cut short for', ctx.session.role);
		}
	});
}
```

Try `slopq run guide 'Which directory am I in?'`.

### Registration and hooks

slopq awaits each default export `register(api)` once per agent. Call
`api.registerTool(tool)` for each tool. The registration function must return
nothing. Tool names need not match filenames. Duplicate tool names and missing
tools selected by the role fail agent startup. Use JSON Schema for `parameters`
and honor the cancellation signal in `execute`.

`api.registerProvider(provider)` adds or replaces a native `@earendil-works/pi-ai`
provider in this agent's `api.models` registry before model lookup. Pass a Pi
1.10 `Provider` with string `id` and `name`, synchronous `getModels()`,
`stream(model, context, options)`, `streamSimple(model, context, options)`,
and `auth`. Both stream methods return Pi assistant message event streams.
`getModels()` returns Pi chat models whose `provider` matches `id`.

Supply `auth.apiKey` with `name` and `resolve`, `auth.oauth` with `name`,
`login`, `refresh`, and `toAuth`, or both. Even a keyless server needs auth,
for example `auth: { apiKey: { name: 'Local', resolve: async () => ({ auth: {} }) } }`.

To test a prompt offline, install `@earendil-works/pi-ai@1.10.0` in the slopq
config directory. Save this as `extensions/demo.mjs` and run
`slopq run --model demo/echo hello`. Pi's `fauxProvider` supplies keyless auth.

```js
import { contentText, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

export default function register(api) {
	const demo = fauxProvider({ provider: 'demo', models: [{ id: 'echo' }] });
	demo.setResponses([({ messages }) => fauxAssistantMessage(contentText(messages.at(-1).content))]);
	api.registerProvider(demo.provider);
}
```

Tools and hooks receive `ctx` with the same `session`, `slopq`, and `models`
as `api`, plus live `messages` and `signal`. `session` includes `role`, `cwd`,
`dirs`, `tools`, `systemPrompt`, and any `model` and `thinking`. Persistent
sessions have an `id`.

Use `api.on(name, handler)` for these hooks. slopq awaits handlers in registration
order. Return `undefined` if you have no updates. Each request or tool hook
gets its own copy of `context.tools`. Changes to that copy cannot add, remove,
or replace the role's executable tools. Model lookups return copies, so edits
to a request's model do not change the catalog.

| Hook | Handler and effect |
| --- | --- |
| `prepareRequest` | `({ model, thinkingLevel, context }, ctx)` returns replacements for any of these fields. Each handler sees prior changes. The role's tool list stays fixed. |
| `transformContext` | `(messages, ctx)` returns the message array for the next handler after request preparation. |
| `beforeToolCall` | `(input, ctx)` can inspect `input.args`. The first `{ block: true, reason }` skips the call and later checks. |
| `afterToolCall` | `({ args, result, isError }, ctx)` returns updates to `content`, `structuredContent`, `details`, `usage`, `terminate`, or `isError`. Replacing `content` drops stale `structuredContent`. |
| `message_end` | `({ message }, ctx)` observes a finished message. Return values have no effect. |

For persistent sessions, slopq saves the message and acknowledges queued input
before `message_end` observers run. Observer errors go to stderr or `runner.log`
and do not prevent later observers or worker reports. slopq strips terminal
control characters from these errors only when stderr is a terminal.

## Inspect state and recover from errors

Each session lives under `$XDG_STATE_HOME/slopq/sessions/ID` or
`~/.local/state/slopq/sessions/ID`. Session directories use mode `0700`, but
files are plaintext. Prompts, tool arguments, results, and errors can contain
secrets. Keep credentials out of roles. `clear` does not erase the event log.

| File | Contents |
| --- | --- |
| `meta.json` | Role prompt, tool names, model, thinking level, directories, and optional parent ID at creation |
| `inbox/` | One file per request until slopq saves the user message |
| `messages.jsonl` | Finalized conversation, including tool calls and results |
| `events.jsonl` | Replay log with text fragments, tool status, errors, and run outcomes |
| `status.json`, `runner.log`, `lock` | Runner state, stderr, and ownership lock |

Check `slopq events ID` for model and tool failures even if `send` succeeded.
For startup failures, inspect `status.json`, `runner.log`, and `inbox/` before
resending. Fix the cause, then send a new message to wake pending work. Create a
new session to change a saved role, model, or thinking level.

After a crash, the next runner discards incomplete log tails and skips requests
already saved in history. It cannot tell which external changes took effect.
Inspect the files and running processes before retrying any tool work. There is
no automatic restart or history compaction.

## Develop and package slopq

In a checkout, run `npm ci`. Node.js runs the TypeScript source and tests
directly, without a bundler or custom loader.

- `npm run check` runs `tsc --noEmit` and Biome. Use `npm run fix` to apply
  Biome's safe fixes and formatting, then rerun `npm run check`.
- `npm test` runs the offline tests with temporary homes and scripted models.
  The terminal tests need `script` from util-linux.
- `npm run build` replaces `dist/` with the JavaScript CLI, library, and
  bundled extensions, TypeScript declarations, roles, `package.json`,
  `README.md`, and `LICENSE`.
- `npm run pack` builds and packs `dist/` as `slopq-0.1.0.tgz` in the checkout.
  Use it instead of `npm pack` at the repository root. The tarball excludes
  tests and TypeScript source.
